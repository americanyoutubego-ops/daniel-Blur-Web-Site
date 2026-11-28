// Checks a Monobank invoice's payment status server-side (keeps the token secret).
// Requires the MONOBANK_TOKEN environment variable set in Netlify site settings.
exports.handler = async (event) => {
  const token = process.env.MONOBANK_TOKEN;
  if (!token) return { statusCode: 500, body: JSON.stringify({ error: 'MONOBANK_TOKEN not set' }) };

  const invoiceId = (event.queryStringParameters || {}).invoiceId;
  if (!invoiceId) return { statusCode: 400, body: JSON.stringify({ error: 'invoiceId required' }) };

  try {
    const res = await fetch('https://api.monobank.ua/api/merchant/invoice/status?invoiceId=' + encodeURIComponent(invoiceId), {
      headers: { 'X-Token': token },
    });
    const data = await res.json();
    return { statusCode: res.ok ? 200 : res.status, body: JSON.stringify(data) };
  } catch (e) {
    return { statusCode: 500, body: JSON.stringify({ error: String((e && e.message) || e) }) };
  }
};
