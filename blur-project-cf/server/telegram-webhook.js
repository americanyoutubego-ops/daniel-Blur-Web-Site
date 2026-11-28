// Owner bot: new orders, statuses + TTN, returns, stock, and full product management
// (add products with photos and per-size quantities straight from Telegram).
// Webhook: https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://SITE/api/telegram-webhook
const postgres = require('./pg');
const crypto = require('crypto');
const sql = postgres();

const SIZES = ['S', 'M', 'L', 'XL'];
const STATUS = { processing: '🕐 В обробці', shipped: '📦 Відправлено', delivered: '✅ Доставлено' };
const STATUS_DOT = { processing: '🕐', shipped: '📦', delivered: '✅' };
const DELIVERY = { np1: 'Нова Пошта — відділення', np2: "Нова Пошта — кур'єр", ukr: 'Укрпошта' };
const PAYMENT = { card: 'Картка (оплачено)', cod: 'Накладений платіж', wallet: 'Apple/Google Pay (оплачено)' };
const CATEGORIES = [
  ['tshirts', 'Футболки'], ['hoodies', 'Худі'], ['ziphoodies', 'Зіп худі'], ['sweaters', 'Кофти'],
  ['pants', 'Штани'], ['caps', 'Кепки'], ['accessories', 'Аксесуари'],
];
const GENDERS = [['unisex', 'Унісекс'], ['men', 'Чоловіче'], ['women', 'Жіноче']];

const MENU = {
  keyboard: [['📋 Замовлення', '📦 Залишки'], ['➕ Додати товар', '🛍 Товари'], ['🔍 Пошук замовлення']],
  resize_keyboard: true,
};
const MENU_RE = /^(📋 Замовлення|📦 Залишки|➕ Додати товар|🛍 Товари|🔍 Пошук замовлення|\/\w+)/;

const token = () => process.env.TELEGRAM_BOT_TOKEN;
async function tg(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  return res.json().catch(() => ({}));
}
const send = (chatId, text, extra) => tg('sendMessage', { chat_id: chatId, text, ...(extra || {}) });
const money = (n) => '₴' + Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const ok = () => ({ statusCode: 200, body: 'ok' });

// ── schema & state ─────────────────────────────────────────────────────
async function ensureSchema() {
  await sql`CREATE TABLE IF NOT EXISTS orders (
    order_no TEXT PRIMARY KEY, email TEXT DEFAULT '', name TEXT DEFAULT '', phone TEXT DEFAULT '',
    city TEXT DEFAULT '', address TEXT DEFAULT '', postal TEXT DEFAULT '', delivery TEXT DEFAULT '',
    payment TEXT DEFAULT '', items JSONB DEFAULT '[]', total NUMERIC DEFAULT 0,
    status TEXT DEFAULT 'processing', ttn TEXT DEFAULT '', returned_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT now()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS stock (product_id TEXT NOT NULL, size TEXT NOT NULL, qty INTEGER DEFAULT 0, PRIMARY KEY (product_id, size))`;
  await sql`CREATE TABLE IF NOT EXISTS bot_products (id TEXT PRIMARY KEY, name TEXT DEFAULT '', price NUMERIC DEFAULT 0, updated_at TIMESTAMPTZ DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS site_data (key TEXT PRIMARY KEY, value JSONB, updated_at TIMESTAMPTZ DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS bot_state (chat_id TEXT PRIMARY KEY, step TEXT DEFAULT '', data JSONB DEFAULT '{}')`;
}
async function getState(chatId) {
  const r = await sql`SELECT step, data FROM bot_state WHERE chat_id = ${String(chatId)}`;
  return r.length ? { step: r[0].step || '', data: r[0].data || {} } : { step: '', data: {} };
}
async function setState(chatId, step, data) {
  await sql`INSERT INTO bot_state (chat_id, step, data) VALUES (${String(chatId)}, ${step}, ${sql.json(data || {})})
    ON CONFLICT (chat_id) DO UPDATE SET step = EXCLUDED.step, data = EXCLUDED.data`;
}
const clearState = (chatId) => sql`DELETE FROM bot_state WHERE chat_id = ${String(chatId)}`;

