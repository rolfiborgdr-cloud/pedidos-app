import type { APIRoute } from 'astro';
import { supabaseAdmin, verifySessionToken } from '../../../lib/supabaseAdmin';
import { getValidMpToken } from '../../../lib/mercadopago';

export const prerender = false;

function isAuthorizedStaff(cookies: any, localId: string): boolean {
  const cookieVal = cookies.get(`mozza_staff_${localId}`)?.value;
  const rawPayload = verifySessionToken(cookieVal);
  if (!rawPayload) return false;
  try {
    const session = JSON.parse(rawPayload);
    return (
      session.role === 'staff' &&
      session.localId === localId &&
      Number(session.exp) > Date.now()
    );
  } catch {
    return false;
  }
}

export const POST: APIRoute = async ({ request, cookies }) => {
  try {
    const { localId, orderId } = await request.json();

    if (!localId || !orderId) {
      return new Response(JSON.stringify({ error: 'Faltan datos del pedido.' }), { status: 400 });
    }

    if (!isAuthorizedStaff(cookies, localId)) {
      return new Response(JSON.stringify({ error: 'Sesión de mostrador inválida o vencida.' }), {
        status: 401,
      });
    }

    // 1. Buscar el pedido en Supabase
    const { data: pedido, error: fetchErr } = await supabaseAdmin
      .from('pedidos')
      .select('id, estado, metodo_pago, estado_pago, mp_payment_id')
      .eq('id', orderId)
      .eq('local_id', localId)
      .single();

    if (fetchErr || !pedido) {
      return new Response(JSON.stringify({ error: 'Pedido no encontrado.' }), { status: 404 });
    }

    if (pedido.estado === 'cancelado') {
      return new Response(JSON.stringify({ error: 'Este pedido ya estaba cancelado.' }), {
        status: 400,
      });
    }

    let reembolsadoMP = false;

    // 2. Si fue cobrado por Mercado Pago Checkout Pro, emitir reembolso automático
    if (pedido.mp_payment_id && pedido.estado_pago === 'aprobado') {
      const mpToken =
        (await getValidMpToken(localId).catch(() => null)) ||
        import.meta.env.MP_ACCESS_TOKEN ||
        process.env.MP_ACCESS_TOKEN;

      if (!mpToken) {
        return new Response(
          JSON.stringify({
            error:
              'No se pudo devolver el pago porque falta conectar Mercado Pago en este local. Cancelalo y devolvelo manualmente desde MP.',
          }),
          { status: 500 }
        );
      }

      const refundRes = await fetch(
        `https://api.mercadopago.com/v1/payments/${pedido.mp_payment_id}/refunds`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${mpToken}`,
            'X-Idempotency-Key': `refund-${pedido.id}`,
          },
          body: JSON.stringify({}),
        }
      );

      if (!refundRes.ok) {
        const errData = await refundRes.json().catch(() => ({}));
        return new Response(
          JSON.stringify({
            error: `Mercado Pago rechazó la devolución automática (${errData.message || refundRes.status}). Revisá si hay saldo disponible en la cuenta o devolvelo desde la app de MP.`,
          }),
          { status: 502 }
        );
      }

      reembolsadoMP = true;
    }

    // 3. Marcar el pedido como cancelado en Supabase
    const updatePayload: Record<string, any> = { estado: 'cancelado' };
    if (reembolsadoMP) {
      updatePayload.estado_pago = 'reembolsado';
    }

    const { error: updErr } = await supabaseAdmin
      .from('pedidos')
      .update(updatePayload)
      .eq('id', orderId)
      .eq('local_id', localId);

    if (updErr) {
      return new Response(JSON.stringify({ error: updErr.message }), { status: 400 });
    }

    return new Response(
      JSON.stringify({
        ok: true,
        reembolsadoMP,
        requiereDevolucionManual: !reembolsadoMP && pedido.metodo_pago === 'transferencia',
      }),
      { status: 200 }
    );
  } catch (err) {
    console.error('Error en /api/admin/cancelar-pedido:', err);
    return new Response(JSON.stringify({ error: 'Error interno al cancelar el pedido.' }), {
      status: 500,
    });
  }
};
