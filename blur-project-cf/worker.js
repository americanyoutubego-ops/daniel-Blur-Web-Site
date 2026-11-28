// Single Worker entry point: routes /api/<name> to a handler in /server,
// everything else is served from the static assets binding.
// Handlers keep the Netlify-style signature (event -> {statusCode, headers, body}).
import pg from './server/pg.js';

const MODS = {
  'admin-auth': () => import('./server/admin-auth.js'),
  'auth': () => import('./server/auth.js'),
  'create-invoice': () => import('./server/create-invoice.js'),
  'invoice-status': () => import('./server/invoice-status.js'),
  'notify-order': () => import('./server/notify-order.js'),
  'store': () => import('./server/store.js'),
  'subscribers': () => import('./server/subscribers.js'),
  'support-bot': () => import('./server/support-bot.js'),
  'telegram-webhook': () => import('./server/telegram-webhook.js'),
  'tg-broadcast': () => import('./server/tg-broadcast.js'),
  'image': () => import('./server/image.js'),
};

async function handleApi(request, env, url, name) {
  const load = MODS[name];
  if (!load) return new Response('Not found', { status: 404 });

  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') process.env[k] = v;
  process.env.NETLIFY_DATABASE_URL = 'd1';
  process.env.NETLIFY_DB_URL = 'd1';
  process.env.URL = url.origin;

  try {
    const mod = await load();
    const handler = mod.handler || (mod.default && mod.default.handler);
    const headers = {};
    request.headers.forEach((v, k) => { headers[k] = v; });
    const event = {
      httpMethod: request.method,
      headers,
      queryStringParameters: Object.fromEntries(url.searchParams),
      body: (request.method === 'GET' || request.method === 'HEAD') ? null : await request.text(),
      rawUrl: request.url,
      path: url.pathname,
    };
    const res = (await pg.run(env, () => handler(event, {}))) || {};
    let body = res.rawBody != null ? res.rawBody : (res.body == null ? '' : res.body);
    if (res.isBase64Encoded && typeof body === 'string') {
      const bin = atob(body);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      body = bytes;
    }
    const h = new Headers(res.headers || {});
    if (!h.has('Content-Type') && typeof body === 'string' && /^[\[{]/.test(body.trim())) h.set('Content-Type', 'application/json');
    return new Response(body, { status: res.statusCode || 200, headers: h });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e && e.message) || e) }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const name = url.pathname.replace(/^\/api\/?/, '').split('/')[0];
      return handleApi(request, env, url, name);
    }
    return env.ASSETS.fetch(request);
  },
};
