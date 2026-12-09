import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const supabaseUrl = import.meta.env.PUBLIC_SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL!;
const serviceRoleKey =
  import.meta.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY!;

if (!supabaseUrl || !serviceRoleKey) {
  console.warn('Falta configurar SUPABASE_SERVICE_ROLE_KEY en las variables de entorno.');
}

export const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey || 'missing-key', {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
});

// Firma y verifica sesiones de administrador mediante HMAC-SHA256 usando la clave privada del servidor
export function signSessionToken(payload: string): string {
  const secret = serviceRoleKey || 'fallback-secret';
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${Buffer.from(payload).toString('base64url')}.${sig}`;
}

export function verifySessionToken(token: string | undefined): string | null {
  if (!token || !token.includes('.')) return null;
  const [b64, sig] = token.split('.');
  const payload = Buffer.from(b64, 'base64url').toString('utf8');
  const secret = serviceRoleKey || 'fallback-secret';
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('hex');

  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return payload;
}