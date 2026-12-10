import type { APIRoute } from 'astro';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';

export const prerender = false;

const METODOS_VALIDOS = ['efectivo', 'transferencia', 'tarjeta_debito', 'tarjeta_credito', 'qr'];
const METODOS_SOLO_LOCAL = ['tarjeta_debito', 'tarjeta_credito', 'qr'];

function calcularDistanciaMetros(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371e3;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dp / 2) * Math.sin(dp / 2) +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export const POST: APIRoute = async ({ request }) => {
  try {
    const authHeader = request.headers.get('Authorization') || '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!jwt) {
      return new Response(JSON.stringify({ error: 'Sesión requerida.' }), { status: 401 });
    }

    const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(jwt);
    if (userErr || !userData?.user) {
      return new Response(JSON.stringify({ error: 'Sesión inválida o expirada.' }), { status: 401 });
    }
    const clienteId = userData.user.id;

    const body = await request.json();
    const {
      localId,
      tipoEntrega,
      metodoPago,
      direccionTexto,
      direccionLat,
      direccionLng,
      horaEntrega,
      notas,
      ticketCodigo,
      items,
    } = body;

    if (!localId || !Array.isArray(items) || items.length === 0) {
      return new Response(JSON.stringify({ error: 'El carrito está vacío o el local es inválido.' }), { status: 400 });
    }

    if (!['delivery', 'retiro'].includes(tipoEntrega)) {
      return new Response(JSON.stringify({ error: 'Tipo de entrega inválido.' }), { status: 400 });
    }

    if (!METODOS_VALIDOS.includes(metodoPago)) {
      return new Response(JSON.stringify({ error: 'Forma de pago inválida.' }), { status: 400 });
    }

    if (tipoEntrega === 'delivery' && METODOS_SOLO_LOCAL.includes(metodoPago)) {
      return new Response(
        JSON.stringify({ error: 'Tarjetas y QR están disponibles únicamente para retiro en el local.' }),
        { status: 400 }
      );
    }

    // Anti-spam: máximo 3 pedidos activos simultáneos por cliente
    const { count: pedidosActivos } = await supabaseAdmin
      .from('pedidos')
      .select('id', { count: 'exact', head: true })
      .eq('cliente_id', clienteId)
      .in('estado', ['pendiente', 'preparando', 'en_camino']);

    if ((pedidosActivos || 0) >= 3) {
      return new Response(
        JSON.stringify({ error: 'Ya tenés 3 pedidos en curso. Esperá a que se entreguen para pedir de nuevo.' }),
        { status: 429 }
      );
    }

    // Datos del local
    const { data: local } = await supabaseAdmin
      .from('locales')
      .select('id, lat, lng, activo')
      .eq('id', localId)
      .eq('activo', true)
      .single();

    if (!local) {
      return new Response(JSON.stringify({ error: 'Local no disponible.' }), { status: 404 });
    }

    // Catálogo real desde DB
    const { data: productosDb } = await supabaseAdmin
      .from('productos')
      .select('id, categoria_id, nombre, precio_efectivo, precio_lista, precio_mitad_efectivo, precio_mitad_lista, disponible')
      .eq('local_id', localId);

    const prodMap = new Map((productosDb || []).map((p) => [p.id, p]));

    // Promociones activas hoy (hora Argentina)
    const diaAr = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Argentina/Buenos_Aires',
        weekday: 'short',
      })
        .format(new Date())
        .replace('Sun', '0')
        .replace('Mon', '1')
        .replace('Tue', '2')
        .replace('Wed', '3')
        .replace('Thu', '4')
        .replace('Fri', '5')
        .replace('Sat', '6')
    );

    const { data: promosDb } = await supabaseAdmin
      .from('promociones')
      .select('*')
      .eq('local_id', localId)
      .eq('activa', true);

    const promosHoy = (promosDb || []).filter(
      (pr) => Array.isArray(pr.dias_semana) && pr.dias_semana.includes(diaAr)
    );

    const esEfectivo = metodoPago === 'efectivo';
    let subtotalItems = 0;
    const itemsParaInsertar: Array<{
      producto_id: string | null;
      nombre_producto: string;
      variante: string | null;
      cantidad: number;
      precio_unitario: number;
    }> = [];

    for (const rawItem of items) {
      const cant = Math.max(1, Math.min(30, Number(rawItem.cantidad) || 1));
      const notaItem = rawItem.nota ? String(rawItem.nota).trim().slice(0, 120) : '';

      // Caso 1: Pizza Mitad y Mitad
      if (rawItem.esMitadCombinada && rawItem.mitad1Id && rawItem.mitad2Id) {
        const p1 = prodMap.get(rawItem.mitad1Id);
        const p2 = prodMap.get(rawItem.mitad2Id);
        if (!p1 || !p2 || !p1.disponible || !p2.disponible) {
          return new Response(JSON.stringify({ error: 'Una de las mitades elegidas no está disponible.' }), { status: 400 });
        }
        const m1 = Number(esEfectivo ? p1.precio_mitad_efectivo : p1.precio_mitad_lista) || 0;
        const m2 = Number(esEfectivo ? p2.precio_mitad_efectivo : p2.precio_mitad_lista) || 0;
        if (m1 <= 0 || m2 <= 0) {
          return new Response(JSON.stringify({ error: 'Una de las pizzas no se vende por mitad.' }), { status: 400 });
        }
        const unitPrice = Math.round(m1 + m2);
        const varTexto = `1/2 ${p1.nombre} + 1/2 ${p2.nombre}${notaItem ? ` (${notaItem})` : ''}`;

        subtotalItems += unitPrice * cant;
        itemsParaInsertar.push({
          producto_id: p1.id,
          nombre_producto: 'Pizza Mitad y Mitad',
          variante: varTexto,
          cantidad: cant,
          precio_unitario: unitPrice,
        });
        continue;
      }

      // Caso 2: Producto estándar o 1/2 individual
      const prod = prodMap.get(rawItem.productoId);
      if (!prod || !prod.disponible) {
        return new Response(JSON.stringify({ error: 'Uno de los productos ya no tiene stock.' }), { status: 400 });
      }

      const esMedia = rawItem.esMitad === true;
      const basePrice = esMedia
        ? Number(esEfectivo ? prod.precio_mitad_efectivo : prod.precio_mitad_lista)
        : Number(esEfectivo ? prod.precio_efectivo : prod.precio_lista);

      if (!basePrice || basePrice <= 0) {
        return new Response(JSON.stringify({ error: `Precio inválido para ${prod.nombre}.` }), { status: 400 });
      }

      // Aplicar promoción si corresponde (solo en unidades enteras)
      let totalLinea = basePrice * cant;
      let promoNombreAplicada = '';

      if (!esMedia) {
        const promoAplicable =
          promosHoy.find((pr) => pr.aplica_a === 'producto' && pr.producto_id === prod.id) ||
          promosHoy.find((pr) => pr.aplica_a === 'categoria' && pr.categoria_id === prod.categoria_id) ||
          promosHoy.find((pr) => pr.aplica_a === 'todo');

        if (promoAplicable) {
          promoNombreAplicada = promoAplicable.nombre || '';
          if (promoAplicable.tipo_descuento === 'precio_fijo') {
            const promoUnit = esEfectivo
              ? Number(promoAplicable.precio_promo_efectivo ?? basePrice)
              : Number(promoAplicable.precio_promo_lista ?? basePrice);
            totalLinea = promoUnit * cant;
          } else if (promoAplicable.tipo_descuento === 'porcentaje') {
            totalLinea = Math.round(totalLinea * (1 - Number(promoAplicable.valor) / 100));
          } else if (promoAplicable.tipo_descuento === 'monto_fijo') {
            totalLinea = Math.max(0, totalLinea - Number(promoAplicable.valor) * cant);
          } else if (promoAplicable.tipo_descuento === '2x1' && cant >= 2) {
            const pagas = Math.ceil(cant / 2);
            totalLinea = basePrice * pagas;
          }
        }
      }

      const unitarioFinal = Math.round(totalLinea / cant);
      const varianteBase = rawItem.variante ? String(rawItem.variante).trim().slice(0, 80) : '';
      const varianteFinal =
        [varianteBase, notaItem ? `(${notaItem})` : '', promoNombreAplicada ? `Promo: ${promoNombreAplicada}` : '']
          .filter(Boolean)
          .join(' • ') || null;

      subtotalItems += unitarioFinal * cant;
      itemsParaInsertar.push({
        producto_id: prod.id,
        nombre_producto: prod.nombre,
        variante: varianteFinal,
        cantidad: cant,
        precio_unitario: unitarioFinal,
      });
    }

    // Cálculo de costo de envío en servidor
    let costoEnvio = 0;
    if (tipoEntrega === 'delivery') {
      if (!direccionTexto || !String(direccionTexto).trim()) {
        return new Response(JSON.stringify({ error: 'Ingresá una dirección para delivery.' }), { status: 400 });
      }
      const { data: zonas } = await supabaseAdmin
        .from('zonas_envio')
        .select('id, nombre, precio, radio_metros')
        .eq('local_id', localId)
        .eq('activa', true)
        .order('radio_metros', { ascending: true });

      if (zonas && zonas.length > 0) {
        if (typeof direccionLat === 'number' && typeof direccionLng === 'number' && local.lat && local.lng) {
          const dist = calcularDistanciaMetros(local.lat, local.lng, direccionLat, direccionLng);
          const zonaMatch = zonas.find((z) => Number(z.radio_metros) >= dist);
          if (!zonaMatch) {
            return new Response(
              JSON.stringify({ error: 'La dirección está fuera del radio de entrega del local.' }),
              { status: 400 }
            );
          }
          costoEnvio = Number(zonaMatch.precio) || 0;
        } else {
          costoEnvio = Number(zonas[0].precio) || 0;
        }
      }
    }

    // Validación de Ticket de Regalo / Cupón
    let montoDescuentoTicket = 0;
    let ticketValido: any = null;
    if (ticketCodigo && String(ticketCodigo).trim()) {
      const codeClean = String(ticketCodigo).trim().toUpperCase();
      const { data: tk } = await supabaseAdmin
        .from('tickets_regalo')
        .select('*')
        .eq('local_id', localId)
        .eq('codigo', codeClean)
        .eq('activo', true)
        .single();

      if (!tk || tk.usos_actuales >= tk.usos_maximos) {
        return new Response(JSON.stringify({ error: 'El ticket ingresado no es válido o ya fue utilizado.' }), { status: 400 });
      }
      if (tk.fecha_vencimiento && tk.fecha_vencimiento < new Date().toISOString().slice(0, 10)) {
        return new Response(JSON.stringify({ error: 'El ticket ingresado está vencido.' }), { status: 400 });
      }

      ticketValido = tk;
      if (tk.envio_gratis) {
        costoEnvio = 0;
      }

      if (tk.tipo === 'saldo_fijo') {
        montoDescuentoTicket = Math.min(subtotalItems, Number(tk.valor) || 0);
      } else if (tk.tipo === 'porcentaje') {
        montoDescuentoTicket = Math.round(subtotalItems * ((Number(tk.valor) || 0) / 100));
      } else if (tk.tipo === 'producto_gratis' && tk.producto_id) {
        const prodRegalo = prodMap.get(tk.producto_id);
        if (prodRegalo) {
          itemsParaInsertar.push({
            producto_id: prodRegalo.id,
            nombre_producto: `🎁 ${prodRegalo.nombre}`,
            variante: `Ticket ${tk.codigo}`,
            cantidad: 1,
            precio_unitario: 0,
          });
        }
      }
    }

    const totalFinal = Math.max(0, subtotalItems - montoDescuentoTicket + costoEnvio);

    // Insertar pedido
    const { data: nuevoPedido, error: pedErr } = await supabaseAdmin
      .from('pedidos')
      .insert({
        local_id: localId,
        cliente_id: clienteId,
        tipo_entrega: tipoEntrega,
        metodo_pago: metodoPago,
        direccion_texto: tipoEntrega === 'delivery' ? String(direccionTexto).trim().slice(0, 220) : 'Retiro en local',
        direccion_lat: tipoEntrega === 'delivery' && typeof direccionLat === 'number' ? direccionLat : null,
        direccion_lng: tipoEntrega === 'delivery' && typeof direccionLng === 'number' ? direccionLng : null,
        costo_envio: costoEnvio,
        hora_entrega: horaEntrega ? String(horaEntrega).slice(0, 40) : 'Confirmado por el local',
        notas: notas ? String(notas).trim().slice(0, 300) : null,
        ticket_codigo: ticketValido ? ticketValido.codigo : null,
        monto_descuento_ticket: montoDescuentoTicket,
        subtotal: subtotalItems,
        total: totalFinal,
        estado: 'pendiente',
      })
      .select('id, numero_pedido')
      .single();

    if (pedErr || !nuevoPedido) {
      return new Response(JSON.stringify({ error: pedErr?.message || 'Error al registrar pedido.' }), { status: 400 });
    }

    const itemsConPedidoId = itemsParaInsertar.map((it) => ({
      ...it,
      pedido_id: nuevoPedido.id,
    }));

    const { error: itemsErr } = await supabaseAdmin.from('pedido_items').insert(itemsConPedidoId);
    if (itemsErr) {
      await supabaseAdmin.from('pedidos').delete().eq('id', nuevoPedido.id);
      return new Response(JSON.stringify({ error: 'Error al guardar el detalle del pedido.' }), { status: 400 });
    }

    if (ticketValido) {
      await supabaseAdmin.rpc('consumir_ticket_regalo', { p_ticket_id: ticketValido.id });
    }

    return new Response(
      JSON.stringify({
        ok: true,
        id: nuevoPedido.id,
        pedidoId: nuevoPedido.id,
        numero_pedido: nuevoPedido.numero_pedido,
        numeroPedido: nuevoPedido.numero_pedido,
      }),
      { status: 200 }
    );
  } catch (err) {
    console.error('Error en /api/pedidos/crear:', err);
    return new Response(JSON.stringify({ error: 'Error interno al procesar el pedido.' }), { status: 500 });
  }
};
