import type { APIRoute } from 'astro';
import { supabaseAdmin, verifySessionToken } from '../../../lib/supabaseAdmin';

export const prerender = false;

export const POST: APIRoute = async ({ request, cookies }) => {
  try {
    const { localId, action, orderId } = await request.json();
    if (!localId) {
      return new Response(JSON.stringify({ error: 'Local inválido.' }), { status: 400 });
    }

    if (action === 'logout') {
      cookies.delete(`mozza_cadete_${localId}`, { path: '/' });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    const cookieVal = cookies.get(`mozza_cadete_${localId}`)?.value;
    const rawPayload = verifySessionToken(cookieVal);
    if (!rawPayload) {
      return new Response(JSON.stringify({ error: 'Sesión expirada. Volvé a ingresar.' }), { status: 401 });
    }

    const session = JSON.parse(rawPayload);
    if (session.role !== 'cadete' || session.localId !== localId || !session.cadeteId || session.exp <= Date.now()) {
      return new Response(JSON.stringify({ error: 'Sesión inválida o vencida.' }), { status: 401 });
    }

    if (action === 'list_orders') {
      const { data, error } = await supabaseAdmin
        .from('pedidos')
        .select(`
          id, numero_pedido, direccion_texto, metodo_pago, total, notas, hora_entrega, created_at,
          clientes ( nombre, apellido, telefono ),
          pedido_items ( nombre_producto, variante, cantidad )
        `)
        .eq('local_id', localId)
        .eq('cadete_id', session.cadeteId)
        .eq('estado', 'en_camino')
        .order('listo_envio_at', { ascending: true });

      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ data }), { status: 200 });
    }

    if (action === 'mark_delivered' && orderId) {
      const { error } = await supabaseAdmin
        .from('pedidos')
        .update({ estado: 'entregado' })
        .eq('id', orderId)
        .eq('local_id', localId)
        .eq('cadete_id', session.cadeteId);

      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    return new Response(JSON.stringify({ error: 'Acción no permitida.' }), { status: 400 });
  } catch {
    return new Response(JSON.stringify({ error: 'Error en servidor de reparto.' }), { status: 500 });
  }
};