// ── products in site_data ──────────────────────────────────────────────
async function getProducts() {
  const r = await sql`SELECT value FROM site_data WHERE key = 'bp_products'`;
  return (r.length && Array.isArray(r[0].value)) ? r[0].value : [];
}
async function saveProducts(list) {
  await sql`INSERT INTO site_data (key, value, updated_at) VALUES ('bp_products', ${sql.json(list)}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}
async function getStock(id) {
  const r = await sql`SELECT size, qty FROM stock WHERE product_id = ${id}`;
  const st = {}; r.forEach(x => { st[x.size] = x.qty; }); return st;
}
async function writeStock(id, map) {
  for (const [size, qty] of Object.entries(map)) {
    await sql`INSERT INTO stock (product_id, size, qty) VALUES (${id}, ${size}, ${qty})
      ON CONFLICT (product_id, size) DO UPDATE SET qty = EXCLUDED.qty`;
  }
}

// "S 10, M 20 L 5" | "10 20 20 5" -> {S:10,...}
function parseSizes(text) {
  const t = String(text || '').toUpperCase().replace(/[,;:=]/g, ' ');
  const out = {};
  const re = /\b(XL|S|M|L)\s+(\d+)/g; let m;
  while ((m = re.exec(t))) out[m[1]] = parseInt(m[2], 10);
  if (Object.keys(out).length) return out;
  const nums = t.trim().split(/\s+/).filter(x => /^\d+$/.test(x)).map(Number);
  if (nums.length === 4) { SIZES.forEach((s, i) => { out[s] = nums[i]; }); return out; }
  return null;
}
const sizesLine = (st) => SIZES.filter(s => st[s] != null).map(s => `${s}: ${st[s]}`).join('  ') || 'без обліку';

async function savePhoto(fileId) {
  const bucket = postgres.env().IMAGES;
  if (!bucket) throw new Error('Не підключене сховище фото (R2 binding IMAGES)');
  const f = await tg('getFile', { file_id: fileId });
  if (!f.ok) throw new Error('Не вдалося отримати фото з Telegram');
  const r = await fetch(`https://api.telegram.org/file/bot${token()}/${f.result.file_path}`);
  if (!r.ok) throw new Error('Не вдалося завантажити фото');
  const key = crypto.randomBytes(16).toString('hex') + '.jpg';
  await bucket.put(key, await r.arrayBuffer(), { httpMetadata: { contentType: 'image/jpeg' } });
  return '/api/image?k=' + key;
}

// ── orders ─────────────────────────────────────────────────────────────
function statusKeyboard(orderNo, current) {
  return {
    inline_keyboard: [
      Object.keys(STATUS).map(k => ({ text: (current === k ? '• ' : '') + STATUS[k], callback_data: `st:${orderNo}:${k}` })),
      [{ text: '← До списку замовлень', callback_data: 'list' }],
    ],
  };
}
function orderText(o) {
  const items = (o.items || []).map(it => `• ${it.name}, ${it.size} ×${it.qty || 1} — ${it.lineTotal || ''}`).join('\n');
  return [
    `📋 Замовлення ${o.order_no}`, `Статус: ${STATUS[o.status] || o.status}`,
    o.ttn ? `ТТН: ${o.ttn}` : null, o.returned_at ? '↩️ Клієнт оформив ПОВЕРНЕННЯ' : null, '',
    `Доставка: ${DELIVERY[o.delivery] || o.delivery || '—'}`, `Отримувач: ${o.name || '—'}`,
    `Телефон: ${o.phone || '—'}`, `Місто: ${o.city || '—'}`, `Відділення/адреса: ${o.address || '—'}`,
    `Оплата: ${PAYMENT[o.payment] || o.payment || '—'}`, '', items || '—', '',
    `Разом: ${money(o.total)}`, `Email: ${o.email || '—'}`,
  ].filter(x => x !== null).join('\n');
}
async function sendOrderList(chatId, messageId) {
  const rows = await sql`SELECT order_no, total, status, returned_at FROM orders ORDER BY created_at DESC LIMIT 25`;
  if (!rows.length) return send(chatId, 'Замовлень ще немає.', { reply_markup: MENU });
  const kb = {
    inline_keyboard: rows.map(o => [{ text: `${STATUS_DOT[o.status] || '🕐'}${o.returned_at ? '↩️' : ''} ${o.order_no} · ${money(o.total)}`, callback_data: `ord:${o.order_no}` }])
      .concat([[{ text: '🔍 Знайти за номером', callback_data: 'find' }]]),
  };
  const text = `📋 Замовлення (${rows.length})\n\nНатисни на номер, щоб побачити деталі.`;
  return messageId ? tg('editMessageText', { chat_id: chatId, message_id: messageId, text, reply_markup: kb }) : send(chatId, text, { reply_markup: kb });
}
async function sendOrderDetails(chatId, orderNo, messageId) {
  const rows = await sql`SELECT * FROM orders WHERE order_no = ${orderNo}`;
  if (!rows.length) return send(chatId, `Замовлення ${orderNo} не знайдено.`, { reply_markup: MENU });
  const o = rows[0];
  const p = { text: orderText(o), reply_markup: statusKeyboard(o.order_no, o.status) };
  return messageId ? tg('editMessageText', { chat_id: chatId, message_id: messageId, ...p }) : send(chatId, p.text, { reply_markup: p.reply_markup });
}

