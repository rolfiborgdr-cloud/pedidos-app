import type { APIRoute } from 'astro';
import crypto from 'node:crypto';
import { supabaseAdmin, signSessionToken } from '../../../lib/supabaseAdmin';

export const prerender = false;

const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const failedCadeteAttempts = new Map<string, { count: number; lockUntil: number }>();

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export const POST: APIRoute = async ({ request, cookies, clientAddress }) => {
  try {
    const { localId, nombre, pin } = await request.json();
    const cleanName = String(nombre || '').trim().toLowerCase();
    const providedPin = String(pin || '').trim();

    if (!localId || !cleanName || !providedPin) {
      return new Response(JSON.stringify({ error: 'Completá tu nombre y el PIN asignado.' }), { status: 400 });
    }

    const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || clientAddress || 'unknown';
    const key = `cadete:${localId}:${ip}`;
    const now = Date.now();
    const record = failedCadeteAttempts.get(key);

    if (record && record.lockUntil > now) {
      const minsLeft = Math.ceil((record.lockUntil - now) / 60000);
      return new Response(
        JSON.stringify({ error: `Demasiados intentos fallidos. Esperá ${minsLeft} min para volver a intentar.` }),
        { status: 429 }
      );
    }

    const { data: cadetes } = await supabaseAdmin
      .from('cadetes')
      .select('id, nombre, pin')
      .eq('local_id', localId)
      .eq('activo', true);

    const matched = (cadetes || []).find(
      (c) =>
        String(c.nombre || '').trim().toLowerCase() === cleanName &&
        c.pin &&
        safeEqual(providedPin, String(c.pin).trim())
    );

    if (!matched) {
      const nextCount = (record?.count || 0) + 1;
      const lockUntil = nextCount >= MAX_ATTEMPTS ? now + LOCKOUT_MS : 0;
      failedCadeteAttempts.set(key, { count: nextCount, lockUntil });

      if (lockUntil > 0) {
        return new Response(
          JSON.stringify({ error: 'Acceso bloqueado por 15 minutos tras 5 intentos incorrectos.' }),
          { status: 429 }
        );
      }

      return new Response(
        JSON.stringify({
          error: `Nombre o PIN incorrecto (${MAX_ATTEMPTS - nextCount} intentos restantes). Pedí tu alta y PIN en el mostrador.`,
        }),
        { status: 401 }
      );
    }

    failedCadeteAttempts.delete(key);

    const token = signSessionToken(
      JSON.stringify({
        role: 'cadete',
        localId,
        cadeteId: matched.id,
        cadeteNombre: matched.nombre,
        exp: now + 14 * 60 * 60 * 1000,
      })
    );

    cookies.set(`mozza_cadete_${localId}`, token, {
      httpOnly: true,
      secure: import.meta.env.PROD,
      sameSite: 'strict',
      path: '/',
      maxAge: 14 * 60 * 60,
    });

    return new Response(JSON.stringify({ ok: true, nombre: matched.nombre }), { status: 200 });
  } catch {
    return new Response(JSON.stringify({ error: 'Error al validar ingreso.' }), { status: 500 });
  }
};