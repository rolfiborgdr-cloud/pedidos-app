import type { APIRoute } from 'astro';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';
import { escapeHtml } from '../../../lib/supabase';

export const prerender = false;

function getArgentinaDayOfWeek(): number {
  const dayStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Argentina/Buenos_Aires',
    weekday: 'short',
  }).format(new Date());
  const map: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return map[dayStr] ?? new Date().getDay();
}

export const POST: APIRoute = async ({ request }) => {
  try {
    // 1. Verificar identidad real del cliente mediante su token JWT
    const authHeader = request.headers.get('Authorization') || '';
    const jwt = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!jwt) {
      return new Response(JSON.stringify({ error: 'Sesión no válida. Volvé a iniciar sesión.' }), { status: 401 });
    }

    const { data: authData, error: authErr } = await supabaseAdmin.auth.getUser(jwt);
    if (authErr || !authData?.user) {
      return new Response(JSON.stringify({ error: 'Tu sesión expiró. Ingresá nuevamente.' }), { status: 401 });
    }
    const clienteId = authData.user.id;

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

    if (!localId || !Array.isArray(items) || items.length === 0) {
      return new Response(JSON.stringify({ error: 'El carrito está vacío o faltan datos.' }), { status: 400 });
    }

    if (!['delivery', 'retiro'].includes(tipoEntrega) || !['efectivo', 'virtual'].includes(metodoPago)) {
      return new Response(JSON.stringify({ error: 'Modalidad de entrega o pago inválida.' }), { status: 400 });
    }

    if (tipoEntrega === 'delivery' && !String(direccionBase || '').trim()) {
      return new Response(JSON.stringify({ error: 'Seleccioná una dirección de envío.' }), { status: 400 });
    }

    // 2. Anti-spam: máximo 3 pedidos activos simultáneos por cliente
    const { count: activeOrdersCount } = await supabaseAdmin
      .from('pedidos')
      .select('id', { count: 'exact', head: true })
      .eq('local_id', localId)
      .eq('cliente_id', clienteId)
      .in('estado', ['pendiente', 'preparando', 'en_camino']);

    if ((activeOrdersCount || 0) >= 3) {
      return new Response(
        JSON.stringify({ error: 'Ya tenés 3 pedidos activos en curso. Esperá a que se entreguen antes de enviar otro.' }),
        { status: 429 }
      );
    }

    // 3. Traer catálogo real, promociones del día y zonas desde Supabase
    const todayDow = getArgentinaDayOfWeek();
    const [{ data: prodsDB }, { data: promosDB }, { data: zonasDB }] = await Promise.all([
      supabaseAdmin.from('productos').select('*').eq('local_id', localId).eq('disponible', true),
      supabaseAdmin.from('promociones').select('*').eq('local_id', localId).eq('activa', true),
      supabaseAdmin.from('zonas_envio').select('*').eq('local_id', localId).eq('activa', true),
    ]);

    const productos = prodsDB || [];
    const activePromosToday = (promosDB || []).filter((pr: any) => (pr.dias_semana || []).includes(todayDow));
    const zonas = zonasDB || [];

    const getPromo = (prodId: string, catId: string) =>
      activePromosToday.find((p: any) => p.aplica_a === 'producto' && p.producto_id === prodId) ||
      activePromosToday.find((p: any) => p.aplica_a === 'categoria' && p.categoria_id === catId) ||
      activePromosToday.find((p: any) => p.aplica_a === 'todo') ||
      null;

    // 4. Recalcular cada ítem desde los precios reales de la base de datos
    let subtotal = 0;
    const sanitizedItemsPayload: any[] = [];

    for (const rawItem of items) {
      const cantidad = Math.max(1, Math.min(50, Math.floor(Number(rawItem.cantidad) || 1)));
      const notaItem = escapeHtml(String(rawItem.notaItem || '').slice(0, 140));
      const varianteRaw = String(rawItem.variante || '').slice(0, 120);

      // Caso A: Pizza Mitad y Mitad
      if (rawItem.half2ProductoId) {
        const p1 = productos.find((p: any) => p.id === rawItem.productoId);
        const p2 = productos.find((p: any) => p.id === rawItem.half2ProductoId);
        if (!p1 || !p2 || !p1.precio_mitad_efectivo || !p2.precio_mitad_efectivo) {
          return new Response(JSON.stringify({ error: 'Una de las mitades elegidas ya no está disponible.' }), { status: 400 });
        }

        const unitPrice =
          metodoPago === 'efectivo'
            ? Number(p1.precio_mitad_efectivo) + Number(p2.precio_mitad_efectivo)
            : Number(p1.precio_mitad_lista) + Number(p2.precio_mitad_lista);

        subtotal += unitPrice * cantidad;
        const varianteFinal = [
          escapeHtml(`1/2 ${p1.nombre} + 1/2 ${p2.nombre}`),
          notaItem ? `Nota: ${notaItem}` : '',
        ]
          .filter(Boolean)
          .join(' • ');

        sanitizedItemsPayload.push({
          producto_id: p1.id,
          nombre_producto: 'Pizza Mitad y Mitad',
          variante: varianteFinal || null,
          cantidad,
          precio_unitario: unitPrice,
        });
        continue;
      }

      // Caso B: Producto estándar o 1/2 pizza individual
      const prod = productos.find((p: any) => p.id === rawItem.productoId);
      if (!prod) {
        return new Response(JSON.stringify({ error: 'Uno de los productos ya no está disponible.' }), { status: 400 });
      }

      const esMitad = varianteRaw === '1/2 Pizza';
      const baseUnit =
        metodoPago === 'efectivo'
          ? esMitad && prod.precio_mitad_efectivo
            ? Number(prod.precio_mitad_efectivo)
            : Number(prod.precio_efectivo)
          : esMitad && prod.precio_mitad_lista
            ? Number(prod.precio_mitad_lista)
            : Number(prod.precio_lista);

      const rawLineTotal = baseUnit * cantidad;
      const promo = getPromo(prod.id, prod.categoria_id);
      let finalLineTotal = rawLineTotal;

      if (promo) {
        if (promo.tipo_descuento === 'porcentaje') {
          finalLineTotal = Math.round(rawLineTotal * (1 - Number(promo.valor) / 100));
        } else if (promo.tipo_descuento === 'monto_fijo') {
          finalLineTotal = Math.max(0, rawLineTotal - Number(promo.valor) * cantidad);
        } else if (promo.tipo_descuento === '2x1') {
          finalLineTotal = Math.ceil(cantidad / 2) * baseUnit;
        }
      }

      const effectiveUnit = Math.round(finalLineTotal / cantidad);
      subtotal += finalLineTotal;

      const varianteFinal = [
        varianteRaw ? escapeHtml(varianteRaw) : '',
        notaItem ? `Nota: ${notaItem}` : '',
        promo ? `Promo: ${escapeHtml(promo.nombre)}` : '',
      ]
        .filter(Boolean)
        .join(' • ');

      sanitizedItemsPayload.push({
        producto_id: prod.id,
        nombre_producto: escapeHtml(prod.nombre),
        variante: varianteFinal || null,
        cantidad,
        precio_unitario: effectiveUnit,
      });
    }

    // 5. Validar y aplicar Ticket de Regalo / Cupón en el servidor
    let validTicket: any = null;
    let ticketDiscount = 0;

    if (ticketCodigo) {
      const cleanCode = String(ticketCodigo).trim().toUpperCase();
      const { data: ticket } = await supabaseAdmin
        .from('tickets_regalo')
        .select('*, productos(*)')
        .eq('local_id', localId)
        .eq('codigo', cleanCode)
        .eq('activo', true)
        .single();

      if (!ticket || ticket.usos_actuales >= ticket.usos_maximos) {
        return new Response(JSON.stringify({ error: 'El ticket ingresado ya no es válido o fue utilizado.' }), { status: 400 });
      }

      if (ticket.fecha_vencimiento) {
        const todayAr = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'America/Argentina/Buenos_Aires',
        }).format(new Date());
        if (todayAr > ticket.fecha_vencimiento) {
          return new Response(JSON.stringify({ error: 'El ticket ingresado está vencido.' }), { status: 400 });
        }
      }

      validTicket = ticket;

      if (ticket.tipo === 'producto_gratis' && ticket.productos) {
        const giftProd = ticket.productos;
        ticketDiscount =
          metodoPago === 'efectivo' ? Number(giftProd.precio_efectivo || 0) : Number(giftProd.precio_lista || 0);

        sanitizedItemsPayload.unshift({
          producto_id: giftProd.id,
          nombre_producto: `🎁 ${escapeHtml(giftProd.nombre)}`,
          variante: `Canje Ticket ${escapeHtml(ticket.codigo)}`,
          cantidad: 1,
          precio_unitario: 0,
        });
      } else if (ticket.tipo === 'saldo_fijo') {
        ticketDiscount = Math.min(subtotal, Number(ticket.valor || 0));
      } else if (ticket.tipo === 'porcentaje') {
        ticketDiscount = Math.round(subtotal * (Number(ticket.valor || 0) / 100));
      }
    }

    const afterTicket = Math.max(0, subtotal - ticketDiscount);

    // 6. Calcular envío real según zona
    let costoEnvio = 0;
    let zonaNombre = '';

    if (tipoEntrega === 'delivery' && zonas.length > 0) {
      const zona = zonas.find((z: any) => z.id === zonaId) || zonas[0];
      if (validTicket?.envio_gratis) {
        costoEnvio = 0;
        zonaNombre = `${zona.nombre} (Bonificado por Ticket)`;
      } else {
        costoEnvio = Number(zona.precio || 0);
        zonaNombre = zona.nombre;
      }
    }

    const direccionCompleta =
      tipoEntrega === 'delivery'
        ? escapeHtml(`${String(direccionBase).trim()}${zonaNombre ? ` [${zonaNombre}]` : ''}`).slice(0, 260)
        : null;

    // 7. Insertar pedido e ítems con permisos de servidor
    const { data: pedido, error: insertErr } = await supabaseAdmin
      .from('pedidos')
      .insert({
        local_id: localId,
        cliente_id: clienteId,
        tipo_entrega: tipoEntrega,
        direccion_texto: direccionCompleta,
        metodo_pago: metodoPago,
        costo_envio: costoEnvio,
        total: afterTicket + costoEnvio,
        hora_entrega: escapeHtml(String(horaEntrega || 'Lo antes posible')).slice(0, 40),
        ticket_codigo: validTicket ? validTicket.codigo : null,
        monto_descuento_ticket: ticketDiscount,
        notas: notas ? escapeHtml(String(notas).trim()).slice(0, 280) : null,
        estado: 'pendiente',
      })
      .select('id, numero_pedido')
      .single();

    if (insertErr || !pedido) {
      return new Response(JSON.stringify({ error: 'No se pudo registrar el pedido.' }), { status: 500 });
    }

    const itemsWithOrderId = sanitizedItemsPayload.map((item) => ({
      ...item,
      pedido_id: pedido.id,
    }));

    await supabaseAdmin.from('pedido_items').insert(itemsWithOrderId);

    if (validTicket) {
      await supabaseAdmin.rpc('consumir_ticket_regalo', { p_ticket_id: validTicket.id });
    }

    return new Response(
      JSON.stringify({
        ok: true,
        id: pedido.id,
        numero_pedido: pedido.numero_pedido,
      }),
      { status: 200 }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ error: 'Error interno al procesar el pedido.' }), { status: 500 });
  }
};