// ── stock & product screens ────────────────────────────────────────────
async function stockReport() {
  const prods = await getProducts();
  if (!prods.length) return 'Товарів ще немає. Натисни «➕ Додати товар».';
  const rows = await sql`SELECT product_id, size, qty FROM stock`;
  const byId = {}; rows.forEach(r => { (byId[r.product_id] = byId[r.product_id] || {})[r.size] = r.qty; });
  return '📦 Залишки на складі\n\n' + prods.map(p => {
    const st = byId[p.id] || {};
    const tracked = SIZES.filter(s => st[s] != null);
    if (!tracked.length) return `👕 ${p.nameUk || p.id}\n   без обліку залишків`;
    const total = tracked.reduce((n, s) => n + (st[s] || 0), 0);
    return `${total === 0 ? '⚠️' : '👕'} ${p.nameUk || p.id}\n   ${sizesLine(st)}   (всього ${total})`;
  }).join('\n\n');
}
async function sendProductList(chatId, messageId) {
  const prods = await getProducts();
  if (!prods.length) return send(chatId, 'Товарів ще немає. Натисни «➕ Додати товар».', { reply_markup: MENU });
  const kb = { inline_keyboard: prods.slice(0, 60).map(p => [{ text: `${p.soldOut ? '🙈 ' : ''}${p.nameUk || p.id} · ${money(p.price)}`, callback_data: `pv:${p.id}` }]) };
  const text = `🛍 Товари на сайті (${prods.length})\n\nНатисни на товар, щоб змінити залишки, ціну або видалити.`;
  return messageId ? tg('editMessageText', { chat_id: chatId, message_id: messageId, text, reply_markup: kb }) : send(chatId, text, { reply_markup: kb });
}
async function sendProductCard(chatId, id, messageId) {
  const p = (await getProducts()).find(x => x.id === id);
  if (!p) return send(chatId, 'Товар не знайдено.', { reply_markup: MENU });
  const st = await getStock(id);
  const cat = (CATEGORIES.find(c => c[0] === p.category) || [0, p.category || '—'])[1];
  const text = [
    `👕 ${p.nameUk}`, `Ціна: ${money(p.price)}`, `Категорія: ${cat}`,
    p.soldOut ? 'Статус: 🙈 приховано (Sold out)' : 'Статус: ✅ у продажу', '',
    `Залишки: ${sizesLine(st)}`,
  ].join('\n');
  const kb = { inline_keyboard: [
    [{ text: '✏️ Залишки', callback_data: `pe:${id}` }, { text: '💰 Ціна', callback_data: `pp:${id}` }],
    [{ text: p.soldOut ? '✅ Повернути в продаж' : '🙈 Sold out', callback_data: `ph:${id}` }, { text: '🗑 Видалити', callback_data: `pd:${id}` }],
    [{ text: '← До списку товарів', callback_data: 'plist' }],
  ] };
  return messageId ? tg('editMessageText', { chat_id: chatId, message_id: messageId, text, reply_markup: kb }) : send(chatId, text, { reply_markup: kb });
}

