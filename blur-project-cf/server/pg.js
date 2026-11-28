// Cloudflare D1 adapter that keeps the `sql\`...\`` tagged-template API the handlers were written with.
// Translates the few Postgres-only bits (now(), interval, ::casts, GREATEST, SERIAL, IF NOT EXISTS columns)
// and normalises results (JSON columns -> objects, timestamps -> Date).
const { AsyncLocalStorage } = require('node:async_hooks');
const als = new AsyncLocalStorage();

const JSON_MARK = Symbol('json');

function translate(q) {
  return q
    .replace(/\bSERIAL\s+PRIMARY\s+KEY/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
    .replace(/now\(\)\s*-\s*interval\s*'(\d+)\s*([a-z]+?)s?'/gi, (m, n, u) => `datetime('now','-${n} ${u}s')`)
    .replace(/now\(\)/gi, 'CURRENT_TIMESTAMP')
    .replace(/::\s*[a-z_]+(\[\])?/gi, '')
    .replace(/\bGREATEST\(/gi, 'MAX(')
    .replace(/\bLEAST\(/gi, 'MIN(')
    .replace(/ADD COLUMN IF NOT EXISTS/gi, 'ADD COLUMN');
}

function toDb(v) {
  if (v === undefined) return null;
  if (v && v[JSON_MARK]) return JSON.stringify(v.value);
  if (v instanceof Date) return v.toISOString().replace('T', ' ').slice(0, 19);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  return v;
}

const TS = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;
function fromDb(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === 'string') {
      if (TS.test(v)) { out[k] = new Date(v.replace(' ', 'T') + 'Z'); continue; }
      const c = v.charAt(0);
      if (c === '[' || c === '{') { try { out[k] = JSON.parse(v); continue; } catch (e) {} }
    }
    out[k] = v;
  }
  return out;
}

function env() {
  const s = als.getStore();
  if (!s) throw new Error('No request context');
  return s.env;
}

function db() {
  const d = env().DB;
  if (!d) throw new Error('Database not configured (D1 binding DB missing)');
  return d;
}

async function query(strings, values) {
  let q = '';
  strings.forEach((s, i) => { q += s; if (i < values.length) q += '?'; });
  q = translate(q);
  const stmt = db().prepare(q).bind(...values.map(toDb));
  if (/^\s*(CREATE|ALTER|DROP)\b/i.test(q)) {
    try { await stmt.run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    return [];
  }
  const r = await stmt.all();
  return (r.results || []).map(fromDb);
}

function factory() {
  const f = (strings, ...values) => query(strings, values);
  f.json = (value) => ({ [JSON_MARK]: true, value });
  f.end = async () => {};
  return f;
}

factory.run = (cfEnv, fn) => als.run({ env: cfEnv }, fn);
factory.env = env;
factory.toDb = toDb;
module.exports = factory;
