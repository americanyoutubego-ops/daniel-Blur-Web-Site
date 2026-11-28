// Customer support bot (@blurproject_bot).
// Env: SUPPORT_BOT_TOKEN, TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID (owner bot, receives "write to manager"),
//      NETLIFY_DB_URL / NETLIFY_DATABASE_URL.
// Webhook: https://api.telegram.org/bot<SUPPORT_BOT_TOKEN>/setWebhook?url=https://SITE/api/support-bot
const postgres = require('./pg');
const DB = process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL;
const sql = postgres(DB || 'postgres://invalid', { max: 1 });
const TOKEN = process.env.SUPPORT_BOT_TOKEN;
const OWNER_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const OWNER_CHAT = process.env.TELEGRAM_CHAT_ID;
const SITE = process.env.URL || 'https://blurproject-ua.netlify.app';

const STATUS = { processing: '🕐 В обробці', shipped: '📦 Відправлено', delivered: '✅ Доставлено' };

const BTN = {
  order: '📦 Статус замовлення',
  delivery: '🚚 Доставка',
  payment: '💳 Оплата',
  returns: '↩️ Повернення та обмін',
  sizes: '📏 Розміри',
  manager: '💬 Написати менеджеру',
};
const MENU = {
  keyboard: [[BTN.order], [BTN.delivery, BTN.payment], [BTN.returns, BTN.sizes], [BTN.manager]],
  resize_keyboard: true,
};

const ANSWERS = {
  delivery:
    '🚚 Доставка\n\n' +
    '• Нова Пошта — у відділення або курʼєром\n' +
    '• Укрпошта — у відділення\n\n' +
    'Після відправки ти отримаєш номер ТТН — він також зʼявиться у профілі на сайті.',
  payment:
    '💳 Оплата\n\n' +
    '• Картка онлайн, Apple Pay, Google Pay — через Monobank\n' +
    '• Накладений платіж — оплата при отриманні',
  returns:
    '↩️ Повернення та обмін\n\n' +
    'Повернути або обміняти товар можна протягом 14 днів після отримання. Річ має бути в оригінальному стані, з бирками.\n\n' +
    `Оформити повернення можна у профілі на сайті: ${SITE}/Профіль.dc.html`,
  sizes:
    '📏 Розміри\n\n' +
    'Розмірна сітка є на сторінці кожного товару — кнопка «Розмірна сітка» під вибором розміру.\n\n' +
    `Каталог: ${SITE}/Каталог.dc.html\n\n` +
    'Сумніваєшся з розміром — натисни «Написати менеджеру» і вкажи свій зріст та вагу.',
};

const PROMPT_ORDER = 'Введи номер замовлення і телефон через пробіл\nНаприклад: BP-123456 0501234567';
const PROMPT_MANAGER = 'Напиши своє питання одним повідомленням — менеджер відповість тут же.';

async function call(token, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  return res.json().catch(() => ({}));
}
const send = (chat_id, text, extra) => call(TOKEN, 'sendMessage', { chat_id, text, reply_markup: MENU, disable_web_page_preview: true, ...(extra || {}) });

async function ensureSchema() {
  await sql`CREATE TABLE IF NOT EXISTS support_users (
    chat_id BIGINT PRIMARY KEY, username TEXT DEFAULT '', first_name TEXT DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT now(), last_seen TIMESTAMPTZ DEFAULT now()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS support_msgs (
    owner_msg_id BIGINT PRIMARY KEY, client_chat_id BIGINT NOT NULL, created_at TIMESTAMPTZ DEFAULT now()
  )`;
}

const digits = (s) => String(s || '').replace(/\D/g, '');

async function orderStatus(chatId, text) {
  const no = (text.match(/BP-?\s?(\d+)/i) || [])[1];
  const phone = digits(text.replace(/BP-?\s?\d+/i, ''));
  if (!no || phone.length < 9) {
    await send(chatId, 'Не вдалося розпізнати. ' + PROMPT_ORDER, { reply_markup: { force_reply: true } });
    return;
  }
  await sql`CREATE TABLE IF NOT EXISTS orders (order_no TEXT PRIMARY KEY, phone TEXT DEFAULT '', status TEXT DEFAULT 'processing', ttn TEXT DEFAULT '', delivery TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT now())`;
  const rows = await sql`SELECT order_no, phone, status, ttn FROM orders WHERE order_no = ${'BP-' + no}`;
  const o = rows[0];
  // match on the last 9 digits so 050…, 38050…, +38050… all work
  if (!o || digits(o.phone).slice(-9) !== phone.slice(-9)) {
    await send(chatId, 'Замовлення з таким номером і телефоном не знайдено. Перевір дані або натисни «Написати менеджеру».');
    return;
  }
  const lines = [`Замовлення ${o.order_no}`, `Статус: ${STATUS[o.status] || o.status}`];
  if (o.ttn) lines.push(`ТТН: ${o.ttn}`, `Відстежити: https://novaposhta.ua/tracking/?cargo_number=${encodeURIComponent(o.ttn)}`);
  await send(chatId, lines.join('\n'));
}

