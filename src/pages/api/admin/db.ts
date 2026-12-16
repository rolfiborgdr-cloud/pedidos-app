import type { APIRoute } from 'astro';
import {
  supabaseAdmin,
  verifySessionToken,
  hashPassword,
} from '../../../lib/supabaseAdmin';

export const prerender = false;

const ALLOWED_TABLES = new Set([
  'pedidos',
  'cadetes',
  'zonas_envio',
  'cierres_caja',
  'tickets_regalo',
  'promociones',
  'categorias',
  'productos',
  'locales',
]);

const ALLOWED_LOCAL_FIELDS = new Set([
  'lat',
  'lng',
  'recepcion_activa',
  'alias_transferencia',
  'titular_transferencia',
  'hora_apertura',
  'hora_cierre',
  'comision_delivery',
]);

const SAFE_CADETE_SELECT = 'id, local_id, nombre, telefono, dni, activo, en_turno, created_at';

function sanitizeCadetePayload(raw: Record<string, unknown>, isInsert: boolean) {
  const clean: Record<string, unknown> = { ...raw };
  delete clean.password_hash;
  delete clean.local_id;
  delete clean.id;

  if (clean.dni !== undefined) {
    const cleanDni = String(clean.dni || '').replace(/\D/g, '');
    if (cleanDni.length < 7) {
      throw new Error('El DNI del cadete debe tener al menos 7 dígitos.');
    }
    clean.dni = cleanDni;
  } else if (isInsert) {
    throw new Error('El DNI del cadete es obligatorio.');
  }

  if (clean.password !== undefined && String(clean.password).length > 0) {
    const rawPass = String(clean.password);
    if (rawPass.length < 6) {
      throw new Error('La contraseña del cadete debe tener al menos 6 caracteres.');
    }
    clean.password_hash = hashPassword(rawPass);
  } else if (isInsert) {
    throw new Error('La contraseña del cadete es obligatoria (mínimo 6 caracteres).');
  }

  delete clean.password;
  return clean;
}

export const POST: APIRoute = async ({ request, cookies }) => {
  try {
    const body = await request.json();
    const { localId, table, action, select, filters, payload, orderBy, limit, single } = body;

    if (!localId || !ALLOWED_TABLES.has(table)) {
      return new Response(JSON.stringify({ error: 'Operación no permitida.' }), { status: 403 });
    }

    const cookieVal = cookies.get(`mozza_staff_${localId}`)?.value;
    const rawPayload = verifySessionToken(cookieVal);
    if (!rawPayload) {
      return new Response(
        JSON.stringify({ error: 'Sesión de mostrador expirada. Volvé a iniciar sesión.' }),
        { status: 401 }
      );
    }

    const session = JSON.parse(rawPayload);
    if (session.role !== 'staff' || session.localId !== localId || session.exp <= Date.now()) {
      return new Response(JSON.stringify({ error: 'Sesión inválida o vencida.' }), { status: 401 });
    }

    if (table === 'locales') {
      if (action !== 'update' || !payload || typeof payload !== 'object') {
        return new Response(JSON.stringify({ error: 'Acción inválida en locales.' }), {
          status: 403,
        });
      }
      const safeLocalPatch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(payload)) {
        if (ALLOWED_LOCAL_FIELDS.has(k)) safeLocalPatch[k] = v;
      }
      const { error } = await supabaseAdmin
        .from('locales')
        .update(safeLocalPatch)
        .eq('id', localId);
      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ data: null }), { status: 200 });
    }

    const applyFilters = (q: any) => {
      let query = q.eq('local_id', localId);
      if (Array.isArray(filters)) {
        for (const f of filters) {
          if (f.op === 'eq') query = query.eq(f.col, f.val);
          else if (f.op === 'neq') query = query.neq(f.col, f.val);
          else if (f.op === 'in') query = query.in(f.col, f.val);
          else if (f.op === 'is') query = query.is(f.col, f.val);
          else if (f.op === 'gte') query = query.gte(f.col, f.val);
          else if (f.op === 'not_is') query = query.not(f.col, 'is', f.val);
        }
      }
      return query;
    };

    const safeSelect =
      table === 'cadetes' && (!select || select === '*')
        ? SAFE_CADETE_SELECT
        : select || '*';

    if (action === 'select') {
      let query = applyFilters(supabaseAdmin.from(table).select(safeSelect));
      if (Array.isArray(orderBy)) {
        for (const ord of orderBy) {
          query = query.order(ord.col, { ascending: ord.ascending ?? true });
        }
      }
      if (limit) query = query.limit(Number(limit));
      const { data, error } = single ? await query.single() : await query;
      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ data }), { status: 200 });
    }

    if (action === 'insert') {
      const rawRows = Array.isArray(payload) ? payload : [payload];
      let rows: Record<string, unknown>[];

      try {
        rows = rawRows.map((r) => ({
          ...(table === 'cadetes' ? sanitizeCadetePayload(r, true) : r),
          local_id: localId,
        }));
      } catch (err: any) {
        return new Response(JSON.stringify({ error: err.message }), { status: 400 });
      }

      const query = supabaseAdmin.from(table).insert(rows).select(safeSelect);
      const { data, error } = single ? await query.single() : await query;
      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ data }), { status: 200 });
    }

    if (action === 'update') {
      let safePatch: Record<string, unknown>;
      try {
        safePatch =
          table === 'cadetes'
            ? sanitizeCadetePayload(payload || {}, false)
            : { ...(payload || {}) };
      } catch (err: any) {
        return new Response(JSON.stringify({ error: err.message }), { status: 400 });
      }

      delete safePatch.local_id;
      delete safePatch.id;

      const query = applyFilters(supabaseAdmin.from(table).update(safePatch));
      const { data, error } = await query.select(select || 'id');
      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ data }), { status: 200 });
    }

    if (action === 'delete') {
      const query = applyFilters(supabaseAdmin.from(table).delete());
      const { error } = await query;
      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ data: null }), { status: 200 });
    }

    return new Response(JSON.stringify({ error: 'Acción no soportada.' }), { status: 400 });
  } catch {
    return new Response(JSON.stringify({ error: 'Error en servidor de mostrador.' }), {
      status: 500,
    });
  }
};
