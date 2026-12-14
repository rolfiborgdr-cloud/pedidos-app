import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.PUBLIC_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.PUBLIC_SUPABASE_ANON_KEY;

export const supabase = createClient(supabaseUrl, supabaseAnonKey);

export function dniToEmail(dni: string): string {
  const cleanDni = dni.replace(/\D/g, '');
  return `${cleanDni}@clientes.pedidosapp.com`;
}

export function escapeHtml(unsafe: unknown): string {
  if (unsafe === null || unsafe === undefined) return '';
  return String(unsafe)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Genera hash seguro con scrypt para nuevas contraseñas de admins y cadetes
export function hashPassword(plain: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

// Verifica contraseñas tanto scrypt (creadas desde la web) como bcrypt (creadas por SQL)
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