// ── add-product wizard ────────────────────────────────────────────────
async function askNext(chatId, step, data) {
  await setState(chatId, step, data);
  if (step === 'name') return send(chatId, '➕ Новий товар\n\nКрок 1/6. Напиши назву товару.\n\n(«/cancel» — скасувати)', { reply_markup: { remove_keyboard: true } });
  if (step === 'price') return send(chatId, 'Крок 2/6. Ціна в гривнях (тільки число), напр. 3550');
  if (step === 'cat') return send(chatId, 'Крок 3/6. Категорія:', { reply_markup: { inline_keyboard: CATEGORIES.map(c => [{ text: c[1], callback_data: `ac:${c[0]}` }]) } });
  if (step === 'gender') return send(chatId, 'Стать:', { reply_markup: { inline_keyboard: [GENDERS.map(g => ({ text: g[1], callback_data: `ag:${g[0]}` }))] } });
  if (step === 'desc') return send(chatId, 'Крок 4/6. Опис товару (кожна властивість з нового рядка).', { reply_markup: { inline_keyboard: [[{ text: 'Пропустити', callback_data: 'askip' }]] } });
  if (step === 'photos') return send(chatId, 'Крок 5/6. Надішли фото товару (від 1 до 4). Перше — головне, друге показується при наведенні.\n\nКоли всі фото надіслано — натисни «Готово».', { reply_markup: { inline_keyboard: [[{ text: '✅ Готово', callback_data: 'aphdone' }]] } });
  if (step === 'stock') return send(chatId, 'Крок 6/6. Розміри й кількість, напр.:\n\nS 10, M 20, L 20, XL 5\n\nВказуй тільки ті розміри, які є.');
}
async function sendPreview(chatId, d) {
  const cat = (CATEGORIES.find(c => c[0] === d.category) || [0, '—'])[1];
  const text = [
    '👀 Перевір товар:', '', `Назва: ${d.name}`, `Ціна: ${money(d.price)}`, `Категорія: ${cat}`,
    `Фото: ${(d.photos || []).length}`, `Розміри: ${sizesLine(d.stock || {})}`,
    d.desc ? `\nОпис:\n${d.desc}` : '',
  ].join('\n');
  await setState(chatId, 'confirm', d);
  return send(chatId, text, { reply_markup: { inline_keyboard: [[{ text: '✅ Опублікувати', callback_data: 'apub' }, { text: '❌ Скасувати', callback_data: 'acancel' }]] } });
}
async function publish(chatId, d) {
  const id = 'tg-' + Date.now().toString(36);
  const photos = d.photos || [];
  const sizes = SIZES.filter(s => d.stock && d.stock[s] != null);
  const product = {
    id, nameUk: d.name, nameEn: d.name, price: String(d.price), category: d.category || 'tshirts', gender: d.gender || 'unisex',
    colors: [], mainImg: photos[0] || '', altImg: photos[1] || photos[0] || '', gallery: photos,
    badge: true, comingSoon: false, soldOut: false, mostWanted: false,
    stock: d.stock || {}, sizes, descUk: d.desc || '', descEn: d.desc || '', createdAt: Date.now(),
  };
  const list = await getProducts();
  list.push(product);
  await saveProducts(list);
  await sql`INSERT INTO bot_products (id, name, price, updated_at) VALUES (${id}, ${d.name}, ${Number(d.price) || 0}, now())
    ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, price = EXCLUDED.price, updated_at = now()`;
  await writeStock(id, d.stock || {});
  await clearState(chatId);
  await send(chatId, `✅ «${d.name}» опубліковано на сайті.\nЗалишки: ${sizesLine(d.stock || {})}\n\nПри кожному замовленні кількість списується автоматично.`, { reply_markup: MENU });
}

