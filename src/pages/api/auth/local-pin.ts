import type { APIRoute } from 'astro';
import crypto from 'node:crypto';
import { supabaseAdmin, signSessionToken } from '../../../lib/supabaseAdmin';

export const prerender = false;

const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const failedAttempts = new Map<string, { count: number; lockUntil: number }>();

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export const POST: APIRoute = async ({ request, cookies, clientAddress }) => {
  try {
    const { localId, pin } = await request.json();
    if (!localId || !pin) {
      return new Response(JSON.stringify({ error: 'Faltan datos de acceso.' }), { status: 400 });
    }

    const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || clientAddress || 'unknown';
    const key = `${localId}:${ip}`;
    const now = Date.now();
    const record = failedAttempts.get(key);

    if (record && record.lockUntil > now) {
      const minsLeft = Math.ceil((record.lockUntil - now) / 60000);
      return new Response(
        JSON.stringify({ error: `Demasiados intentos fallidos. Esperá ${minsLeft} min para volver a intentar.` }),
        { status: 429 }
      );
    }

    const { data: local } = await supabaseAdmin
      .from('locales')
      .select('id, admin_pin, activo')
      .eq('id', localId)
      .single();

    if (!local || !local.activo) {
      return new Response(JSON.stringify({ error: 'Local no disponible.' }), { status: 404 });
    }

    const expectedPin = String(local.admin_pin || '1234');
    const providedPin = String(pin).trim();

    if (!safeEqual(providedPin, expectedPin)) {
      const nextCount = (record?.count || 0) + 1;
      const lockUntil = nextCount >= MAX_ATTEMPTS ? now + LOCKOUT_MS : 0;
      failedAttempts.set(key, { count: nextCount, lockUntil });

      if (lockUntil > 0) {
        return new Response(
          JSON.stringify({ error: 'PIN bloqueado por 15 minutos tras 5 intentos incorrectos.' }),
          { status: 429 }
        );
      }

      return new Response(
        JSON.stringify({ error: `PIN incorrecto (${MAX_ATTEMPTS - nextCount} intentos restantes).` }),
        { status: 401 }
      );
    }

    failedAttempts.delete(key);

    const payload = JSON.stringify({
      role: 'staff',
      localId: local.id,
      exp: now + 14 * 60 * 60 * 1000,
    });
    const token = signSessionToken(payload);

    cookies.set(`mozza_staff_${local.id}`, token, {
      httpOnly: true,
      secure: import.meta.env.PROD,
      sameSite: 'strict',
      path: '/',
      maxAge: 14 * 60 * 60,
    });

    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  } catch {
    return new Response(JSON.stringify({ error: 'Error al validar PIN.' }), { status: 500 });
  }
};