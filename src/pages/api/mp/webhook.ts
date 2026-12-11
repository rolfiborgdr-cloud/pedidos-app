import type { APIRoute } from 'astro';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';
import { getValidMpToken } from '../../../lib/mercadopago';

export const prerender = false;

export const POST: APIRoute = async ({ request, url }) => {
  try {
    const body = await request.json().catch(() => ({}));
    const topic =
      body.type || body.topic || url.searchParams.get('topic') || url.searchParams.get('type');
    const paymentId =
      body.data?.id || url.searchParams.get('data.id') || url.searchParams.get('id');

    if (topic !== 'payment' || !paymentId) {
      return new Response('OK', { status: 200 });
    }

    // Identificar el local (por query ?localId= o por mp_user_id del dueño)
    let localId = url.searchParams.get('localId') || '';
    if (!localId && body.user_id) {
      const { data: localMatch } = await supabaseAdmin
        .from('locales')
        .select('id')
        .eq('mp_user_id', String(body.user_id))
        .maybeSingle();
      if (localMatch) localId = localMatch.id;
    }

    const mpToken = localId
      ? await getValidMpToken(localId)
      : import.meta.env.MP_ACCESS_TOKEN || process.env.MP_ACCESS_TOKEN || null;

    if (!mpToken) return new Response('OK', { status: 200 });

    const payRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
      headers: { Authorization: `Bearer ${mpToken}` },
    });

    if (!payRes.ok) return new Response('OK', { status: 200 });

    const payment = await payRes.json();
    const pedidoId = payment.external_reference;
    if (!pedidoId) return new Response('OK', { status: 200 });

    if (payment.status === 'approved') {
      await supabaseAdmin
        .from('pedidos')
        .update({
          estado: 'pendiente',
          estado_pago: 'aprobado',
          mp_payment_id: String(payment.id),
        })
        .eq('id', pedidoId)
        .eq('estado', 'esperando_pago');
    } else if (['rejected', 'cancelled'].includes(payment.status)) {
      await supabaseAdmin
        .from('pedidos')
        .update({
          estado_pago: 'rechazado',
          mp_payment_id: String(payment.id),
        })
        .eq('id', pedidoId)
        .eq('estado', 'esperando_pago');
    }

    return new Response('OK', { status: 200 });
  } catch {
    return new Response('OK', { status: 200 });
  }
};
