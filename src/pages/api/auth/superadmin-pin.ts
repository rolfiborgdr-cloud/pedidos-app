import type { APIRoute } from 'astro';
import crypto from 'node:crypto';
import { signSessionToken } from '../../../lib/supabaseAdmin';

export const prerender = false;

const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const failedSuperAttempts = new Map<string, { count: number; lockUntil: number }>();

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export const POST: APIRoute = async ({ request, cookies, clientAddress }) => {
  try {
    const { pin } = await request.json();
    const expectedPin = String(
      import.meta.env.SUPERADMIN_PIN || process.env.SUPERADMIN_PIN || '9999'
    ).trim();

    const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || clientAddress || 'unknown';
    const now = Date.now();
    const record = failedSuperAttempts.get(ip);

    if (record && record.lockUntil > now) {
      const minsLeft = Math.ceil((record.lockUntil - now) / 60000);
      return new Response(
        JSON.stringify({ error: `Acceso bloqueado. Volvé a intentar en ${minsLeft} min.` }),
        { status: 429 }
      );
    }

    if (!pin || !safeEqual(String(pin).trim(), expectedPin)) {
      const nextCount = (record?.count || 0) + 1;
      const lockUntil = nextCount >= MAX_ATTEMPTS ? now + LOCKOUT_MS : 0;
      failedSuperAttempts.set(ip, { count: nextCount, lockUntil });

      if (lockUntil > 0) {
        return new Response(
          JSON.stringify({ error: 'Acceso SuperAdmin bloqueado 15 minutos por seguridad.' }),
          { status: 429 }
        );
      }
      return new Response(
        JSON.stringify({ error: `PIN maestro incorrecto (${MAX_ATTEMPTS - nextCount} intentos restantes).` }),
        { status: 401 }
      );
    }

    failedSuperAttempts.delete(ip);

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

    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  } catch {
    return new Response(JSON.stringify({ error: 'Error interno.' }), { status: 500 });
  }
};