// ── entry ──────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return ok();
  if (!token()) return ok();
  let update;
  try { update = JSON.parse(event.body || '{}'); } catch (e) { return ok(); }
  const chatId = (update.message && update.message.chat.id) || (update.callback_query && update.callback_query.message.chat.id);
  if (!chatId) return ok();

  const owners = String(process.env.TELEGRAM_CHAT_ID || '').split(',').map(s => s.trim()).filter(Boolean);
  if (owners.length && !owners.includes(String(chatId))) {
    if (update.callback_query) await tg('answerCallbackQuery', { callback_query_id: update.callback_query.id });
    else await send(chatId, '⛔️ Цей бот тільки для власника магазину.');
    return ok();
  }

  try {
    await ensureSchema();

    // ── buttons ──
    if (update.callback_query) {
      const cq = update.callback_query;
      const mid = cq.message.message_id;
      const data = String(cq.data || '');
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
      const stt = await getState(chatId);

      if (data === 'list') { await sendOrderList(chatId, mid); return ok(); }
      if (data === 'find') { await send(chatId, 'Введіть номер замовлення (напр. BP-123456)', { reply_markup: { force_reply: true } }); return ok(); }
      if (data.startsWith('ord:')) { await sendOrderDetails(chatId, data.slice(4), mid); return ok(); }
      if (data.startsWith('st:')) {
        const [, orderNo, next] = data.split(':');
        if (STATUS[next]) {
          await sql`UPDATE orders SET status = ${next} WHERE order_no = ${orderNo}`;
          await sendOrderDetails(chatId, orderNo, mid);
          if (next === 'shipped') await send(chatId, `Введіть ТТН для замовлення ${orderNo}`, { reply_markup: { force_reply: true } });
        }
        return ok();
      }

      // wizard
      if (data.startsWith('ac:') && stt.step === 'cat') { await askNext(chatId, 'gender', { ...stt.data, category: data.slice(3) }); return ok(); }
      if (data.startsWith('ag:') && stt.step === 'gender') { await askNext(chatId, 'desc', { ...stt.data, gender: data.slice(3) }); return ok(); }
      if (data === 'askip' && stt.step === 'desc') { await askNext(chatId, 'photos', { ...stt.data, desc: '', photos: [] }); return ok(); }
      if (data === 'aphdone' && stt.step === 'photos') {
        if (!(stt.data.photos || []).length) { await send(chatId, 'Спершу надішли хоча б одне фото.'); return ok(); }
        await askNext(chatId, 'stock', stt.data); return ok();
      }
      if (data === 'apub' && stt.step === 'confirm') { await publish(chatId, stt.data); return ok(); }
      if (data === 'acancel') { await clearState(chatId); await send(chatId, 'Скасовано.', { reply_markup: MENU }); return ok(); }

      // product management
      if (data === 'plist') { await sendProductList(chatId, mid); return ok(); }
      if (data.startsWith('pv:')) { await sendProductCard(chatId, data.slice(3), mid); return ok(); }
      if (data.startsWith('pe:')) {
        const id = data.slice(3);
        await setState(chatId, 'editstock', { id });
        await send(chatId, `Поточні залишки: ${sizesLine(await getStock(id))}\n\nНапиши нові, напр.: S 10, M 20, L 20, XL 5\nВказані розміри перезапишуться, інші залишаться як є.\n\n(«/cancel» — скасувати)`);
        return ok();
      }
      if (data.startsWith('pp:')) {
        await setState(chatId, 'editprice', { id: data.slice(3) });
        await send(chatId, 'Нова ціна в гривнях (тільки число):');
        return ok();
      }
      if (data.startsWith('ph:')) {
        const id = data.slice(3);
        const list = await getProducts();
        const p = list.find(x => x.id === id);
        if (p) { p.soldOut = !p.soldOut; await saveProducts(list); }
        await sendProductCard(chatId, id, mid);
        return ok();
      }
      if (data.startsWith('pd:')) {
        const id = data.slice(3);
        await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: mid, reply_markup: { inline_keyboard: [[{ text: '🗑 Так, видалити', callback_data: `px:${id}` }, { text: 'Ні', callback_data: `pv:${id}` }]] } });
        return ok();
      }
      if (data.startsWith('px:')) {
        const id = data.slice(3);
        const list = (await getProducts()).filter(x => x.id !== id);
        await saveProducts(list);
        const del = await sql`SELECT value FROM site_data WHERE key = 'bp_deleted'`;
        const ids = (del.length && Array.isArray(del[0].value)) ? del[0].value : [];
        ids.push(id);
        await sql`INSERT INTO site_data (key, value, updated_at) VALUES ('bp_deleted', ${sql.json(ids.slice(-500))}, now())
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
        await sql`DELETE FROM bot_products WHERE id = ${id}`;
        await sql`DELETE FROM stock WHERE product_id = ${id}`;
        await tg('editMessageText', { chat_id: chatId, message_id: mid, text: '🗑 Товар видалено з сайту.' });
        return ok();
      }
      return ok();
    }

    const msg = update.message;
    if (!msg) return ok();
    const text = (msg.text || msg.caption || '').trim();
    const replyTo = msg.reply_to_message && msg.reply_to_message.text;

    // owner answering a customer question forwarded from the support bot
    if (replyTo && replyTo.startsWith('💬 Питання від клієнта')) {
      await sql`CREATE TABLE IF NOT EXISTS support_msgs (owner_msg_id BIGINT PRIMARY KEY, client_chat_id BIGINT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`;
      const rows = await sql`SELECT client_chat_id FROM support_msgs WHERE owner_msg_id = ${msg.reply_to_message.message_id}`;
      const SUP = process.env.SUPPORT_BOT_TOKEN;
      if (!rows.length || !SUP) await send(chatId, '⚠️ Не вдалося знайти клієнта для цього питання.');
      else if (text) {
        const r = await fetch(`https://api.telegram.org/bot${SUP}/sendMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: rows[0].client_chat_id, text: '💬 Відповідь менеджера:\n\n' + text }),
        }).then(x => x.json()).catch(() => ({}));
        await send(chatId, r && r.ok ? '✅ Відповідь надіслано клієнту.' : '⚠️ Не вдалося надіслати (можливо, клієнт заблокував бота).');
      }
      return ok();
    }
    if (replyTo && /ТТН для замовлення/i.test(replyTo)) {
      const m = replyTo.match(/(BP-\d+)/);
      if (m && text) {
        await sql`UPDATE orders SET ttn = ${text} WHERE order_no = ${m[1]}`;
        await send(chatId, `✅ ТТН ${text} збережено для ${m[1]}.\nКлієнт уже бачить його у профілі.`, { reply_markup: MENU });
      }
      return ok();
    }
    if (replyTo && /номер замовлення/i.test(replyTo)) {
      const q = text.toUpperCase().replace(/\s+/g, '');
      await sendOrderDetails(chatId, /^BP-/.test(q) ? q : 'BP-' + q.replace(/\D/g, ''));
      return ok();
    }

    // wizard / edit steps (menu buttons and commands always break out)
    const stt = await getState(chatId);
    if (/^\/cancel/i.test(text)) { await clearState(chatId); await send(chatId, 'Скасовано.', { reply_markup: MENU }); return ok(); }
    if (stt.step && MENU_RE.test(text)) await clearState(chatId);
    else if (stt.step) {
      const d = stt.data || {};
      if (stt.step === 'name') { if (!text) return ok(); await askNext(chatId, 'price', { name: text }); return ok(); }
      if (stt.step === 'price') {
        const n = parseInt(text.replace(/\D/g, ''), 10);
        if (!n) { await send(chatId, 'Потрібне число, напр. 3550'); return ok(); }
        await askNext(chatId, 'cat', { ...d, price: n }); return ok();
      }
      if (stt.step === 'desc') { await askNext(chatId, 'photos', { ...d, desc: text, photos: [] }); return ok(); }
      if (stt.step === 'photos') {
        const ph = msg.photo && msg.photo.length ? msg.photo[msg.photo.length - 1] : (msg.document && /^image\//.test(msg.document.mime_type || '') ? msg.document : null);
        if (!ph) { await send(chatId, 'Надішли фото або натисни «Готово».', { reply_markup: { inline_keyboard: [[{ text: '✅ Готово', callback_data: 'aphdone' }]] } }); return ok(); }
        const photos = (d.photos || []).slice(0, 4);
        if (photos.length >= 4) { await send(chatId, 'Вже 4 фото — натисни «Готово».', { reply_markup: { inline_keyboard: [[{ text: '✅ Готово', callback_data: 'aphdone' }]] } }); return ok(); }
        photos.push(await savePhoto(ph.file_id));
        // re-read in case several photos arrived at once
        const fresh = await getState(chatId);
        const merged = Array.from(new Set([...((fresh.data && fresh.data.photos) || []), ...photos])).slice(0, 4);
        await setState(chatId, 'photos', { ...d, photos: merged });
        await send(chatId, `📷 Фото ${merged.length} додано${merged.length === 1 ? ' (головне)' : ''}.`, { reply_markup: { inline_keyboard: [[{ text: '✅ Готово', callback_data: 'aphdone' }]] } });
        return ok();
      }
      if (stt.step === 'stock') {
        const st = parseSizes(text);
        if (!st) { await send(chatId, 'Не зрозумів. Формат: S 10, M 20, L 20, XL 5'); return ok(); }
        await sendPreview(chatId, { ...d, stock: st }); return ok();
      }
      if (stt.step === 'editstock') {
        const st = parseSizes(text);
        if (!st) { await send(chatId, 'Не зрозумів. Формат: S 10, M 20, L 20, XL 5'); return ok(); }
        await writeStock(d.id, st);
        const list = await getProducts();
        const p = list.find(x => x.id === d.id);
        if (p) {
          const all = { ...(p.stock || {}), ...st };
          p.stock = all;
          if (Array.isArray(p.sizes) && p.sizes.length) p.sizes = SIZES.filter(s => p.sizes.includes(s) || st[s] != null);
          await saveProducts(list);
        }
        await clearState(chatId);
        await send(chatId, '✅ Залишки оновлено.', { reply_markup: MENU });
        await sendProductCard(chatId, d.id);
        return ok();
      }
      if (stt.step === 'editprice') {
        const n = parseInt(text.replace(/\D/g, ''), 10);
        if (!n) { await send(chatId, 'Потрібне число, напр. 3550'); return ok(); }
        const list = await getProducts();
        const p = list.find(x => x.id === d.id);
        if (p) { p.price = String(n); await saveProducts(list); }
        await sql`UPDATE bot_products SET price = ${n} WHERE id = ${d.id}`;
        await clearState(chatId);
        await send(chatId, `✅ Нова ціна: ${money(n)}`, { reply_markup: MENU });
        await sendProductCard(chatId, d.id);
        return ok();
      }
    }

    // ── menu ──
    if (/^\/(start|menu|help)/i.test(text)) {
      await send(chatId, 'Blur Project — панель керування\n\n📋 Замовлення — список і статуси\n📦 Залишки — по розмірах\n➕ Додати товар — одразу на сайт\n🛍 Товари — залишки, ціна, видалення\n🔍 Пошук — замовлення за номером\n\nНові замовлення й повернення приходять сюди автоматично.', { reply_markup: MENU });
      return ok();
    }
    if (/^\/add/i.test(text) || /Додати товар/i.test(text)) { await askNext(chatId, 'name', {}); return ok(); }
    if (/^\/products/i.test(text) || /^🛍 Товари/.test(text)) { await sendProductList(chatId); return ok(); }
    if (/^\/stock/i.test(text) || /Залишки/i.test(text)) { await send(chatId, await stockReport(), { reply_markup: MENU }); return ok(); }
    if (/^\/orders/i.test(text) || /^📋 Замовлення/.test(text)) { await sendOrderList(chatId); return ok(); }
    if (/^\/find/i.test(text) || /Пошук/i.test(text)) { await send(chatId, 'Введіть номер замовлення (напр. BP-123456)', { reply_markup: { force_reply: true } }); return ok(); }
    if (/^BP-\d+$/i.test(text)) { await sendOrderDetails(chatId, text.toUpperCase()); return ok(); }
    return ok();
  } catch (e) {
    try { await send(chatId, '⚠️ Помилка бота: ' + String((e && e.message) || e)); } catch (_) {}
    return ok();
  }
};
