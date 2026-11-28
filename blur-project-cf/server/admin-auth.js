// Server-side admin password check. Set ADMIN_PASSWORD in Netlify env vars.
const postgres = require('./pg');
const crypto = require('crypto');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  const pass = process.env.ADMIN_PASSWORD;
  if (!pass) return { statusCode: 500, body: JSON.stringify({ error: 'ADMIN_PASSWORD not set' }) };
  if (!(process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL)) return { statusCode: 500, body: JSON.stringify({ error: 'Database not configured' }) };
  const sql = postgres((process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL) || 'postgres://invalid', { max: 1 });
  await sql`CREATE TABLE IF NOT EXISTS admin_sessions (token TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT now())`;

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, body: JSON.stringify({ error: 'Bad JSON' }) }; }

  if (body.action === 'login') {
    if ((body.password || '') !== pass) return { statusCode: 401, body: JSON.stringify({ error: 'Wrong password' }) };
    const token = crypto.randomBytes(32).toString('hex');
    await sql`INSERT INTO admin_sessions (token) VALUES (${token})`;
    return { statusCode: 200, body: JSON.stringify({ token }) };
  }

  if (body.action === 'check') {
    const token = body.token || '';
    if (!token) return { statusCode: 401, body: JSON.stringify({ ok: false }) };
    const rows = await sql`SELECT 1 FROM admin_sessions WHERE token = ${token} AND created_at > now() - interval '30 days'`;
    return { statusCode: 200, body: JSON.stringify({ ok: rows.length > 0 }) };
  }

  return { statusCode: 400, body: JSON.stringify({ error: 'Unknown action' }) };
};
