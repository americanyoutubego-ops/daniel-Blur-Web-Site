// Image storage in Cloudflare R2 (binding IMAGES).
// POST {action:'upload', token, dataUrl}  -> {url}   (admin only)
// GET  ?k=<key>                          -> the image (cached forever, keys are unique)
const postgres = require('./pg');
const crypto = require('crypto');

exports.handler = async (event) => {
  const bucket = postgres.env().IMAGES;
  if (!bucket) return { statusCode: 500, body: JSON.stringify({ error: 'R2 binding IMAGES missing' }) };

  if (event.httpMethod === 'GET') {
    const k = (event.queryStringParameters && event.queryStringParameters.k) || '';
    if (!/^[a-f0-9]{32}\.(jpg|png|webp)$/.test(k)) return { statusCode: 404, body: 'Not found' };
    const obj = await bucket.get(k);
    if (!obj) return { statusCode: 404, body: 'Not found' };
    return {
      statusCode: 200,
      headers: { 'Content-Type': (obj.httpMetadata && obj.httpMetadata.contentType) || 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' },
      rawBody: obj.body,
    };
  }

  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };
  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, body: JSON.stringify({ error: 'Bad JSON' }) }; }

  const sql = postgres();
  await sql`CREATE TABLE IF NOT EXISTS admin_sessions (token TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT now())`;
  const ok = body.token ? await sql`SELECT 1 FROM admin_sessions WHERE token = ${body.token} AND created_at > now() - interval '30 days'` : [];
  if (!ok.length) return { statusCode: 401, body: JSON.stringify({ error: 'Not authorized' }) };

  const m = /^data:(image\/(jpeg|png|webp));base64,(.+)$/.exec(body.dataUrl || '');
  if (!m) return { statusCode: 400, body: JSON.stringify({ error: 'Unsupported image' }) };
  const ext = m[2] === 'jpeg' ? 'jpg' : m[2];
  const key = crypto.randomBytes(16).toString('hex') + '.' + ext;
  await bucket.put(key, Buffer.from(m[3], 'base64'), { httpMetadata: { contentType: m[1] } });
  return { statusCode: 200, body: JSON.stringify({ url: '/api/image?k=' + key }) };
};
