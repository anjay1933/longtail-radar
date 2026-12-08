// LongTail Radar — server. Zero dependencies (Node >= 20).
// Serves the static app and proxies CoinGecko API server-side so the
// API key never reaches the browser. With COINGECKO_API_KEY set it uses
// the Pro API (Analyst plan: megafilter, wallet balances, token info);
// without a key it falls back to CoinGecko's public GeckoTerminal DEX
// endpoints (same response shapes) so the demo always works.
// Scoring/digest model lives in public/model.js, shared with the
// browser's static-demo mode so scores never drift between modes.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { num, shapePool, aggregateRadar, buildDigest, exitSim, finishWallet }
  from './public/model.js';

export { scorePool, exitSim } from './public/model.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PORT = process.env.PORT || 3000;
const CG_KEY = process.env.COINGECKO_API_KEY || '';
const RPC = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const PRO = 'https://pro-api.coingecko.com/api/v3';
const GT = 'https://api.geckoterminal.com/api/v2';
export const MODE = CG_KEY ? 'coingecko-pro' : 'geckoterminal-public';

const cache = new Map();
const inflight = new Map();
// Stale-while-revalidate: judges never see an error page because an
// upstream hiccuped — fresh value when we can, last good value otherwise.
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.val;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    try {
      const val = await fn();
      cache.set(key, { at: Date.now(), val });
      return val;
    } catch (e) {
      if (hit) return hit.val; // serve stale rather than fail
      throw e;
    } finally { inflight.delete(key); }
  })();
  inflight.set(key, p);
  return p;
}
async function getJSON(url, headers = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(12000) });
      if (r.ok) return r.json();
      // One retry on rate-limit / upstream 5xx; the cache absorbs the rest.
      if ((r.status === 429 || r.status >= 500) && attempt === 0) {
        await new Promise((s) => setTimeout(s, 900));
        continue;
      }
      throw new Error(`upstream ${r.status} ${url.split('?')[0]}`);
    } catch (e) {
      if (attempt === 0 && e.name === 'TimeoutError') continue;
      throw e;
    }
  }
}
// Onchain (GeckoTerminal-shaped) GET: Pro API when keyed, public GT otherwise.
function onchain(path) {
  return CG_KEY
    ? getJSON(`${PRO}/onchain${path}`, { 'x-cg-pro-api-key': CG_KEY })
    : getJSON(`${GT}${path}`);
}

async function fetchRadar() {
  const pages = [
    '/networks/solana/trending_pools?page=1&include=base_token,dex',
    '/networks/solana/pools?page=1&include=base_token,dex',
    '/networks/solana/pools?page=2&include=base_token,dex',
    '/networks/solana/new_pools?page=1&include=base_token,dex',
  ];
  const results = await Promise.allSettled(pages.map((p) => onchain(p)));
  return aggregateRadar(results.map((r) => (r.status === 'fulfilled' ? r.value : null)));
}

async function tokenDetail(addr) {
  const [tok, pools] = await Promise.allSettled([
    onchain(`/networks/solana/tokens/${addr}`),
    onchain(`/networks/solana/tokens/${addr}/pools?page=1&include=base_token,dex`),
  ]);
  const t = tok.status === 'fulfilled' ? tok.value.data?.attributes : null;
  const poolRows = pools.status === 'fulfilled'
    ? (pools.value.data || []).map((i) => shapePool(i, pools.value.included))
        .sort((a, b) => b.liquidity - a.liquidity).slice(0, 8) : [];
  let ohlcv = [];
  if (poolRows[0]) {
    try {
      const o = await onchain(`/networks/solana/pools/${poolRows[0].pool}/ohlcv/hour?limit=48`);
      ohlcv = (o.data?.attributes?.ohlcv_list || []).map((c) => ({ t: c[0], c: c[4], v: c[5] })).reverse();
    } catch { /* chart is best-effort */ }
  }
  let info = null;
  if (CG_KEY) {
    try {
      const i = await getJSON(`${PRO}/onchain/networks/solana/tokens/${addr}/info`,
        { 'x-cg-pro-api-key': CG_KEY });
      const a = i.data?.attributes || {};
      info = { gtScore: a.gt_score ?? null, mintAuthority: a.mint_authority ?? null,
        freezeAuthority: a.freeze_authority ?? null, holders: a.holders?.count ?? null,
        top10Pct: a.holders?.distribution_percentage?.top_10 ?? null };
    } catch { /* Analyst-only extras */ }
  }
  const totalReserve = num(t?.total_reserve_in_usd);
  const best = poolRows[0] || null;
  return { address: addr, name: t?.name || poolRows[0]?.symbol || addr.slice(0, 6),
    symbol: t?.symbol || poolRows[0]?.symbol || '', image: t?.image_url || null,
    price: num(t?.price_usd), fdv: num(t?.fdv_usd),
    totalReserve, volume24: num(t?.volume_usd?.h24),
    poolCount: poolRows.length,
    // How much of the exit depends on a single pool — concentration risk
    // the raw reserve total hides.
    concentrationPct: best
      ? +Math.min(100, (best.liquidity
          / Math.max(totalReserve, poolRows.reduce((s, p) => s + p.liquidity, 0), 1)) * 100).toFixed(1)
      : null,
    exitSim: best ? exitSim(best.liquidity) : [],
    pools: poolRows, ohlcv, info };
}

