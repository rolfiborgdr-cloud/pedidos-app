import type { APIRoute } from 'astro';
import { supabaseAdmin, verifySessionToken } from '../../../lib/supabaseAdmin';
import { getMpAppCredentials } from '../../../lib/mercadopago';

export const prerender = false;

function htmlPage(title: string, icon: string, heading: string, message: string, backHref?: string) {
  return new Response(
    `<!doctype html>
    <html lang="es">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>${title}</title>
      </head>
      <body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0d0d0d;color:#e5e5e5;font-family:system-ui,-apple-system,sans-serif;padding:24px;">
        <div style="max-width:420px;width:100%;background:#161616;border:1px solid rgba(250,204,21,0.35);border-radius:24px;padding:32px;text-align:center;">
          <div style="font-size:48px;margin-bottom:12px;">${icon}</div>
          <h1 style="margin:0 0 10px;font-size:22px;color:#facc15;">${heading}</h1>
          <p style="margin:0 0 24px;font-size:14px;line-height:1.5;color:#d4d4d4;">${message}</p>
          ${
            backHref
              ? `<a href="${backHref}" style="display:inline-block;background:#facc15;color:#000;font-weight:800;font-size:13px;text-transform:uppercase;text-decoration:none;padding:12px 22px;border-radius:12px;">Volver al panel</a>`
              : ''
          }
        </div>
      </body>
    </html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
}

export const GET: APIRoute = async ({ url }) => {
  const mpError = url.searchParams.get('error');
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');

  if (mpError || !code || !state) {
    return htmlPage(
      'Autorización cancelada',
      '⚠️',
      'No se completó la conexión',
      'Se canceló la autorización en Mercado Pago o faltaron datos. Podés pedir un nuevo enlace e intentar otra vez.'
    );
  }

  const rawState = verifySessionToken(state);
  if (!rawState) {
    return htmlPage(
      'Enlace inválido',
      '❌',
      'Enlace de seguridad inválido',
      'El enlace de conexión fue alterado o es inválido. Generá un enlace nuevo desde el panel.'
    );
  }

  let parsed: { purpose: string; localId: string; slug: string; exp: number };
  try {
    parsed = JSON.parse(rawState);
  } catch {
    return htmlPage('Error', '❌', 'Datos inválidos', 'Generá un nuevo enlace desde el panel.');
  }

  if (parsed.purpose !== 'mp_oauth' || Number(parsed.exp) <= Date.now()) {
    return htmlPage(
      'Enlace vencido',
      '⏱️',
      'El enlace venció',
      'Por seguridad los enlaces duran 24 horas. Generá uno nuevo desde el panel del local.'
    );
  }

  const { clientId, clientSecret, redirectUri } = getMpAppCredentials();
  if (!clientId || !clientSecret) {
    return htmlPage(
      'Falta configuración',
      '⚙️',
      'Faltan credenciales en Vercel',
      'Verificá que MP_CLIENT_ID y MP_CLIENT_SECRET estén cargados en Vercel.'
    );
  }

  const tokenRes = await fetch('https://api.mercadopago.com/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    }),
  });

  const tokenData = await tokenRes.json();

  if (!tokenRes.ok || !tokenData.access_token) {
    console.error('Error OAuth MP:', tokenData);
    return htmlPage(
      'Error de conexión',
      '❌',
      'Mercado Pago rechazó la conexión',
      'Revisá que la Redirect URI en tu aplicación sea exactamente https://pedidos-app-flame.vercel.app/api/mp/callback y probá de nuevo.',
      `/admin/${parsed.slug}/mercadopago`
    );
  }

  const expiresAt = new Date(
    Date.now() + Number(tokenData.expires_in || 15552000) * 1000
  ).toISOString();

  const { error: dbErr } = await supabaseAdmin
    .from('locales')
    .update({
      mp_access_token: tokenData.access_token,
      mp_refresh_token: tokenData.refresh_token || null,
      mp_user_id: tokenData.user_id ? String(tokenData.user_id) : null,
      mp_token_expires_at: expiresAt,
      mp_connected_at: new Date().toISOString(),
    })
    .eq('id', parsed.localId);

  if (dbErr) {
    return htmlPage(
      'Error al guardar',
      '❌',
      'No se pudo guardar en Supabase',
      'Verificá haber ejecutado el SQL del Paso 2 en Supabase.',
      `/admin/${parsed.slug}/mercadopago`
    );
  }

  return htmlPage(
    'Mercado Pago conectado',
    '✅',
    '¡Mercado Pago conectado!',
    'La cuenta quedó vinculada con éxito para cobrar tarjetas de débito y crédito en Delivery. Ya podés cerrar esta ventana.',
    `/admin/${parsed.slug}/mercadopago`
  );
};
