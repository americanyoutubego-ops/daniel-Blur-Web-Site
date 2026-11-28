// Telegram broadcast to everyone who has messaged the support bot.
// POST {action:'count'}                                       -> {count}
// POST {action:'send', token, text, photo?, offset?}          -> {sent, failed, next, total}  (admin only)
// Sends in batches so each call stays well under the function time limit; the admin loops on `next`.
const postgres = require('./pg');
const DB = process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL;
const TOKEN = process.env.SUPPORT_BOT_TOKEN;
const SITE = process.env.URL || 'https://blurproject-ua.netlify.app';
const BATCH = 150;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  if (!DB) return { statusCode: 500, body: JSON.stringify({ error: 'База даних не підключена' }) };
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, body: JSON.stringify({ error: 'Bad JSON' }) }; }

  const sql = postgres(DB, { max: 1 });
  try {
    await sql`CREATE TABLE IF NOT EXISTS support_users (
      chat_id BIGINT PRIMARY KEY, username TEXT DEFAULT '', first_name TEXT DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT now(), last_seen TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`ALTER TABLE support_users ADD COLUMN IF NOT EXISTS blocked BOOLEAN DEFAULT false`;

    if (body.action === 'count') {
      const r = await sql`SELECT COUNT(*)::int AS n FROM support_users WHERE NOT blocked`;
      return { statusCode: 200, body: JSON.stringify({ count: r[0].n }) };
    }

    if (body.action !== 'send') return { statusCode: 400, body: JSON.stringify({ error: 'Unknown action' }) };
    if (!TOKEN) return { statusCode: 500, body: JSON.stringify({ error: 'SUPPORT_BOT_TOKEN не задано' }) };

    await sql`CREATE TABLE IF NOT EXISTS admin_sessions (token TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT now())`;
    const ok = body.token ? await sql`SELECT 1 FROM admin_sessions WHERE token = ${body.token} AND created_at > now() - interval '30 days'` : [];
    if (!ok.length) return { statusCode: 401, body: JSON.stringify({ error: 'Сесія завершилась — увійдіть знову' }) };

    const text = String(body.text || '').trim();
    if (!text) return { statusCode: 400, body: JSON.stringify({ error: 'Порожнє повідомлення' }) };
    let photo = String(body.photo || '');
    if (photo.startsWith('/')) photo = SITE + photo;

    const offset = Math.max(0, Number(body.offset) || 0);
    const total = (await sql`SELECT COUNT(*)::int AS n FROM support_users WHERE NOT blocked`)[0].n;
    const rows = await sql`SELECT chat_id FROM support_users WHERE NOT blocked ORDER BY chat_id LIMIT ${BATCH} OFFSET ${offset}`;

    let sent = 0, failed = 0;
    for (const r of rows) {
      const method = photo ? 'sendPhoto' : 'sendMessage';
      const payload = photo
        ? { chat_id: r.chat_id, photo, caption: text.slice(0, 1024) }
        : { chat_id: r.chat_id, text, disable_web_page_preview: false };
      const res = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      }).then(x => x.json()).catch(() => ({ ok: false }));
      if (res.ok) sent++;
      else {
        failed++;
        if (res.error_code === 403) await sql`UPDATE support_users SET blocked = true WHERE chat_id = ${r.chat_id}`;
      }
      await sleep(40); // stay under Telegram's ~30 msg/s limit
    }
    const next = rows.length === BATCH ? offset + BATCH : null;
    return { statusCode: 200, body: JSON.stringify({ sent, failed, next, total }) };
  } catch (e) {
    return { statusCode: 500, body: JSON.stringify({ error: String((e && e.message) || e) }) };
  } finally {
    await sql.end({ timeout: 2 }).catch(() => {});
  }
};
