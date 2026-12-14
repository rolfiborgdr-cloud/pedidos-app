import type { APIRoute } from 'astro';

export const prerender = false;

export const POST: APIRoute = async ({ request, cookies }) => {
  const rawCookieHeader = request.headers.get('cookie') || '';
  const names = rawCookieHeader
    .split(';')
    .map((part) => part.trim().split('=')[0])
    .filter((name) => name.startsWith('mozza_'));

  for (const name of names) {
    cookies.delete(name, { path: '/' });
  }

  return new Response(JSON.stringify({ ok: true }), { status: 200 });
};
