import type { APIRoute } from 'astro';
import {
  supabaseAdmin,
  signSessionToken,
  verifySessionToken,
} from '../../../lib/supabaseAdmin';
import { getMpAppCredentials } from '../../../lib/mercadopago';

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

export const GET: APIRoute = async ({ url, cookies, redirect }) => {
  const localId = url.searchParams.get('localId') || '';
  const slug = url.searchParams.get('slug') || '';
  const format = url.searchParams.get('format') || 'redirect';

  if (!localId || !slug) {
    return new Response(JSON.stringify({ error: 'Faltan datos del local.' }), { status: 400 });
  }

  if (!isAuthorizedStaff(cookies, localId)) {
    return new Response(
      JSON.stringify({ error: 'Iniciá sesión con el PIN del mostrador primero.' }),
      { status: 401 }
    );
  }

  const { clientId, redirectUri } = getMpAppCredentials();
  if (!clientId) {
    return new Response(
      JSON.stringify({ error: 'Falta configurar MP_CLIENT_ID en Vercel.' }),
      { status: 500 }
    );
  }

  // Firma criptográfica válida por 24 horas (para poder mandar el link por WhatsApp)
  const state = signSessionToken(
    JSON.stringify({
      purpose: 'mp_oauth',
      localId,
      slug,
      exp: Date.now() + 24 * 60 * 60 * 1000,
    })
  );

  const authUrl =
    `https://auth.mercadopago.com.ar/authorization` +
    `?client_id=${encodeURIComponent(clientId)}` +
    `&response_type=code` +
    `&platform_id=mp` +
    `&state=${encodeURIComponent(state)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}`;

  if (format === 'json') {
    return new Response(JSON.stringify({ ok: true, authUrl }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  return redirect(authUrl);
};

export const POST: APIRoute = async ({ request, cookies }) => {
  try {
    const { localId, action } = await request.json();
    if (!localId || action !== 'disconnect') {
      return new Response(JSON.stringify({ error: 'Acción inválida.' }), { status: 400 });
    }

    if (!isAuthorizedStaff(cookies, localId)) {
      return new Response(JSON.stringify({ error: 'No autorizado.' }), { status: 401 });
    }

    await supabaseAdmin
      .from('locales')
      .update({
        mp_access_token: null,
        mp_refresh_token: null,
        mp_user_id: null,
        mp_token_expires_at: null,
        mp_connected_at: null,
      })
      .eq('id', localId);

    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  } catch {
    return new Response(JSON.stringify({ error: 'Error al desconectar.' }), { status: 500 });
  }
};
