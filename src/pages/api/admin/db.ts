import type { APIRoute } from 'astro';
import { supabaseAdmin, verifySessionToken } from '../../../lib/supabaseAdmin';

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
]);

export const POST: APIRoute = async ({ request, cookies }) => {
  try {
    const body = await request.json();
    const { localId, table, action, select, filters, payload, orderBy, limit, single } = body;

    if (!localId || !ALLOWED_TABLES.has(table)) {
      return new Response(JSON.stringify({ error: 'Operación no permitida.' }), { status: 403 });
    }

    // Verificar cookie HttpOnly firmada del mostrador
    const cookieVal = cookies.get(`mozza_staff_${localId}`)?.value;
    const rawPayload = verifySessionToken(cookieVal);
    if (!rawPayload) {
      return new Response(JSON.stringify({ error: 'Sesión de mostrador expirada. Recargá e ingresá el PIN.' }), { status: 401 });
    }

    const session = JSON.parse(rawPayload);
    if (session.role !== 'staff' || session.localId !== localId || session.exp <= Date.now()) {
      return new Response(JSON.stringify({ error: 'Sesión inválida o vencida.' }), { status: 401 });
    }

    // Caso especial: actualización de configuración del propio local (nunca permite tocar admin_pin ni activo)
    if (table === 'locales') {
      if (action !== 'update' || !payload || typeof payload !== 'object') {
        return new Response(JSON.stringify({ error: 'Acción inválida en locales.' }), { status: 403 });
      }
      const safeLocalPatch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(payload)) {
        if (ALLOWED_LOCAL_FIELDS.has(k)) safeLocalPatch[k] = v;
      }
      const { error } = await supabaseAdmin.from('locales').update(safeLocalPatch).eq('id', localId);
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

    if (action === 'select') {
      let query = applyFilters(supabaseAdmin.from(table).select(select || '*'));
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
      const rows = Array.isArray(payload)
        ? payload.map((r) => ({ ...r, local_id: localId }))
        : [{ ...payload, local_id: localId }];
      const query = supabaseAdmin.from(table).insert(rows).select(select || '*');
      const { data, error } = single ? await query.single() : await query;
      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ data }), { status: 200 });
    }

    if (action === 'update') {
      const safePatch = { ...payload };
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
    return new Response(JSON.stringify({ error: 'Error en servidor de mostrador.' }), { status: 500 });
  }
};