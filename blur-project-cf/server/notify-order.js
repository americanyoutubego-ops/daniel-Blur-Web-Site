// Persists every new order, decrements per-size stock, and sends the Telegram
// notification — all in one call, so "message arrived" always means "order saved".
// Requires TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID and NETLIFY_DATABASE_URL.
const postgres = require('./pg');

const SIZES = ['S', 'M', 'L', 'XL'];

async function persist(order) {
  // returns per-item stock report lines; never throws
  const report = [];
  if (!(process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL)) return ['⚠️ база даних не налаштована'];
  try {
    const sql = postgres((process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL) || 'postgres://invalid', { max: 1 });
    await sql`CREATE TABLE IF NOT EXISTS orders (
      order_no TEXT PRIMARY KEY, email TEXT DEFAULT '', name TEXT DEFAULT '',
      phone TEXT DEFAULT '', city TEXT DEFAULT '', address TEXT DEFAULT '', postal TEXT DEFAULT '',
      delivery TEXT DEFAULT '', payment TEXT DEFAULT '', items JSONB DEFAULT '[]'::jsonb,
      total NUMERIC DEFAULT 0, status TEXT DEFAULT 'processing', ttn TEXT DEFAULT '',
      returned_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now()
    )`;
    await sql`ALTER TABLE orders ADD COLUMN IF NOT EXISTS returned_at TIMESTAMPTZ`;
    await sql`CREATE TABLE IF NOT EXISTS stock (
      product_id TEXT NOT NULL, size TEXT NOT NULL, qty INTEGER DEFAULT 0,
      PRIMARY KEY (product_id, size)
    )`;

    const a = order.address || {};
    const inserted = await sql`INSERT INTO orders
      (order_no, email, name, phone, city, address, postal, delivery, payment, items, total, status)
      VALUES (${order.orderNo}, ${(order.email || '').toLowerCase()}, ${order.name || ''}, ${a.phone || ''},
              ${a.city || ''}, ${a.address || ''}, ${a.postal || ''}, ${order.delivery || ''}, ${order.payment || ''},
              ${JSON.stringify(order.items || [])}, ${Number(order.total) || 0}, 'processing')
      ON CONFLICT (order_no) DO NOTHING
      RETURNING order_no`;

    if (!inserted.length) return ['(замовлення вже було збережено — залишки не змінювались)'];

    for (const it of (order.items || [])) {
      const label = `${it.name || '?'} ${it.size || '?'}`;
      if (!it.id) { report.push(`• ${label}: ⚠️ товар не привʼязаний до каталогу`); continue; }
      if (!SIZES.includes(it.size)) { report.push(`• ${label}: ⚠️ розмір не в обліку`); continue; }
      const rows = await sql`UPDATE stock SET qty = GREATEST(0, qty - ${Number(it.qty) || 1})
        WHERE product_id = ${it.id} AND size = ${it.size} RETURNING qty`;
      if (!rows.length) report.push(`• ${label}: без обліку залишків`);
      else report.push(`• ${label}: залишилось ${rows[0].qty}`);
    }
    return report;
  } catch (e) {
    return ['⚠️ помилка бази: ' + String((e && e.message) || e)];
  }
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { statusCode: 500, body: JSON.stringify({ error: 'Telegram not configured' }) };

  let order;
  try { order = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, body: JSON.stringify({ error: 'Bad JSON' }) }; }
  if (!order.orderNo) return { statusCode: 400, body: JSON.stringify({ error: 'orderNo required' }) };

  const stockReport = await persist(order);

  const deliveryLabels = { np1: 'Нова Пошта — відділення', np2: "Нова Пошта — кур'єр", ukr: 'Укрпошта' };
  const paymentLabels = { card: 'Картка онлайн (оплачено)', cod: 'Накладений платіж (оплата при отриманні)', wallet: 'Apple Pay / Google Pay (оплачено)' };
  const a = order.address || {};
  const itemsText = (order.items || []).map(it => `• ${it.name}, ${it.size} ×${it.qty} — ${it.lineTotal}`).join('\n');
  const fmtMoney = (n) => '₴' + Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

  const text = [
    `🆕 Нове замовлення ${order.orderNo}`,
    `Доставка: ${deliveryLabels[order.delivery] || order.delivery || '—'}`,
    `Отримувач: ${order.name || '—'}`,
    `Телефон: ${a.phone || '—'}`,
    `Місто: ${a.city || '—'}`,
    `Відділення/адреса: ${a.address || '—'}${a.postal ? ' (індекс ' + a.postal + ')' : ''}`,
    `Оплата: ${paymentLabels[order.payment] || order.payment || '—'}`,
    '',
    'Товари:',
    itemsText || '—',
    '',
    `Разом: ${fmtMoney(order.total)}`,
    `Email: ${order.email || '—'}`,
    ...(order.comment ? ['', `💬 Коментар: ${order.comment}`] : []),
    '',
    '📦 Склад:',
    stockReport.join('\n') || '—',
  ].join('\n');

  const STATUS = { processing: '🕐 В обробці', shipped: '📦 Відправлено', delivered: '✅ Доставлено' };
  const keyboard = {
    inline_keyboard: [
      Object.keys(STATUS).map(k => ({
        text: (k === 'processing' ? '• ' : '') + STATUS[k],
        callback_data: `st:${order.orderNo}:${k}`,
      })),
    ],
  };

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, reply_markup: keyboard }),
    });
    const data = await res.json();
    if (!data.ok) return { statusCode: 502, body: JSON.stringify(data) };
    return { statusCode: 200, body: JSON.stringify({ ok: true }) };
  } catch (e) {
    return { statusCode: 500, body: JSON.stringify({ error: String((e && e.message) || e) }) };
  }
};
