import type { APIRoute } from 'astro';
import { supabaseAdmin, verifySessionToken } from '../../../lib/supabaseAdmin';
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

export const POST: APIRoute = async ({ request, cookies }) => {
  try {
    const body = await request.json();
    const {
      localId,
      clienteNombre,
      clienteTelefono,
      tipoEntrega,
      direccionTexto,
      zonaId,
      metodoPago,
      tiempoEstimadoMin,
      notas,
      items,
    } = body;

    if (!localId) {
      return new Response(JSON.stringify({ error: 'Local inválido.' }), { status: 400 });
    }

    // Validar cookie HttpOnly del mostrador
    const cookieVal = cookies.get(`mozza_staff_${localId}`)?.value;
    const rawPayload = verifySessionToken(cookieVal);
    if (!rawPayload) {
      return new Response(JSON.stringify({ error: 'Sesión de mostrador expirada.' }), { status: 401 });
    }

    const session = JSON.parse(rawPayload);
    if (session.role !== 'staff' || session.localId !== localId || session.exp <= Date.now()) {
      return new Response(JSON.stringify({ error: 'Sesión inválida o vencida.' }), { status: 401 });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return new Response(JSON.stringify({ error: 'Agregá al menos un producto al pedido.' }), { status: 400 });
    }

    if (!['delivery', 'retiro'].includes(tipoEntrega) || !['efectivo', 'virtual'].includes(metodoPago)) {
      return new Response(JSON.stringify({ error: 'Modalidad o pago inválido.' }), { status: 400 });
    }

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

    let subtotal = 0;
    const sanitizedItemsPayload: any[] = [];

    for (const rawItem of items) {
      const cantidad = Math.max(1, Math.min(50, Math.floor(Number(rawItem.cantidad) || 1)));
      const notaItem = escapeHtml(String(rawItem.notaItem || '').slice(0, 140));
      const varianteRaw = String(rawItem.variante || '').slice(0, 120);

      if (rawItem.half2ProductoId) {
        const p1 = productos.find((p: any) => p.id === rawItem.productoId);
        const p2 = productos.find((p: any) => p.id === rawItem.half2ProductoId);
        if (!p1 || !p2 || !p1.precio_mitad_efectivo || !p2.precio_mitad_efectivo) {
          return new Response(JSON.stringify({ error: 'Una de las mitades elegidas no está disponible.' }), { status: 400 });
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

    let costoEnvio = 0;
    let direccionCompleta: string | null = null;

    if (tipoEntrega === 'delivery') {
      const zona = zonas.find((z: any) => z.id === zonaId);
      costoEnvio = zona ? Number(zona.precio || 0) : 0;
      const dirClean = String(direccionTexto || '').trim();
      direccionCompleta = escapeHtml(
        `${dirClean || 'Delivery Mostrador'}${zona ? ` [${zona.nombre}]` : ''}`
      ).slice(0, 260);
    }

    const mins = [15, 30, 45, 60].includes(Number(tiempoEstimadoMin)) ? Number(tiempoEstimadoMin) : 15;
    const nowIso = new Date().toISOString();
    const nombreFinal = escapeHtml(String(clienteNombre || '').trim() || 'Cliente Mostrador').slice(0, 80);
    const telFinal = clienteTelefono ? escapeHtml(String(clienteTelefono).trim()).slice(0, 40) : null;

    const { data: pedido, error: insertErr } = await supabaseAdmin
      .from('pedidos')
      .insert({
        local_id: localId,
        cliente_id: null,
        cliente_nombre_mostrador: nombreFinal,
        cliente_telefono_mostrador: telFinal,
        origen: 'mostrador',
        tipo_entrega: tipoEntrega,
        direccion_texto: direccionCompleta,
        metodo_pago: metodoPago,
        costo_envio: costoEnvio,
        total: subtotal + costoEnvio,
        hora_entrega: 'Mostrador',
        tiempo_estimado_min: mins,
        aceptado_at: nowIso,
        notas: notas ? escapeHtml(String(notas).trim()).slice(0, 280) : null,
        estado: 'preparando',
      })
      .select('id, numero_pedido')
      .single();

    if (insertErr || !pedido) {
      return new Response(JSON.stringify({ error: 'No se pudo crear el pedido de mostrador.' }), { status: 500 });
    }

    const itemsWithOrderId = sanitizedItemsPayload.map((item) => ({
      ...item,
      pedido_id: pedido.id,
    }));

    await supabaseAdmin.from('pedido_items').insert(itemsWithOrderId);

    return new Response(
      JSON.stringify({
        ok: true,
        id: pedido.id,
        numero_pedido: pedido.numero_pedido,
      }),
      { status: 200 }
    );
  } catch {
    return new Response(JSON.stringify({ error: 'Error interno al crear pedido en mostrador.' }), { status: 500 });
  }
};