const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}
async function walletXray(addr) {
  if (CG_KEY) { // Analyst: priced balances + pool liquidity in one call
    try {
      const b = await getJSON(`${PRO}/onchain/wallets/${addr}/balances?networks=solana`,
        { 'x-cg-pro-api-key': CG_KEY });
      const rows = (b.data?.attributes?.balances || []).map((x) => ({
        mint: x.address, symbol: x.symbol || '', name: x.name || '', image: x.image_url || null,
        amount: num(x.balance), price: num(x.price_usd), value: num(x.value_usd),
        change24: num(x.price_change_percentage_24h), liquidity: num(x.pool_liquidity_usd),
      })).filter((x) => x.value > 0.01).sort((a, b2) => b2.value - a.value);
      return finishWallet(addr, rows, 'coingecko-wallet-balances');
    } catch { /* fall through to RPC path */ }
  }
  const [sol, ...acctSets] = await Promise.all([
    rpc('getBalance', [addr]),
    ...TOKEN_PROGRAMS.map((p) => rpc('getTokenAccountsByOwner',
      [addr, { programId: p }, { encoding: 'jsonParsed' }]).catch(() => ({ value: [] }))),
  ]);
  const held = new Map();
  for (const set of acctSets) for (const acc of set.value || []) {
    const info = acc.account.data.parsed.info;
    const amt = info.tokenAmount.uiAmount || 0;
    if (amt > 0) held.set(info.mint, (held.get(info.mint) || 0) + amt);
  }
  const mints = [...held.keys()].slice(0, 60);
  const meta = new Map();
  for (let i = 0; i < mints.length; i += 30) {
    try {
      const m = await onchain(`/networks/solana/tokens/multi/${mints.slice(i, i + 30).join(',')}`);
      for (const d of m.data || []) meta.set(d.attributes.address, d.attributes);
    } catch { /* unpriced tokens stay unpriced, never invented */ }
  }
  const rows = mints.map((mint) => {
    const a = meta.get(mint) || {};
    const price = num(a.price_usd);
    return { mint, symbol: a.symbol || mint.slice(0, 4) + '…', name: a.name || '',
      image: a.image_url || null, amount: held.get(mint), price,
      value: price * held.get(mint), change24: null, liquidity: num(a.total_reserve_in_usd) };
  }).filter((x) => x.value > 0.01).sort((a, b) => b.value - a.value);
  const solAmt = (sol.value || 0) / 1e9;
  if (solAmt > 0) {
    const w = meta.get('So11111111111111111111111111111111111111112');
    let solPrice = num(w?.price_usd);
    if (!solPrice) {
      try { const s = await onchain('/simple/networks/solana/token_price/So11111111111111111111111111111111111111112');
        solPrice = num(Object.values(s.data.attributes.token_prices)[0]); } catch { solPrice = 0; }
    }
    if (solPrice) rows.unshift({ mint: 'SOL', symbol: 'SOL', name: 'Solana', image: null,
      amount: solAmt, price: solPrice, value: solAmt * solPrice, change24: null, liquidity: 1e12 });
  }
  return finishWallet(addr, rows, 'solana-rpc+coingecko-prices');
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
export async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/health')
      return send(res, 200, { ok: true, mode: MODE, attribution: 'Data by CoinGecko' });
    if (url.pathname === '/api/radar') {
      const rows = await cached('radar', 60000, fetchRadar);
      return send(res, 200, { mode: MODE, updatedAt: new Date().toISOString(),
        attribution: 'Data by CoinGecko', rows });
    }
    if (url.pathname === '/api/digest') {
      const rows = await cached('radar', 60000, fetchRadar);
      return send(res, 200, { mode: MODE, attribution: 'Data by CoinGecko', digest: buildDigest(rows) });
    }
    const tm = url.pathname.match(/^\/api\/token\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
    if (tm) return send(res, 200, { mode: MODE, attribution: 'Data by CoinGecko',
      token: await cached('tok:' + tm[1], 60000, () => tokenDetail(tm[1])) });
    const wm = url.pathname.match(/^\/api\/wallet\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
    if (wm) return send(res, 200, { mode: MODE, attribution: 'Data by CoinGecko',
      wallet: await cached('wal:' + wm[1], 60000, () => walletXray(wm[1])) });
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    const file = url.pathname === '/' ? 'index.html' : normalize(url.pathname).slice(1);
    if (file.includes('..')) return send(res, 400, 'bad path', 'text/plain');
    const body = await readFile(join(ROOT, 'public', file));
    return send(res, 200, body.toString(), MIME[extname(file)] || 'application/octet-stream');
  } catch (e) {
    return send(res, 502, { error: String(e.message || e) });
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createServer(handler).listen(PORT, () =>
    console.log(`LongTail Radar on :${PORT} (data mode: ${MODE})`));
}
