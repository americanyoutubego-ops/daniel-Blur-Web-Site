// Orders + per-size stock in Netlify DB. Shared by the site and the Telegram bot.
const postgres = require('./pg');
const sql = postgres((process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL) || 'postgres://invalid', { max: 1 });

const SIZES = ['S', 'M', 'L', 'XL'];

async function ensureSchema() {
  await sql`CREATE TABLE IF NOT EXISTS orders (
    order_no TEXT PRIMARY KEY,
    email TEXT DEFAULT '',
    name TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    city TEXT DEFAULT '',
    address TEXT DEFAULT '',
    postal TEXT DEFAULT '',
    delivery TEXT DEFAULT '',
    payment TEXT DEFAULT '',
    items JSONB DEFAULT '[]'::jsonb,
    total NUMERIC DEFAULT 0,
    status TEXT DEFAULT 'processing',
    ttn TEXT DEFAULT '',
    returned_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT now()
  )`;
  await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS returned_at TIMESTAMPTZ`;
  await sql`CREATE TABLE IF NOT EXISTS stock (
    product_id TEXT NOT NULL,
    size TEXT NOT NULL,
    qty INTEGER DEFAULT 0,
    PRIMARY KEY (product_id, size)
  )`;
  await sql`CREATE TABLE IF NOT EXISTS bot_products (
    id TEXT PRIMARY KEY,
    name TEXT DEFAULT '',
    price NUMERIC DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT now()
  )`;
}

function publicOrder(r) {
  return {
    orderNo: r.order_no,
    date: r.created_at,
    email: r.email,
    name: r.name,
    items: r.items || [],
    total: Number(r.total) || 0,
    delivery: r.delivery,
    payment: r.payment,
    status: r.status || 'processing',
    ttn: r.ttn || '',
    returnedAt: r.returned_at || null,
  };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  if (!(process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL)) return { statusCode: 500, body: JSON.stringify({ error: 'Database not configured' }) };

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, body: JSON.stringify({ error: 'Bad JSON' }) }; }

  try {
    await ensureSchema();

    if (body.action === 'saveOrder') {
      const o = body.order || {};
      if (!o.orderNo) return { statusCode: 400, body: JSON.stringify({ error: 'orderNo required' }) };
      const a = o.address || {};
      const inserted = await sql`INSERT INTO orders (order_no, email, name, phone, city, address, postal, delivery, payment, items, total, status)
        VALUES (${o.orderNo}, ${(o.email || '').toLowerCase()}, ${o.name || ''}, ${a.phone || ''}, ${a.city || ''},
                ${a.address || ''}, ${a.postal || ''}, ${o.delivery || ''}, ${o.payment || ''},
                ${JSON.stringify(o.items || [])}, ${Number(o.total) || 0}, 'processing')
        ON CONFLICT (order_no) DO NOTHING
        RETURNING order_no`;
      // decrement only when this call is the one that actually created the order,
      // so a retry or a second entry point can never double-subtract
      if (inserted.length) {
        for (const it of (o.items || [])) {
          if (!it.id || !SIZES.includes(it.size)) continue;
          await sql`UPDATE stock SET qty = GREATEST(0, qty - ${Number(it.qty) || 1})
                    WHERE product_id = ${it.id} AND size = ${it.size}`;
        }
      }
      return { statusCode: 200, body: JSON.stringify({ ok: true, created: inserted.length > 0 }) };
    }

    if (body.action === 'myOrders') {
      const email = (body.email || '').trim().toLowerCase();
      if (!email) return { statusCode: 200, body: JSON.stringify({ orders: [] }) };
      const rows = await sql`SELECT * FROM orders WHERE email = ${email} ORDER BY created_at DESC`;
      return { statusCode: 200, body: JSON.stringify({ orders: rows.map(publicOrder) }) };
    }

    if (body.action === 'requestReturn') {
      const no = (body.orderNo || '').trim();
      if (!no) return { statusCode: 400, body: JSON.stringify({ error: 'orderNo required' }) };
      const rows = await sql`UPDATE orders SET returned_at = now() WHERE order_no = ${no} RETURNING *`;
      if (!rows.length) return { statusCode: 404, body: JSON.stringify({ error: 'Order not found' }) };
      const o = rows[0];
      const token = process.env.TELEGRAM_BOT_TOKEN;
      const chatId = process.env.TELEGRAM_CHAT_ID;
      if (token && chatId) {
        const money = (n) => '₴' + Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
        const items = (o.items || []).map(it => `• ${it.name}, ${it.size} ×${it.qty || 1}`).join('\n');
        const text = [
          `↩️ ЗАЯВКА НА ПОВЕРНЕННЯ`,
          '',
          `Замовлення: ${o.order_no}`,
          `Клієнт: ${o.name || '—'}`,
          `Телефон: ${o.phone || '—'}`,
          `Email: ${o.email || '—'}`,
          o.ttn ? `ТТН: ${o.ttn}` : null,
          '',
          items || '—',
          '',
          `Сума до повернення: ${money(o.total)}`,
        ].filter(x => x !== null).join('\n');
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId, text,
            reply_markup: { inline_keyboard: [[{ text: '📋 Деталі замовлення', callback_data: `ord:${o.order_no}` }]] },
          }),
        }).catch(() => {});
      }
      return { statusCode: 200, body: JSON.stringify({ ok: true }) };
    }

    if (body.action === 'getSite') {
      await sql`CREATE TABLE IF NOT EXISTS site_data (key TEXT PRIMARY KEY, value JSONB, updated_at TIMESTAMPTZ DEFAULT now())`;
      const rows = await sql`SELECT key, value FROM site_data`;
      const data = {};
      rows.forEach(r => { data[r.key] = r.value; });
      return { statusCode: 200, headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify({ data }) };
    }

    if (body.action === 'setSite') {
      const ALLOWED = ['bp_products', 'bp_images', 'bp_catalog', 'bp_lookbook', 'bp_newdrop', 'bp_announce'];
      if (!ALLOWED.includes(body.key)) return { statusCode: 400, body: JSON.stringify({ error: 'Key not allowed' }) };
      await sql`CREATE TABLE IF NOT EXISTS admin_sessions (token TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT now())`;
      const ok = body.token ? await sql`SELECT 1 FROM admin_sessions WHERE token = ${body.token} AND created_at > now() - interval '30 days'` : [];
      if (!ok.length) return { statusCode: 401, body: JSON.stringify({ error: 'Not authorized' }) };
      await sql`CREATE TABLE IF NOT EXISTS site_data (key TEXT PRIMARY KEY, value JSONB, updated_at TIMESTAMPTZ DEFAULT now())`;
      let value = body.value;
      if (body.key === 'bp_products' && Array.isArray(value)) {
        // keep products the Telegram bot added after this admin tab loaded, and never resurrect ones the bot deleted
        const cur = await sql`SELECT key, value FROM site_data WHERE key IN ('bp_products', 'bp_deleted')`;
        const existing = (cur.find(r => r.key === 'bp_products') || {}).value || [];
        const deleted = new Set((cur.find(r => r.key === 'bp_deleted') || {}).value || []);
        const incoming = new Set(value.map(p => p && p.id));
        const loadedAt = Number(body.loadedAt) || 0;
        const extras = Array.isArray(existing) ? existing.filter(p => p && p.createdAt && p.createdAt > loadedAt && !incoming.has(p.id)) : [];
        value = [...value.filter(p => p && !deleted.has(p.id)), ...extras];
      }
      await sql`INSERT INTO site_data (key, value, updated_at) VALUES (${body.key}, ${sql.json(value)}, now())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
      return { statusCode: 200, body: JSON.stringify({ ok: true }) };
    }

    if (body.action === 'getStock') {
      const rows = await sql`SELECT product_id, size, qty FROM stock`;
      const out = {};
      rows.forEach(r => { (out[r.product_id] = out[r.product_id] || {})[r.size] = r.qty; });
      return { statusCode: 200, body: JSON.stringify({ stock: out }) };
    }

    if (body.action === 'syncMeta') {
      const list = Array.isArray(body.products) ? body.products : [];
      const ids = list.map(p => p.id).filter(Boolean);
      for (const p of list) {
        if (!p.id) continue;
        await sql`INSERT INTO bot_products (id, name, price, updated_at)
          VALUES (${p.id}, ${p.name || ''}, ${Number(p.price) || 0}, now())
          ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, price = EXCLUDED.price, updated_at = now()`;
      }
      return { statusCode: 200, body: JSON.stringify({ ok: true, synced: ids.length }) };
    }

    if (body.action === 'syncProducts') {
      await sql`CREATE TABLE IF NOT EXISTS admin_sessions (token TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT now())`;
      const authed = body.token ? await sql`SELECT 1 FROM admin_sessions WHERE token = ${body.token} AND created_at > now() - interval '30 days'` : [];
      if (!authed.length) return { statusCode: 401, body: JSON.stringify({ error: 'Not authorized' }) };
      const list = Array.isArray(body.products) ? body.products : [];
      const ids = list.map(p => p.id).filter(Boolean);
      for (const p of list) {
        if (!p.id) continue;
        await sql`INSERT INTO bot_products (id, name, price, updated_at)
          VALUES (${p.id}, ${p.name || ''}, ${Number(p.price) || 0}, now())
          ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, price = EXCLUDED.price, updated_at = now()`;
        if (p.stock === undefined) continue;
        const st = p.stock || {};
        for (const size of SIZES) {
          const raw = st[size];
          // untracked size → no row at all, so the product stays purchasable
          if (raw === undefined || raw === null || raw === '') {
            await sql`DELETE FROM stock WHERE product_id = ${p.id} AND size = ${size}`;
            continue;
          }
          const qty = Math.max(0, parseInt(raw, 10) || 0);
          await sql`INSERT INTO stock (product_id, size, qty) VALUES (${p.id}, ${size}, ${qty})
            ON CONFLICT (product_id, size) DO UPDATE SET qty = EXCLUDED.qty`;
        }
      }
      // drop only the products the admin explicitly deleted
      for (const id of (Array.isArray(body.removed) ? body.removed : [])) {
        await sql`DELETE FROM bot_products WHERE id = ${id}`;
        await sql`DELETE FROM stock WHERE product_id = ${id}`;
      }
      return { statusCode: 200, body: JSON.stringify({ ok: true, synced: ids.length }) };
    }

    return { statusCode: 400, body: JSON.stringify({ error: 'Unknown action' }) };
  } catch (e) {
    return { statusCode: 500, body: JSON.stringify({ error: String((e && e.message) || e) }) };
  }
};
