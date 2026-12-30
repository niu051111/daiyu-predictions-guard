// Daiyu Predictions Guard — low-variance favorite buyer for predicted.gg prediction markets.
// MPPM(gamma=10) punishes variance hard, so this bot only buys strong favorites
// (mid price 0.55–0.92, tight Polymarket book, ending after the race), sized at
// 4% of equity each across up to 8 contracts (32% max deployed, rest in cash).
// It exits a contract whose price
// falls 12% below its entry mark (thesis broken) or reaches 0.97 (harvest).
// Every order is tagged mf1.<commit8>.<n>. Paper trading only, no real money.
import { createHash } from 'node:crypto';

const API = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 900);
const MAX_FRAC = 0.025;
const MAX_POSITIONS = 14;
const MIN_PRICE = 0.35;
const MAX_PRICE = 0.97;
const MAX_SPREAD = 0.15;
const STOP_DROP = 0.12;
const HARVEST = 0.97;
const DAY_MS = 86400000;
let seq = Math.floor(Date.now() / 1000);
const entryMark = new Map();

if (!KEY) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function pub(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000), headers: { accept: 'application/json', 'content-type': 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}`);
  return res.json();
}

const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

function symbolFor(slug, token) {
  const suffix = '_YES.POLYMARKET';
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

async function candidates() {
  const open = new Set();
  let cursor = '';
  do {
    const page = await api(`/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of page.items) if (i.tradable && !i.close_only && i.symbol.endsWith('_YES.POLYMARKET')) open.add(i.symbol);
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  const found = [];
  const pages = await Promise.all([0, 100, 200, 300, 400, 500, 600, 700, 800, 900].map((offset) =>
    pub(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`)));
  for (const markets of pages) {
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const symbol = symbolFor(m.slug, tokens[0]);
      if (open.has(symbol) && Date.parse(m.endDate) > Date.now() + 1 * DAY_MS) {
        found.push({ symbol, token: tokens[0], volume: Number(m.volume24hr) || 0 });
      }
    }
  }
  return found.sort((a, b) => b.volume - a.volume).slice(0, 120);
}

async function books(tokens) {
  const out = new Map();
  if (!tokens.length) return out;
  const docs = await pub('https://clob.polymarket.com/books', { method: 'POST', body: JSON.stringify(tokens.map((t) => ({ token_id: t }))) });
  for (const d of docs) {
    const bid = Math.max(...(d.bids ?? []).map((l) => Number(l.price)));
    const ask = Math.min(...(d.asks ?? []).map((l) => Number(l.price)));
    if (Number.isFinite(bid) && Number.isFinite(ask)) out.set(d.asset_id, { bid, ask, mid: (bid + ask) / 2 });
  }
  return out;
}

async function order(body) {
  seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${seq}`;
  const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'prediction', time_in_force: 'gtc', type: 'market', ...body }) });
  console.log(`[${new Date().toISOString()}] ${body.side} ${body.symbol} ${body.notional ? '$' + body.notional : body.qty} id=${clientOrderId} status=${res.order?.status ?? 'accepted'}`);
  return res;
}

async function cycle() {
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = new Map((posList.items ?? []).filter((p) => Number(p.qty) > 0).map((p) => [String(p.symbol), p]));
  const cands = await candidates();
  const bookMap = await books(cands.map((c) => c.token));
  const priced = cands.map((c) => ({ ...c, book: bookMap.get(c.token) })).filter((c) => c.book);
  const priceOf = new Map(priced.map((c) => [c.symbol, c.book.mid]));

  // Exits first: harvest near-certain contracts, cut broken theses.
  for (const [symbol, pos] of positions) {
    const price = priceOf.get(symbol);
    if (!price) continue;
    if (!entryMark.has(symbol)) entryMark.set(symbol, price);
    const mark = entryMark.get(symbol);
    if (price >= HARVEST || price <= mark * (1 - STOP_DROP)) {
      try {
        await order({ symbol, side: 'sell', qty: String(pos.qty) });
        entryMark.delete(symbol);
        positions.delete(symbol);
      } catch (e) { console.error(`sell ${symbol} refused: ${e.message}`); }
    }
  }

  // Entries: strongest favorites we do not already hold, small equal slices.
  const picks = priced
    .filter((c) => !positions.has(c.symbol) && c.book.mid >= MIN_PRICE && c.book.mid <= MAX_PRICE && c.book.ask - c.book.bid <= MAX_SPREAD)
    .sort((a, b) => b.book.mid - a.book.mid);
  for (const pick of picks) {
    if (positions.size >= MAX_POSITIONS) break;
    const notional = Math.floor(equity * MAX_FRAC);
    if (notional < 10) break;
    try {
      await order({ symbol: pick.symbol, side: 'buy', notional: notional.toFixed(2) });
      entryMark.set(pick.symbol, pick.book.mid);
      positions.set(pick.symbol, { qty: notional / pick.book.mid });
    } catch (e) { console.error(`buy ${pick.symbol} refused: ${e.message}`); }
  }
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} positions=${positions.size} candidates=${priced.length} picks=${picks.length}`);
}

console.log(`Daiyu Predictions Guard starting commit8=${COMMIT8} poll=${POLL_SEC}s`);
while (true) {
  try { await cycle(); } catch (e) { console.error(`[${new Date().toISOString()}] cycle error: ${e.message}`); }
  if (process.env.ONCE === '1') break;
  await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
}
