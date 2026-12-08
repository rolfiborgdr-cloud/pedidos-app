import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.PUBLIC_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.PUBLIC_SUPABASE_ANON_KEY;

export const supabase = createClient(supabaseUrl, supabaseAnonKey);

// Convierte el DNI en un correo interno oculto para usar la seguridad de Supabase Auth
export function dniToEmail(dni: string): string {
  const cleanDni = dni.replace(/\D/g, '');
  return `${cleanDni}@clientes.pedidosapp.com`;
}
