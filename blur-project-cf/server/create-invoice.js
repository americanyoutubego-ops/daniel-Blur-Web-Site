// Creates a Monobank Acquiring invoice and returns the hosted checkout URL
// (card, Apple Pay, Google Pay are all offered on that page by Mono itself).
// Requires the MONOBANK_TOKEN environment variable set in Netlify site settings.
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };

  const token = process.env.MONOBANK_TOKEN;
  if (!token) return { statusCode: 500, body: JSON.stringify({ error: 'MONOBANK_TOKEN not set' }) };

  let payload;
  try { payload = JSON.parse(event.body || '{}'); } catch (e) { return { statusCode: 400, body: JSON.stringify({ error: 'Bad JSON' }) }; }
  const { amount, orderNo, description } = payload;
  if (!amount || amount <= 0 || !orderNo) {
    return { statusCode: 400, body: JSON.stringify({ error: 'amount and orderNo required' }) };
  }

  const origin = 'https://' + (event.headers.host || '');
  const redirectUrl = origin + encodeURI('/Оформлення.dc.html') + '?order=' + encodeURIComponent(orderNo);

  try {
    const res = await fetch('https://api.monobank.ua/api/merchant/invoice/create', {
      method: 'POST',
      headers: { 'X-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: Math.round(Number(amount) * 100), // kopecks
        ccy: 980, // UAH
        merchantPaymInfo: { reference: orderNo, destination: description || ('Замовлення ' + orderNo) },
        redirectUrl,
        validity: 3600,
        paymentType: 'debit',
      }),
    });
    const data = await res.json();
    if (!res.ok) return { statusCode: res.status, body: JSON.stringify(data) };
    return { statusCode: 200, body: JSON.stringify({ invoiceId: data.invoiceId, pageUrl: data.pageUrl }) };
  } catch (e) {
    return { statusCode: 500, body: JSON.stringify({ error: String((e && e.message) || e) }) };
  }
};
