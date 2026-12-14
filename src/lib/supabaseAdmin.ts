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

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function hashPassword(plain: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export async function verifyPassword(
  plain: string,
  stored: string | null | undefined
): Promise<boolean> {
  if (!plain || !stored) return false;

  if (stored.startsWith('scrypt$')) {
    const [, salt, hash] = stored.split('$');
    if (!salt || !hash) return false;
    const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
    return safeEqual(derived, hash);
  }

  if (stored.startsWith('$2')) {
    const { data, error } = await supabaseAdmin.rpc('verify_bcrypt', {
      plain,
      hashed: stored,
    });
    return !error && data === true;
  }

  return false;
}
