import { supabaseAdmin } from './supabaseAdmin';

export function getMpAppCredentials() {
  const clientId = (import.meta.env.MP_CLIENT_ID || process.env.MP_CLIENT_ID || '').trim();
  const clientSecret = (
    import.meta.env.MP_CLIENT_SECRET ||
    process.env.MP_CLIENT_SECRET ||
    ''
  ).trim();
  const siteUrl = (
    import.meta.env.PUBLIC_SITE_URL ||
    process.env.PUBLIC_SITE_URL ||
    'https://pedidos-app-flame.vercel.app'
  ).replace(/\/+$/, '');

  return {
    clientId,
    clientSecret,
    siteUrl,
    redirectUri: `${siteUrl}/api/mp/callback`,
  };
}

// Devuelve un Access Token vigente para el local (y lo renueva automáticamente si está por vencer)
export async function getValidMpToken(localId: string): Promise<string | null> {
  const { data: local } = await supabaseAdmin
    .from('locales')
    .select('id, mp_access_token, mp_refresh_token, mp_token_expires_at')
    .eq('id', localId)
    .single();

  if (!local?.mp_access_token) {
    // Respaldo opcional por si algún entorno usa token fijo
    return import.meta.env.MP_ACCESS_TOKEN || process.env.MP_ACCESS_TOKEN || null;
  }

  const now = Date.now();
  const expiresAtMs = local.mp_token_expires_at
    ? new Date(local.mp_token_expires_at).getTime()
    : 0;
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

  // Si todavía le quedan más de 7 días de validez, devolverlo directo
  if (!expiresAtMs || expiresAtMs - now > sevenDaysMs) {
    return local.mp_access_token;
  }

  // Si falta poco para vencer y hay refresh_token, renovarlo automáticamente
  const { clientId, clientSecret } = getMpAppCredentials();
  if (!local.mp_refresh_token || !clientId || !clientSecret) {
    return expiresAtMs > now ? local.mp_access_token : null;
  }

  try {
    const res = await fetch('https://api.mercadopago.com/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'refresh_token',
        refresh_token: local.mp_refresh_token,
      }),
    });

    if (!res.ok) {
      return expiresAtMs > now ? local.mp_access_token : null;
    }

    const data = await res.json();
    if (!data.access_token) {
      return expiresAtMs > now ? local.mp_access_token : null;
    }

    const nextExpiresAt = new Date(
      now + Number(data.expires_in || 15552000) * 1000
    ).toISOString();

    await supabaseAdmin
      .from('locales')
      .update({
        mp_access_token: data.access_token,
        mp_refresh_token: data.refresh_token || local.mp_refresh_token,
        mp_token_expires_at: nextExpiresAt,
      })
      .eq('id', localId);

    return data.access_token;
  } catch {
    return expiresAtMs > now ? local.mp_access_token : null;
  }
}
