import type { APIRoute } from 'astro';
import { supabaseAdmin, verifySessionToken } from '../../../lib/supabaseAdmin';

export const prerender = false;

const METODOS_VALIDOS = ['efectivo', 'transferencia', 'tarjeta_debito', 'tarjeta_credito', 'qr'];

export const POST: APIRoute = async ({ request, cookies }) => {
  try {
    const body = await request.json();
    const {
      localId,
      clienteNombre,
      clienteTelefono,
      tipoEntrega,
      direccionTexto,
      costoEnvioManual,
      metodoPago,
      tiempoEstimadoMin,
      notas,
      items,
    } = body;

    if (!localId) {
      return new Response(JSON.stringify({ error: 'Local inválido.' }), { status: 400 });
    }

    const cookieVal = cookies.get(`mozza_staff_${localId}`)?.value;
    const rawPayload = verifySessionToken(cookieVal);
    if (!rawPayload) {
      return new Response(
        JSON.stringify({ error: 'Sesión de mostrador expirada. Volvé a iniciar sesión.' }),
        { status: 401 }
      );
    }
    const session = JSON.parse(rawPayload);
    if (session.role !== 'staff' || session.localId !== localId || session.exp <= Date.now()) {
      return new Response(JSON.stringify({ error: 'No autorizado.' }), { status: 401 });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return new Response(JSON.stringify({ error: 'Agregá al menos un producto al pedido.' }), {
        status: 400,
      });
    }

    if (!['delivery', 'retiro'].includes(tipoEntrega)) {
      return new Response(JSON.stringify({ error: 'Modalidad de entrega inválida.' }), {
        status: 400,
      });
    }

    if (!METODOS_VALIDOS.includes(metodoPago)) {
      return new Response(JSON.stringify({ error: 'Medio de pago inválido.' }), { status: 400 });
    }

    const { data: localDb } = await supabaseAdmin
      .from('locales')
      .select('id, comision_delivery')
      .eq('id', localId)
      .maybeSingle();

    const comisionLocal = Number(localDb?.comision_delivery ?? 1000);

    const { data: productosDb } = await supabaseAdmin
      .from('productos')
      .select(
        'id, categoria_id, nombre, precio_efectivo, precio_lista, precio_mitad_efectivo, precio_mitad_lista'
      )
      .eq('local_id', localId);

    const prodMap = new Map((productosDb || []).map((p) => [p.id, p]));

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
      const prod = prodMap.get(rawItem.productoId);
      if (!prod) continue;

      const esMedia = rawItem.esMitad === true;
      const basePrice = esMedia
        ? Number(esEfectivo ? prod.precio_mitad_efectivo : prod.precio_mitad_lista)
        : Number(esEfectivo ? prod.precio_efectivo : prod.precio_lista);

      let totalLinea = basePrice * cant;
      let promoNombreAplicada = '';

      if (!esMedia) {
        const promoAplicable =
          promosHoy.find((pr) => pr.aplica_a === 'producto' && pr.producto_id === prod.id) ||
          promosHoy.find(
            (pr) => pr.aplica_a === 'categoria' && pr.categoria_id === prod.categoria_id
          ) ||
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
            totalLinea = basePrice * Math.ceil(cant / 2);
          }
        }
      }

      const unitarioFinal = Math.round(totalLinea / cant);
      const varianteBase = esMedia ? '1/2 Pizza' : String(rawItem.variante || '').trim();
      const varianteFinal =
        [varianteBase, promoNombreAplicada ? `Promo: ${promoNombreAplicada}` : '']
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

    const costoEnvio = tipoEntrega === 'delivery' ? Math.max(0, Number(costoEnvioManual) || 0) : 0;
    const comisionEnvioAplicada =
      tipoEntrega === 'delivery' && costoEnvio > 0
        ? Math.min(comisionLocal, costoEnvio)
        : 0;
    const totalFinal = subtotalItems + costoEnvio;

    const nombreTrim = String(clienteNombre || 'Cliente Mostrador').trim().slice(0, 80);
    const telTrim = String(clienteTelefono || '').trim().slice(0, 40);
    const mins = Number(tiempoEstimadoMin) || 30;

    const { data: nuevoPedido, error: pedErr } = await supabaseAdmin
      .from('pedidos')
      .insert({
        local_id: localId,
        cliente_id: null,
        cliente_nombre_mostrador: nombreTrim,
        cliente_telefono_mostrador: telTrim || null,
        origen: 'mostrador',
        tipo_entrega: tipoEntrega,
        metodo_pago: metodoPago,
        direccion_texto:
          tipoEntrega === 'delivery'
            ? String(direccionTexto || '').trim().slice(0, 220)
            : 'Retiro en local',
        costo_envio: costoEnvio,
        comision_envio: comisionEnvioAplicada,
        hora_entrega: `${mins} min (Mostrador)`,
        tiempo_estimado_min: mins,
        aceptado_at: new Date().toISOString(),
        notas: notas ? String(notas).trim().slice(0, 300) : null,
        total: totalFinal,
        estado: 'preparando',
      })
      .select('id, numero_pedido')
      .single();

    if (pedErr || !nuevoPedido) {
      return new Response(
        JSON.stringify({ error: pedErr?.message || 'Error al crear pedido.' }),
        { status: 400 }
      );
    }

    await supabaseAdmin.from('pedido_items').insert(
      itemsParaInsertar.map((it) => ({
        ...it,
        pedido_id: nuevoPedido.id,
      }))
    );

    return new Response(
      JSON.stringify({ ok: true, id: nuevoPedido.id, numero_pedido: nuevoPedido.numero_pedido }),
      { status: 200 }
    );
  } catch (err) {
    console.error('Error en /api/admin/pedido-mostrador:', err);
    return new Response(
      JSON.stringify({ error: 'Error interno al crear pedido de mostrador.' }),
      { status: 500 }
    );
  }
};
