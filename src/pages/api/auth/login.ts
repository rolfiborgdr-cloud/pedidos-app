import type { APIRoute } from 'astro';
import { createClient } from '@supabase/supabase-js';
import {
  supabaseAdmin,
  signSessionToken,
  safeEqual,
  verifyPassword,
} from '../../../lib/supabaseAdmin';
import { dniToEmail } from '../../../lib/supabase';

export const prerender = false;

const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const failedAttempts = new Map<string, { count: number; lockUntil: number }>();

const supabaseUrl =
  import.meta.env.PUBLIC_SUPABASE_URL || process.env.PUBLIC_SUPABASE_URL!;
const supabaseAnonKey =
  import.meta.env.PUBLIC_SUPABASE_ANON_KEY || process.env.PUBLIC_SUPABASE_ANON_KEY!;

function registerFailure(ip: string, now: number) {
  const prev = failedAttempts.get(ip);
  const nextCount = (prev?.count || 0) + 1;
  const lockUntil = nextCount >= MAX_ATTEMPTS ? now + LOCKOUT_MS : 0;
  failedAttempts.set(ip, { count: nextCount, lockUntil });

  if (lockUntil > 0) {
    return new Response(
      JSON.stringify({
        error: 'Demasiados intentos fallidos. Esperá 15 minutos para volver a intentar.',
      }),
      { status: 429 }
    );
  }

  return new Response(
    JSON.stringify({
      error: `DNI o contraseña incorrectos (${MAX_ATTEMPTS - nextCount} intentos restantes).`,
    }),
    { status: 401 }
  );
}

export const POST: APIRoute = async ({ request, cookies, clientAddress }) => {
  try {
    const { dni, password, next } = await request.json();
    const cleanDni = String(dni || '').replace(/\D/g, '');
    const rawPassword = String(password || '');

    if (cleanDni.length < 7 || !rawPassword) {
      return new Response(
        JSON.stringify({ error: 'Ingresá un DNI válido (sin puntos) y tu contraseña.' }),
        { status: 400 }
      );
    }

    const ip =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      clientAddress ||
      'unknown';
    const now = Date.now();
    const record = failedAttempts.get(ip);

    if (record && record.lockUntil > now) {
      const minsLeft = Math.ceil((record.lockUntil - now) / 60000);
      return new Response(
        JSON.stringify({ error: `Acceso bloqueado. Volvé a intentar en ${minsLeft} min.` }),
        { status: 429 }
      );
    }

    // 1. SUPERADMIN (solo entra si coinciden DNI y clave; si no, continúa evaluando otros roles)
    const superDni = String(
      import.meta.env.SUPERADMIN_DNI || process.env.SUPERADMIN_DNI || ''
    ).replace(/\D/g, '');
    const superPass = String(
      import.meta.env.SUPERADMIN_PASSWORD || process.env.SUPERADMIN_PASSWORD || ''
    );

    if (superDni && cleanDni === superDni && superPass && safeEqual(rawPassword, superPass)) {
      failedAttempts.delete(ip);
      const token = signSessionToken(
        JSON.stringify({
          role: 'superadmin',
          exp: now + 8 * 60 * 60 * 1000,
        })
      );

      cookies.set('mozza_superadmin', token, {
        httpOnly: true,
        secure: import.meta.env.PROD,
        sameSite: 'strict',
        path: '/',
        maxAge: 8 * 60 * 60,
      });

      return new Response(
        JSON.stringify({ ok: true, role: 'superadmin', redirect: '/superadmin' }),
        { status: 200 }
      );
    }

    // 2. ADMIN DE LOCAL (Mostrador)
    const { data: localAdmin } = await supabaseAdmin
      .from('locales')
      .select('id, slug, nombre, activo, admin_password_hash')
      .eq('admin_dni', cleanDni)
      .maybeSingle();

    if (localAdmin) {
      const validAdmin = await verifyPassword(rawPassword, localAdmin.admin_password_hash);
      if (validAdmin) {
        if (!localAdmin.activo) {
          return new Response(
            JSON.stringify({ error: 'Este local se encuentra suspendido.' }),
            { status: 403 }
          );
        }

        failedAttempts.delete(ip);
        const token = signSessionToken(
          JSON.stringify({
            role: 'staff',
            localId: localAdmin.id,
            exp: now + 14 * 60 * 60 * 1000,
          })
        );

        cookies.set(`mozza_staff_${localAdmin.id}`, token, {
          httpOnly: true,
          secure: import.meta.env.PROD,
          sameSite: 'strict',
          path: '/',
          maxAge: 14 * 60 * 60,
        });

        return new Response(
          JSON.stringify({
            ok: true,
            role: 'admin',
            redirect: `/admin/${localAdmin.slug}`,
          }),
          { status: 200 }
        );
      }
      // Si la contraseña no coincide con la de Admin, continúa hacia Cadete / Cliente
    }

    // 3. CADETE ACTIVO
    const { data: cadete } = await supabaseAdmin
      .from('cadetes')
      .select('id, nombre, local_id, password_hash, locales ( slug, activo )')
      .eq('dni', cleanDni)
      .eq('activo', true)
      .maybeSingle();

    if (cadete) {
      const validCadete = await verifyPassword(rawPassword, cadete.password_hash);
      if (validCadete) {
        const localInfo = Array.isArray(cadete.locales)
          ? cadete.locales[0]
          : (cadete.locales as { slug: string; activo: boolean } | null);

        if (!localInfo?.activo) {
          return new Response(
            JSON.stringify({ error: 'El local asignado no está activo.' }),
            { status: 403 }
          );
        }

        failedAttempts.delete(ip);
        const token = signSessionToken(
          JSON.stringify({
            role: 'cadete',
            localId: cadete.local_id,
            cadeteId: cadete.id,
            cadeteNombre: cadete.nombre,
            exp: now + 14 * 60 * 60 * 1000,
          })
        );

        cookies.set(`mozza_cadete_${cadete.local_id}`, token, {
          httpOnly: true,
          secure: import.meta.env.PROD,
          sameSite: 'strict',
          path: '/',
          maxAge: 14 * 60 * 60,
        });

        return new Response(
          JSON.stringify({
            ok: true,
            role: 'cadete',
            redirect: `/cadete/${localInfo.slug}`,
          }),
          { status: 200 }
        );
      }
      // Si la contraseña no coincide con la de Cadete, continúa hacia Cliente
    }

    // 4. CLIENTE (Supabase Auth)
    const authClient = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: authData, error: authError } = await authClient.auth.signInWithPassword({
      email: dniToEmail(cleanDni),
      password: rawPassword,
    });

    if (authError || !authData.session) {
      return registerFailure(ip, now);
    }

    failedAttempts.delete(ip);

    const safeNext =
      typeof next === 'string' &&
      next.startsWith('/') &&
      !next.startsWith('//') &&
      !next.startsWith('/admin') &&
      !next.startsWith('/superadmin') &&
      !next.startsWith('/cadete') &&
      next !== '/'
        ? next
        : '/mozza';

    return new Response(
      JSON.stringify({
        ok: true,
        role: 'cliente',
        redirect: safeNext,
        session: {
          access_token: authData.session.access_token,
          refresh_token: authData.session.refresh_token,
        },
      }),
      { status: 200 }
    );
  } catch {
    return new Response(JSON.stringify({ error: 'Error interno al iniciar sesión.' }), {
      status: 500,
    });
  }
};