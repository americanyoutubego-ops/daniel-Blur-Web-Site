# Blur Project — деплой на Cloudflare

Усе на Cloudflare: сайт (Pages), база (D1), фото (R2), оплата й боти. База стартує порожня, товари додаєш через бота або адмінку.

## 1. Сховище фото R2
Storage & databases → R2 Object Storage → Create bucket → `blur-images` → Create bucket.

## 2. GitHub
1. github.com → New repository → `blur-project-cf` → Create repository.
2. uploading an existing file → перетягни ВМІСТ папки `cloudflare`: `public`, `functions`, `server`, `package.json` → Commit changes.

## 3. Проєкт Pages
Compute → Workers & Pages → Create → Pages → Connect to Git → `blur-project-cf`.
- Framework preset: None
- Build command: порожньо
- Build output directory: `public`
→ Save and Deploy.

## 4. Settings
- Runtime → Compatibility flags: `nodejs_compat`; Compatibility date: `2025-09-01` або новіша.
- Bindings → Add: D1 database, ім'я `DB` → `blur-db`; R2 bucket, ім'я `IMAGES` → `blur-images`.
- Variables and Secrets → Add (Secret):
  - `TELEGRAM_BOT_TOKEN` = `9075904626:AAGODpSjkUvaYeczgEh3wJfqRO63rWxqZC8`
  - `TELEGRAM_CHAT_ID` — твій chat ID (дізнатись: @userinfobot)
  - `SUPPORT_BOT_TOKEN` — токен бота підтримки
  - `MONOBANK_TOKEN` — токен Monobank
  - `ADMIN_PASSWORD` — пароль до адмінки
- Deployments → … → Retry deployment.

## 5. Боти
1. Відкрий нового бота в Telegram → Start.
2. Відкрий у браузері:
```
https://api.telegram.org/bot9075904626:AAGODpSjkUvaYeczgEh3wJfqRO63rWxqZC8/setWebhook?url=https://АДРЕСА.pages.dev/api/telegram-webhook
https://api.telegram.org/botТОКЕН_ПІДТРИМКИ/setWebhook?url=https://АДРЕСА.pages.dev/api/support-bot
```
Обидва → `"ok":true`.

## 6. Перевірка
- Бот: /start → меню → ➕ Додати товар → товар з'являється в каталозі.
- Тестове замовлення → приходить у бот, у 📦 Залишки мінус 1.
- Реєстрація на сайті, вхід.
- Адмінка: `АДРЕСА.pages.dev/Адмін.dc.html`.

## 7. Домен
Custom domains → Add → твій домен → повтори крок 5 з доменом.
