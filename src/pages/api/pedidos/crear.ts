import type { APIRoute } from 'astro';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';
import { getValidMpToken } from '../../../lib/mercadopago';

export const prerender = false;

const METODOS_VALIDOS = [
  'efectivo',
  'transferencia',
  'tarjeta_debito',
  'tarjeta_credito',
  'qr',
];

function cleanText(val: unknown, maxLen: number): string {
  return String(val ?? '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

function getArgentinaDayOfWeek(): number {
  const dayStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Argentina/Buenos_Aires',
    weekday: 'short',
  }).format(new Date());
  const map: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return map[dayStr] ?? new Date().getDay();
}

export const POST: APIRoute = async ({ request }) => {
  try {
    // 1. Verificar sesión real del cliente por token Bearer
    const authHeader = request.headers.get('authorization') || '';
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token) {
      return new Response(JSON.stringify({ error: 'Sesión inválida. Volvé a iniciar sesión.' }), {
        status: 401,
      });
    }

    const { data: userData, error: authErr } = await supabaseAdmin.auth.getUser(token);
    if (authErr || !userData?.user) {
      return new Response(JSON.stringify({ error: 'Sesión expirada. Volvé a iniciar sesión.' }), {
        status: 401,
      });
    }

    const clienteId = userData.user.id;
    const body = await request.json();

    const {
      localId,
      tipoEntrega,
      direccionBase,
      zonaId,
      metodoPago,
      horaEntrega,
      notas,
      ticketCodigo,
      items,
    } = body;

    if (!localId) {
      return new Response(JSON.stringify({ error: 'Local inválido.' }), { status: 400 });
    }

    if (!['delivery', 'retiro'].includes(tipoEntrega)) {
      return new Response(JSON.stringify({ error: 'Modalidad de entrega inválida.' }), {
        status: 400,
      });
    }

    if (!METODOS_VALIDOS.includes(metodoPago)) {
      return new Response(JSON.stringify({ error: 'Forma de pago inválida.' }), { status: 400 });
    }

    const { data: localDb } = await supabaseAdmin
      .from('locales')
      .select('id, nombre, activo, recepcion_activa, comision_delivery')
      .eq('id', localId)
      .maybeSingle();

    if (!localDb || !localDb.activo) {
      return new Response(JSON.stringify({ error: 'Local no disponible.' }), { status: 404 });
    }

    if (!localDb.recepcion_activa) {
      return new Response(
        JSON.stringify({
          error: `${localDb.nombre} no está recibiendo pedidos en este momento.`,
        }),
        { status: 403 }
      );
    }

    const comisionLocal = Number(localDb.comision_delivery ?? 1000);

    // QR sigue siendo exclusivo para Retiro en local; Tarjetas habilitadas también en Delivery (vía MP)
    if (tipoEntrega === 'delivery' && metodoPago === 'qr') {
      return new Response(
        JSON.stringify({ error: 'QR está habilitado únicamente para retiro en el local.' }),
        { status: 400 }
      );
    }

    if (!Array.isArray(items) || items.length === 0) {
      return new Response(JSON.stringify({ error: 'Tu carrito está vacío.' }), { status: 400 });
    }

    const dirLimpia = cleanText(direccionBase, 220);
    if (tipoEntrega === 'delivery' && !dirLimpia) {
      return new Response(JSON.stringify({ error: 'Seleccioná una dirección de envío.' }), {
        status: 400,
      });
    }

    // 2. Anti-spam: máximo 3 pedidos activos simultáneos (ignora pedidos abandonados en esperando_pago)
    const { count: activosCount } = await supabaseAdmin
      .from('pedidos')
      .select('id', { count: 'exact', head: true })
      .eq('local_id', localId)
      .eq('cliente_id', clienteId)
      .in('estado', ['pendiente', 'preparando', 'en_camino']);

    if ((activosCount || 0) >= 3) {
      return new Response(
        JSON.stringify({
          error: 'Ya tenés 3 pedidos en curso. Esperá a que se entreguen para realizar otro.',
        }),
        { status: 429 }
      );
    }

    // 3. Traer catálogo real, promos del día y zonas desde Supabase
    const todayDow = getArgentinaDayOfWeek();

    const [prodRes, promoRes, zonaRes] = await Promise.all([
      supabaseAdmin
        .from('productos')
        .select(
          'id, categoria_id, nombre, precio_efectivo, precio_lista, precio_mitad_efectivo, precio_mitad_lista, disponible'
        )
        .eq('local_id', localId)
        .eq('disponible', true),
      supabaseAdmin
        .from('promociones')
        .select('*')
        .eq('local_id', localId)
        .eq('activa', true),
      tipoEntrega === 'delivery' && zonaId
        ? supabaseAdmin
            .from('zonas_envio')
            .select('id, nombre, precio')
            .eq('id', zonaId)
            .eq('local_id', localId)
            .eq('activa', true)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    const productosDb = prodRes.data || [];
    const prodMap = new Map(productosDb.map((p) => [p.id, p]));
    const promosHoy = (promoRes.data || []).filter(
      (pr) => Array.isArray(pr.dias_semana) && pr.dias_semana.includes(todayDow)
    );

    function getPromo(prodId: string, catId: string) {
      return (
        promosHoy.find((pr) => pr.aplica_a === 'producto' && pr.producto_id === prodId) ||
        promosHoy.find((pr) => pr.aplica_a === 'categoria' && pr.categoria_id === catId) ||
        promosHoy.find((pr) => pr.aplica_a === 'todo') ||
        null
      );
    }

    const esEfectivo = metodoPago === 'efectivo';
    let subtotalComida = 0;

    const itemsParaInsertar: Array<{
      producto_id: string | null;
      nombre_producto: string;
      variante: string | null;
      cantidad: number;
      precio_unitario: number;
    }> = [];

    // 4. Recalcular precios exactos en el servidor
    for (const rawItem of items) {
      const cantidad = Math.max(1, Math.min(30, Number(rawItem.cantidad) || 1));
      const prod = prodMap.get(rawItem.productoId);
      if (!prod) continue;

      const notaLimpia = cleanText(rawItem.notaItem, 120);

      // Caso A: Pizza Mitad y Mitad combinada (dos sabores)
      if (rawItem.half2ProductoId) {
        const prod2 = prodMap.get(rawItem.half2ProductoId);
        if (
          !prod2 ||
          !Number(prod.precio_mitad_efectivo) ||
          !Number(prod2.precio_mitad_efectivo)
        ) {
          continue;
        }

        const unitMitad1 = Number(
          esEfectivo ? prod.precio_mitad_efectivo : prod.precio_mitad_lista
        );
        const unitMitad2 = Number(
          esEfectivo ? prod2.precio_mitad_efectivo : prod2.precio_mitad_lista
        );
        const unitCombo = unitMitad1 + unitMitad2;
        const varianteBase = `1/2 ${prod.nombre} + 1/2 ${prod2.nombre}`;
        const varianteFinal = notaLimpia ? `${varianteBase} (${notaLimpia})` : varianteBase;

        subtotalComida += unitCombo * cantidad;
        itemsParaInsertar.push({
          producto_id: prod.id,
          nombre_producto: 'Pizza Mitad y Mitad',
          variante: varianteFinal,
          cantidad,
          precio_unitario: unitCombo,
        });
        continue;
      }

      // Caso B: 1/2 Pizza individual o producto normal
      const varianteRaw = cleanText(rawItem.variante, 80);
      const esMitad =
        varianteRaw.toLowerCase().startsWith('1/2') && Number(prod.precio_mitad_efectivo) > 0;

      const baseUnit = esMitad
        ? Number(esEfectivo ? prod.precio_mitad_efectivo : prod.precio_mitad_lista)
        : Number(esEfectivo ? prod.precio_efectivo : prod.precio_lista);

      const rawLineTotal = baseUnit * cantidad;
      const promo = getPromo(prod.id, prod.categoria_id);
      let finalLineTotal = rawLineTotal;
      let promoEtiqueta = '';

      if (promo && !esMitad) {
        promoEtiqueta = promo.nombre ? `Promo: ${promo.nombre}` : '';
        if (promo.tipo_descuento === 'precio_fijo') {
          const promoUnit = esEfectivo
            ? Number(promo.precio_promo_efectivo ?? baseUnit)
            : Number(promo.precio_promo_lista ?? baseUnit);
          finalLineTotal = promoUnit * cantidad;
        } else if (promo.tipo_descuento === 'porcentaje') {
          finalLineTotal = Math.round(rawLineTotal * (1 - Number(promo.valor) / 100));
        } else if (promo.tipo_descuento === 'monto_fijo') {
          finalLineTotal = Math.max(0, rawLineTotal - Number(promo.valor) * cantidad);
        } else if (promo.tipo_descuento === '2x1' && cantidad >= 2) {
          finalLineTotal = Math.ceil(cantidad / 2) * baseUnit;
        }
      }

      const unitarioFinal = Math.round(finalLineTotal / cantidad);
      const partesVariante = [
        varianteRaw,
        promoEtiqueta,
        notaLimpia ? `Nota: ${notaLimpia}` : '',
      ].filter(Boolean);

      subtotalComida += unitarioFinal * cantidad;
      itemsParaInsertar.push({
        producto_id: prod.id,
        nombre_producto: prod.nombre,
        variante: partesVariante.join(' • ') || null,
        cantidad,
        precio_unitario: unitarioFinal,
      });
    }

    if (itemsParaInsertar.length === 0) {
      return new Response(
        JSON.stringify({ error: 'Ninguno de los productos seleccionados está disponible.' }),
        { status: 400 }
      );
    }

    // 5. Validar Ticket de Regalo / Cupón (si envió uno)
    let ticketValido: any = null;
    let descuentoTicket = 0;

    if (ticketCodigo) {
      const codeClean = cleanText(ticketCodigo, 40).toUpperCase();
      const { data: tk } = await supabaseAdmin
        .from('tickets_regalo')
        .select('*')
        .eq('local_id', localId)
        .eq('codigo', codeClean)
        .eq('activo', true)
        .maybeSingle();

      if (tk && tk.usos_actuales < tk.usos_maximos) {
        const todayIso = new Date().toISOString().slice(0, 10);
        const noVencido = !tk.fecha_vencimiento || todayIso <= tk.fecha_vencimiento;
        if (noVencido) {
          ticketValido = tk;

          if (tk.tipo === 'saldo_fijo') {
            descuentoTicket = Math.min(subtotalComida, Number(tk.valor));
          } else if (tk.tipo === 'porcentaje') {
            descuentoTicket = Math.round(subtotalComida * (Number(tk.valor) / 100));
          } else if (tk.tipo === 'producto_gratis' && tk.producto_id) {
            const giftProd = prodMap.get(tk.producto_id);
            if (giftProd) {
              descuentoTicket = Number(
                esEfectivo ? giftProd.precio_efectivo : giftProd.precio_lista
              );
              itemsParaInsertar.push({
                producto_id: giftProd.id,
                nombre_producto: giftProd.nombre,
                variante: `🎁 Ticket Regalo (${tk.codigo})`,
                cantidad: 1,
                precio_unitario: 0,
              });
            }
          }
        }
      }
    }

    const subtotalConDesc =
      ticketValido?.tipo === 'producto_gratis'
        ? subtotalComida
        : Math.max(0, subtotalComida - descuentoTicket);

    let costoEnvio = 0;
    let zonaEnvioId: string | null = null;
    let zonaEnvioNombre: string | null = null;

    if (tipoEntrega === 'delivery') {
      if (zonaRes?.data) {
        zonaEnvioId = zonaRes.data.id;
        zonaEnvioNombre = zonaRes.data.nombre;
      }
      if (ticketValido?.envio_gratis) {
        costoEnvio = 0;
      } else if (zonaRes?.data) {
        costoEnvio = Number(zonaRes.data.precio) || 0;
      }
    }

    const comisionEnvioAplicada =
      tipoEntrega === 'delivery' && costoEnvio > 0
        ? Math.min(comisionLocal, costoEnvio)
        : 0;

    const totalFinal = Math.max(0, subtotalConDesc + costoEnvio);

    // Detectar si corresponde cobrar por Mercado Pago Checkout Pro
    const requiereMP =
      tipoEntrega === 'delivery' &&
      ['tarjeta_debito', 'tarjeta_credito'].includes(metodoPago) &&
      totalFinal > 0;

    // Verificar token de MP antes de crear el pedido si va por tarjeta en delivery
    const mpToken = requiereMP ? await getValidMpToken(localId) : null;
    if (requiereMP && !mpToken) {
      return new Response(
        JSON.stringify({
          error:
            'El pago con tarjeta en Delivery aún no está habilitado. Elegí Efectivo o Transferencia.',
        }),
        { status: 503 }
      );
    }

    // 6. Insertar pedido en Supabase
    const { data: pedidoCreado, error: pedErr } = await supabaseAdmin
      .from('pedidos')
      .insert({
        local_id: localId,
        cliente_id: clienteId,
        tipo_entrega: tipoEntrega,
        direccion_texto: tipoEntrega === 'delivery' ? dirLimpia : 'Retiro en local',
        zona_envio_id: zonaEnvioId,
        zona_envio_nombre: zonaEnvioNombre,
        costo_envio: costoEnvio,
        comision_envio: comisionEnvioAplicada,
        metodo_pago: metodoPago,
        hora_entrega: cleanText(horaEntrega || 'Confirmado por el local', 60),
        notas: cleanText(notas, 250) || null,
        ticket_codigo: ticketValido ? ticketValido.codigo : null,
        monto_descuento_ticket: descuentoTicket,
        total: totalFinal,
        estado: requiereMP ? 'esperando_pago' : 'pendiente',
        estado_pago: requiereMP ? 'pendiente_mp' : 'no_requerido',
      })
      .select('id, numero_pedido')
      .single();

    if (pedErr || !pedidoCreado) {
      return new Response(
        JSON.stringify({ error: pedErr?.message || 'Error al registrar el pedido.' }),
        { status: 400 }
      );
    }

    // 7. Insertar ítems del pedido
    const { error: itemsErr } = await supabaseAdmin.from('pedido_items').insert(
      itemsParaInsertar.map((it) => ({
        ...it,
        pedido_id: pedidoCreado.id,
      }))
    );

    if (itemsErr) {
      return new Response(JSON.stringify({ error: 'Error al guardar el detalle del pedido.' }), {
        status: 500,
      });
    }

    // 8. Descontar uso del ticket regalo si corresponde
    if (ticketValido) {
      await supabaseAdmin.rpc('consumir_ticket_regalo', { p_ticket_id: ticketValido.id });
    }

    // 9. Si es Tarjeta en Delivery, generar preferencia en Mercado Pago Checkout Pro
    if (requiereMP) {
      const siteUrl =
        import.meta.env.PUBLIC_SITE_URL ||
        process.env.PUBLIC_SITE_URL ||
        'https://pedidos-app-flame.vercel.app';

      // Bloquear pagos en efectivo (Rapipago/PagoFácil) y mostrar el tipo de tarjeta elegida
      const excludedTypes: { id: string }[] = [{ id: 'ticket' }, { id: 'atm' }];
      if (metodoPago === 'tarjeta_debito') {
        excludedTypes.push({ id: 'credit_card' });
      } else if (metodoPago === 'tarjeta_credito') {
        excludedTypes.push({ id: 'debit_card' });
      }

      const mpBody = {
        items: [
          {
            title: `Pedido #${pedidoCreado.numero_pedido} - ${localDb.nombre} (incluye envío)`,
            quantity: 1,
            unit_price: Number(totalFinal),
            currency_id: 'ARS',
          },
        ],
        external_reference: String(pedidoCreado.id),
        payment_methods: {
          excluded_payment_types: excludedTypes,
        },
        back_urls: {
          success: `${siteUrl}/perfil?pago=ok&pedido=${pedidoCreado.numero_pedido}`,
          pending: `${siteUrl}/perfil?pago=pendiente&pedido=${pedidoCreado.numero_pedido}`,
          failure: `${siteUrl}/perfil?pago=fallo&pedido=${pedidoCreado.numero_pedido}`,
        },
        auto_return: 'approved',
        notification_url: `${siteUrl}/api/mp/webhook?localId=${encodeURIComponent(localId)}`,
      };

      const mpRes = await fetch('https://api.mercadopago.com/checkout/preferences', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${mpToken}`,
        },
        body: JSON.stringify(mpBody),
      });

      const mpData = await mpRes.json();

      if (!mpRes.ok || !mpData.init_point) {
        return new Response(
          JSON.stringify({
            error:
              'No se pudo iniciar el pago con Mercado Pago. Probá con Transferencia o Efectivo.',
          }),
          { status: 502 }
        );
      }

      await supabaseAdmin
        .from('pedidos')
        .update({ mp_preference_id: mpData.id })
        .eq('id', pedidoCreado.id);

      return new Response(
        JSON.stringify({
          ok: true,
          numero_pedido: pedidoCreado.numero_pedido,
          init_point: mpData.init_point,
        }),
        { status: 200 }
      );
    }

    return new Response(
      JSON.stringify({
        ok: true,
        numero_pedido: pedidoCreado.numero_pedido,
      }),
      { status: 200 }
    );
  } catch (err) {
    console.error('Error en /api/pedidos/crear:', err);
    return new Response(JSON.stringify({ error: 'Error interno al procesar el pedido.' }), {
      status: 500,
    });
  }
};
