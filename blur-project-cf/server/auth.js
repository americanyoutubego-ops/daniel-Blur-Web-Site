// Real user accounts backed by Netlify DB (Postgres via Neon).
// Uses the NETLIFY_DATABASE_URL environment variable Netlify sets automatically
// when the project's Database is enabled.
const postgres = require('./pg');
const crypto = require('crypto');

const sql = postgres((process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL) || 'postgres://invalid', { max: 1 });

async function ensureSchema() {
  await sql`CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    first_name TEXT DEFAULT '',
    last_name TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    city TEXT DEFAULT '',
    address TEXT DEFAULT '',
    postal TEXT DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT now()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT now()
  )`;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function makeToken() {
  return crypto.randomBytes(32).toString('hex');
}
function publicUser(u) {
  return { email: u.email, firstName: u.first_name, lastName: u.last_name, phone: u.phone, city: u.city, address: u.address, postal: u.postal };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  if (!(process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL)) return { statusCode: 500, body: JSON.stringify({ error: 'Database not configured' }) };

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, body: JSON.stringify({ error: 'Bad JSON' }) }; }
  const { action } = body;

  try {
    await ensureSchema();

    if (action === 'signup') {
      const email = (body.email || '').trim().toLowerCase();
      const password = body.password || '';
      if (!email || password.length < 6) return { statusCode: 400, body: JSON.stringify({ error: 'Invalid email or password too short' }) };
      const existing = await sql`SELECT id FROM users WHERE email = ${email}`;
      if (existing.length) return { statusCode: 409, body: JSON.stringify({ error: 'Email already registered' }) };
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = hashPassword(password, salt);
      const rows = await sql`INSERT INTO users (email, password_hash, password_salt, first_name, last_name)
        VALUES (${email}, ${hash}, ${salt}, ${body.firstName || ''}, ${body.lastName || ''}) RETURNING *`;
      const user = rows[0];
      const token = makeToken();
      await sql`INSERT INTO sessions (token, user_id) VALUES (${token}, ${user.id})`;
      return { statusCode: 200, body: JSON.stringify({ token, user: publicUser(user) }) };
    }

    if (action === 'login') {
      const email = (body.email || '').trim().toLowerCase();
      const password = body.password || '';
      const rows = await sql`SELECT * FROM users WHERE email = ${email}`;
      if (!rows.length) return { statusCode: 401, body: JSON.stringify({ error: 'Invalid email or password' }) };
      const user = rows[0];
      const hash = hashPassword(password, user.password_salt);
      if (hash !== user.password_hash) return { statusCode: 401, body: JSON.stringify({ error: 'Invalid email or password' }) };
      const token = makeToken();
      await sql`INSERT INTO sessions (token, user_id) VALUES (${token}, ${user.id})`;
      return { statusCode: 200, body: JSON.stringify({ token, user: publicUser(user) }) };
    }

    if (action === 'me') {
      const token = body.token;
      if (!token) return { statusCode: 401, body: JSON.stringify({ error: 'No token' }) };
      const rows = await sql`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ${token}`;
      if (!rows.length) return { statusCode: 401, body: JSON.stringify({ error: 'Invalid session' }) };
      return { statusCode: 200, body: JSON.stringify({ user: publicUser(rows[0]) }) };
    }

    if (action === 'logout') {
      const token = body.token;
      if (token) await sql`DELETE FROM sessions WHERE token = ${token}`;
      return { statusCode: 200, body: JSON.stringify({ ok: true }) };
    }

    if (action === 'update') {
      const token = body.token;
      if (!token) return { statusCode: 401, body: JSON.stringify({ error: 'No token' }) };
      const sess = await sql`SELECT user_id FROM sessions WHERE token = ${token}`;
      if (!sess.length) return { statusCode: 401, body: JSON.stringify({ error: 'Invalid session' }) };
      const uid = sess[0].user_id;
      const rows = await sql`UPDATE users SET
        first_name = COALESCE(${body.firstName}, first_name),
        last_name = COALESCE(${body.lastName}, last_name),
        phone = COALESCE(${body.phone}, phone),
        city = COALESCE(${body.city}, city),
        address = COALESCE(${body.address}, address),
        postal = COALESCE(${body.postal}, postal)
        WHERE id = ${uid} RETURNING *`;
      return { statusCode: 200, body: JSON.stringify({ user: publicUser(rows[0]) }) };
    }

    return { statusCode: 400, body: JSON.stringify({ error: 'Unknown action' }) };
  } catch (e) {
    return { statusCode: 500, body: JSON.stringify({ error: String((e && e.message) || e) }) };
  }
};
