// Stores newsletter/drop subscribers in Netlify DB, and lets the admin send a broadcast.
// Email subscribers are only collected for now; broadcast will go through a Telegram bot later.
const postgres = require('./pg');
const sql = postgres((process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL) || 'postgres://invalid', { max: 1 });

async function ensureSchema() {
  await sql`CREATE TABLE IF NOT EXISTS subscribers (
    id SERIAL PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now()
  )`;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  if (!(process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL)) return { statusCode: 500, body: JSON.stringify({ error: 'Database not configured' }) };

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, body: JSON.stringify({ error: 'Bad JSON' }) }; }

  try {
    await ensureSchema();

    if (body.action === 'add') {
      const email = (body.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) return { statusCode: 400, body: JSON.stringify({ error: 'Invalid email' }) };
      await sql`INSERT INTO subscribers (email) VALUES (${email}) ON CONFLICT (email) DO NOTHING`;
      return { statusCode: 200, body: JSON.stringify({ ok: true }) };
    }

    if (body.action === 'count') {
      const rows = await sql`SELECT COUNT(*)::int AS n FROM subscribers`;
      return { statusCode: 200, body: JSON.stringify({ count: rows[0].n }) };
    }

    return { statusCode: 400, body: JSON.stringify({ error: 'Unknown action' }) };
  } catch (e) {
    return { statusCode: 500, body: JSON.stringify({ error: String((e && e.message) || e) }) };
  }
};
