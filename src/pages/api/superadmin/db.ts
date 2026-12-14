import type { APIRoute } from 'astro';
import {
  supabaseAdmin,
  verifySessionToken,
  hashPassword,
} from '../../../lib/supabaseAdmin';

export const prerender = false;

export const POST: APIRoute = async ({ request, cookies }) => {
  try {
    const cookieVal = cookies.get('mozza_superadmin')?.value;
    const rawPayload = verifySessionToken(cookieVal);
    if (!rawPayload) {
      return new Response(JSON.stringify({ error: 'Sesión SuperAdmin expirada.' }), {
        status: 401,
      });
    }

    const session = JSON.parse(rawPayload);
    if (session.role !== 'superadmin' || session.exp <= Date.now()) {
      return new Response(JSON.stringify({ error: 'Sesión SuperAdmin vencida.' }), {
        status: 401,
      });
    }

    const body = await request.json();
    const { action, payload, targetLocalId } = body;

    if (action === 'search_cliente') {
      const cleanDni = String(body.dni || '').replace(/\D/g, '');
      if (cleanDni.length < 7) {
        return new Response(JSON.stringify({ error: 'Ingresá un DNI válido (7 u 8 dígitos).' }), {
          status: 400,
        });
      }

      const { data: cliente, error } = await supabaseAdmin
        .from('clientes')
        .select('id, dni, nombre, apellido, telefono, created_at')
        .eq('dni', cleanDni)
        .maybeSingle();

      if (error) {
        return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      }
      if (!cliente) {
        return new Response(
          JSON.stringify({ error: 'No existe ningún cliente registrado con ese DNI.' }),
          { status: 404 }
        );
      }

      return new Response(JSON.stringify({ data: cliente }), { status: 200 });
    }

    if (action === 'update_cliente') {
      const { clienteId, nombre, apellido, telefono, newPassword } = body;
      if (!clienteId) {
        return new Response(JSON.stringify({ error: 'Cliente inválido.' }), { status: 400 });
      }

      const updates: Record<string, string> = {};
      if (nombre && String(nombre).trim()) updates.nombre = String(nombre).trim().slice(0, 60);
      if (apellido && String(apellido).trim())
        updates.apellido = String(apellido).trim().slice(0, 60);
      if (telefono && String(telefono).trim())
        updates.telefono = String(telefono).trim().slice(0, 40);

      if (Object.keys(updates).length > 0) {
        const { error: profErr } = await supabaseAdmin
          .from('clientes')
          .update(updates)
          .eq('id', clienteId);

        if (profErr) {
          return new Response(
            JSON.stringify({ error: 'Error al actualizar datos: ' + profErr.message }),
            { status: 400 }
          );
        }
      }

      if (newPassword && String(newPassword).trim().length > 0) {
        const cleanPass = String(newPassword).trim();
        if (cleanPass.length < 6) {
          return new Response(
            JSON.stringify({ error: 'La nueva contraseña debe tener al menos 6 caracteres.' }),
            { status: 400 }
          );
        }

        const { error: authErr } = await supabaseAdmin.auth.admin.updateUserById(clienteId, {
          password: cleanPass,
        });

        if (authErr) {
          return new Response(
            JSON.stringify({ error: 'Error al cambiar clave en Auth: ' + authErr.message }),
            { status: 400 }
          );
        }
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (action === 'list_locales') {
      const { data, error } = await supabaseAdmin
        .from('locales')
        .select('id, slug, nombre, whatsapp, admin_dni, activo, hora_apertura, hora_cierre, created_at')
        .order('created_at', { ascending: true });

      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ data }), { status: 200 });
    }

    if (action === 'create_local') {
      const { nombre, slug, whatsapp, admin_dni, admin_password, hora_apertura, hora_cierre } =
        payload || {};
      const cleanSlug = String(slug || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-');
      const cleanDni = String(admin_dni || '').replace(/\D/g, '');
      const rawPass = String(admin_password || '');

      if (!nombre || !cleanSlug) {
        return new Response(JSON.stringify({ error: 'Nombre y slug son obligatorios.' }), {
          status: 400,
        });
      }
      if (cleanDni.length < 7) {
        return new Response(
          JSON.stringify({ error: 'El DNI del administrador es obligatorio (sin puntos).' }),
          { status: 400 }
        );
      }
      if (rawPass.length < 6) {
        return new Response(
          JSON.stringify({ error: 'La contraseña del administrador debe tener al menos 6 caracteres.' }),
          { status: 400 }
        );
      }

      const { data, error } = await supabaseAdmin
        .from('locales')
        .insert({
          nombre: String(nombre).trim(),
          slug: cleanSlug,
          whatsapp: whatsapp ? String(whatsapp).trim() : null,
          admin_dni: cleanDni,
          admin_password_hash: hashPassword(rawPass),
          hora_apertura: String(hora_apertura || '20:00'),
          hora_cierre: String(hora_cierre || '23:59'),
          activo: true,
        })
        .select('id, slug, nombre, admin_dni')
        .single();

      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ data }), { status: 200 });
    }

    if (action === 'update_local' && targetLocalId) {
      const patch: Record<string, unknown> = {};
      if (typeof payload?.activo === 'boolean') patch.activo = payload.activo;

      if (payload?.admin_dni !== undefined && String(payload.admin_dni).trim().length > 0) {
        const cleanDni = String(payload.admin_dni).replace(/\D/g, '');
        if (cleanDni.length < 7) {
          return new Response(JSON.stringify({ error: 'Ingresá un DNI válido (sin puntos).' }), {
            status: 400,
          });
        }
        patch.admin_dni = cleanDni;
      }

      if (payload?.admin_password !== undefined && String(payload.admin_password).length > 0) {
        const rawPass = String(payload.admin_password);
        if (rawPass.length < 6) {
          return new Response(
            JSON.stringify({ error: 'La contraseña debe tener al menos 6 caracteres.' }),
            { status: 400 }
          );
        }
        patch.admin_password_hash = hashPassword(rawPass);
      }

      const { error } = await supabaseAdmin
        .from('locales')
        .update(patch)
        .eq('id', targetLocalId);
      if (error) return new Response(JSON.stringify({ error: error.message }), { status: 400 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (action === 'seed_menu' && targetLocalId) {
      const { count } = await supabaseAdmin
        .from('categorias')
        .select('id', { count: 'exact', head: true })
        .eq('local_id', targetLocalId);

      if ((count || 0) > 0) {
        return new Response(
          JSON.stringify({ error: 'Este local ya tiene categorías cargadas.' }),
          { status: 400 }
        );
      }

      const { data: catBur } = await supabaseAdmin
        .from('categorias')
        .insert({ local_id: targetLocalId, nombre: 'Hamburguesas', orden: 1, activa: true })
        .select('id')
        .single();

      const { data: catBeb } = await supabaseAdmin
        .from('categorias')
        .insert({ local_id: targetLocalId, nombre: 'Bebidas', orden: 2, activa: true })
        .select('id')
        .single();

      if (catBur && catBeb) {
        await supabaseAdmin.from('productos').insert([
          {
            local_id: targetLocalId,
            categoria_id: catBur.id,
            nombre: 'Burger Clásica',
            descripcion: 'Medallón doble, cheddar, lechuga, tomate y papas fritas.',
            precio_efectivo: 9500,
            precio_lista: 11500,
            disponible: true,
            orden: 1,
          },
          {
            local_id: targetLocalId,
            categoria_id: catBeb.id,
            nombre: 'Gaseosa 500 ml',
            descripcion: 'Bien fría.',
            precio_efectivo: 3000,
            precio_lista: 3600,
            disponible: true,
            orden: 1,
          },
        ]);
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    return new Response(JSON.stringify({ error: 'Acción no soportada.' }), { status: 400 });
  } catch {
    return new Response(JSON.stringify({ error: 'Error interno en SuperAdmin.' }), {
      status: 500,
    });
  }
};