async function toManager(msg) {
  if (!OWNER_TOKEN || !OWNER_CHAT) {
    await send(msg.chat.id, 'Менеджер зараз недоступний. Спробуй пізніше.');
    return;
  }
  const who = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') + (msg.from.username ? ` (@${msg.from.username})` : '');
  const r = await call(OWNER_TOKEN, 'sendMessage', {
    chat_id: OWNER_CHAT,
    text: `💬 Питання від клієнта\n${who}\n\n${msg.text || '[не текстове повідомлення]'}\n\n↩️ Відповідай свайпом (Reply) на це повідомлення.`,
  });
  if (r && r.ok) {
    await sql`INSERT INTO support_msgs (owner_msg_id, client_chat_id) VALUES (${r.result.message_id}, ${msg.chat.id}) ON CONFLICT DO NOTHING`;
    await send(msg.chat.id, '✅ Повідомлення передано менеджеру. Відповідь прийде сюди.');
  } else {
    await send(msg.chat.id, '⚠️ Не вдалося надіслати: ' + ((r && r.description) || 'невідома помилка') + '\nTELEGRAM_CHAT_ID=' + (OWNER_CHAT || 'не задано'));
  }
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST' || !TOKEN) return { statusCode: 200, body: 'ok' };
  let update;
  try { update = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 200, body: 'ok' }; }
  const msg = update.message;
  if (!msg || !msg.chat) return { statusCode: 200, body: 'ok' };
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();

  try {
    if (!DB) throw new Error('База даних не підключена');
    await ensureSchema();
    await sql`INSERT INTO support_users (chat_id, username, first_name) VALUES (${chatId}, ${msg.from.username || ''}, ${msg.from.first_name || ''})
      ON CONFLICT (chat_id) DO UPDATE SET username = EXCLUDED.username, first_name = EXCLUDED.first_name, last_seen = now()`;

    const replyTo = msg.reply_to_message && msg.reply_to_message.text;
    if (replyTo && replyTo.includes('номер замовлення і телефон')) { await orderStatus(chatId, text); return { statusCode: 200, body: 'ok' }; }
    if (replyTo && replyTo.includes('Напиши своє питання')) { await toManager(msg); return { statusCode: 200, body: 'ok' }; }

    if (/^\/start/i.test(text) || /^\/menu/i.test(text)) {
      if (/^\/start\s+subscribe/i.test(text)) {
        await send(chatId, `🔔 Готово${msg.from.first_name ? ', ' + msg.from.first_name : ''}! Ти підписаний на новини Blur Project® — сюди приходитимуть анонси дропів і новинки.\n\nА ще тут можна запитати про доставку, оплату, розміри або статус замовлення 👇`);
      } else {
        await send(chatId, `Привіт${msg.from.first_name ? ', ' + msg.from.first_name : ''}! Це підтримка Blur Project®.\n\nОбери, що тебе цікавить 👇`);
      }
    } else if (text === BTN.order || /^\/order/i.test(text)) {
      await send(chatId, PROMPT_ORDER, { reply_markup: { force_reply: true } });
    } else if (text === BTN.delivery) {
      await send(chatId, ANSWERS.delivery);
    } else if (text === BTN.payment) {
      await send(chatId, ANSWERS.payment);
    } else if (text === BTN.returns) {
      await send(chatId, ANSWERS.returns);
    } else if (text === BTN.sizes) {
      await send(chatId, ANSWERS.sizes);
    } else if (text === BTN.manager) {
      await send(chatId, PROMPT_MANAGER, { reply_markup: { force_reply: true } });
    } else if (/BP-?\s?\d+/i.test(text)) {
      await orderStatus(chatId, text);
    } else if (text) {
      // anything typed freely goes straight to the manager
      await toManager(msg);
    }
  } catch (e) {
    await send(chatId, 'Сталася помилка. Спробуй ще раз або напиши пізніше.').catch(() => {});
  }
  return { statusCode: 200, body: 'ok' };
};
