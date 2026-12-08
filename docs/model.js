// LongTail Radar — shared model. Pure functions used by BOTH the Node
// server (server.mjs, CoinGecko Pro proxy mode) and the browser
// (static-demo mode: direct CoinGecko/GeckoTerminal public data).
// One source of truth so scores never drift between modes.
export const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------- Exit Score model (ours, not a CoinGecko field) ----------
// Paper liquidity vs exit liquidity: can you actually get out?
export function scorePool(p) {
  const liq = num(p.reserve_in_usd), vol = num(p.volume_usd?.h24);
  const fdv = num(p.fdv_usd), tx = p.transactions?.h24 || {};
  const buyers = tx.buyers || 0, sellers = tx.sellers || 0;
  const unique = tx.unique_traders || buyers + sellers;
  const churn = liq > 0 ? vol / liq : 0;
  const ageH = p.pool_created_at ? (Date.now() - Date.parse(p.pool_created_at)) / 3.6e6 : 9999;
  const depth = clamp(((Math.log10(Math.max(liq, 1)) - 3) / 3) * 100, 0, 100); // $1k→0, $1M→100
  const churnScore = churn <= 0 ? 20 : churn < 0.2 ? 45 + churn * 100
    : churn <= 3 ? 100 - Math.abs(Math.log10(churn)) * 18
    : clamp(100 - (Math.log10(churn / 3) + 0.48) * 85, 0, 100);
  const breadth = clamp((Math.log10(Math.max(unique, 1)) / 3.3) * 100, 0, 100); // ~2000 traders→100
  const pressure = buyers + sellers > 0 ? (buyers / (buyers + sellers)) * 100 : 50;
  const age = clamp((Math.log10(Math.max(ageH, 1)) / 2.6) * 100, 0, 100); // ~16d→100
  const leverage = liq > 0 && fdv > 0 ? fdv / liq : 0;
  const levPenalty = leverage > 20 ? clamp((Math.log10(leverage / 20)) * 22, 0, 26) : 0;
  let score = Math.round(clamp(
    depth * 0.34 + churnScore * 0.24 + breadth * 0.18 + pressure * 0.10 + age * 0.14 - levPenalty, 0, 100));
  if (liq < 50000) score = Math.min(score, 69); // Deep needs real depth, breadth alone can't fake it
  else if (liq < 150000) score = Math.min(score, 74);
  const flags = [];
  if (churn > 8) flags.push('PAPER_LIQUIDITY');
  if (pressure < 38 && buyers + sellers > 50) flags.push('SELL_PRESSURE');
  if (ageH < 24) flags.push('NEW_POOL');
  if (leverage > 50) flags.push('FDV_LEVERAGE');
  if (unique < 40 && vol > 50000) flags.push('LOW_BREADTH');
  if (liq < 10000) flags.push('THIN_RESERVES');
  const klass = score >= 75 ? 'Deep' : score >= 55 ? 'Tradable' : score >= 35 ? 'Thin' : 'Trap';
  return { score, klass, flags, churn: +churn.toFixed(2), leverage: +leverage.toFixed(1),
    parts: { depth: Math.round(depth), churn: Math.round(churnScore), breadth: Math.round(breadth),
      pressure: Math.round(pressure), age: Math.round(age), levPenalty: Math.round(levPenalty) } };
}

// Exit simulator (our estimate, labelled as such): constant-product
// approximation on the best pool. Quote side ≈ half of reserve_in_usd;
// selling $X at spot returns X / (1 + X/quote). Ignores pool fees and
// concentrated-liquidity ranges, so treat as a floor on slippage.
export function exitSim(liquidityUsd, sizes = [100, 500, 1000, 5000]) {
  const quote = liquidityUsd / 2;
  return sizes.map((usd) => {
    const received = quote > 0 ? usd / (1 + usd / quote) : 0;
    return { sellUsd: usd, receivedUsd: +received.toFixed(2),
      slippagePct: usd ? +(((usd - received) / usd) * 100).toFixed(2) : 0 };
  });
}

export function shapePool(item, included) {
  const a = item.attributes, rel = item.relationships || {};
  const inc = (type, id) => included?.find((i) => i.type === type && i.id === id)?.attributes;
  const base = inc('token', rel.base_token?.data?.id) || {};
  const dex = inc('dex', rel.dex?.data?.id) || {};
  const s = scorePool(a);
  return {
    pool: a.address, name: a.name, dex: dex.name || rel.dex?.data?.id?.replace(/^solana_/, '') || '',
    symbol: base.symbol || (a.name || '').split('/')[0].trim(),
    token: base.address || rel.base_token?.data?.id?.replace(/^solana_/, '') || '',
    image: base.image_url || null,
    price: num(a.base_token_price_usd), liquidity: num(a.reserve_in_usd),
    volume24: num(a.volume_usd?.h24), fdv: num(a.fdv_usd), mcap: num(a.market_cap_usd),
    change: { m5: num(a.price_change_percentage?.m5), h1: num(a.price_change_percentage?.h1),
      h6: num(a.price_change_percentage?.h6), h24: num(a.price_change_percentage?.h24) },
    tx24: a.transactions?.h24 || {}, createdAt: a.pool_created_at, ...s,
  };
}

export const MAJORS = new Set(['SOL', 'WSOL', 'USDC', 'USDT', 'USD1', 'USDS', 'PYUSD', 'DAI', 'WBTC', 'BTC',
  'ETH', 'WETH', 'JITOSOL', 'MSOL', 'BSOL', 'JUPSOL', 'INF', 'CBBTC', 'XAUT', 'PAXG']);

// Pure aggregation: raw pool-list responses -> radar rows (best pool/token).
export function aggregateRadar(pageResults) {
  const byPool = new Map();
  for (const value of pageResults) {
    if (!value) continue;
    for (const item of value.data || []) {
      const shaped = shapePool(item, value.included);
      // Long tail only: majors/stablecoins/wrapped assets are not the subject.
      if (shaped.liquidity < 1000 || !shaped.token || MAJORS.has(shaped.symbol.toUpperCase())
        || shaped.fdv > 5e8) continue;
      const prev = byPool.get(shaped.token);
      if (!prev || shaped.liquidity > prev.liquidity) byPool.set(shaped.token, shaped);
    }
  }
  const rows = [...byPool.values()].sort((a, b) => b.volume24 - a.volume24);
  if (!rows.length) throw new Error('no pool data upstream');
  return rows;
}

export function buildDigest(rows) {
  const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
  const byClass = { Deep: 0, Tradable: 0, Thin: 0, Trap: 0 };
  rows.forEach((r) => byClass[r.klass]++);
  const movers = rows.filter((r) => r.liquidity > 50000)
    .sort((a, b) => Math.abs(b.change.h24) - Math.abs(a.change.h24)).slice(0, 5);
  const traps = rows.filter((r) => r.flags.includes('PAPER_LIQUIDITY'))
    .sort((a, b) => b.churn - a.churn).slice(0, 5);
  const breadth = [...rows].sort((a, b) => (b.tx24.unique_traders || 0) - (a.tx24.unique_traders || 0)).slice(0, 5);
  const fresh = rows.filter((r) => r.flags.includes('NEW_POOL') && r.liquidity > 20000)
    .sort((a, b) => b.score - a.score).slice(0, 5);
  const deep = rows.filter((r) => r.klass === 'Deep').sort((a, b) => b.score - a.score).slice(0, 5);
  const totalVol = rows.reduce((s, r) => s + r.volume24, 0);
  const thinVol = rows.filter((r) => r.klass === 'Thin' || r.klass === 'Trap')
    .reduce((s, r) => s + r.volume24, 0);
  // Crowd where the exit is thin: many traders, weak reserves — the
  // mismatch a raw trending list never shows.
  const crowdTrap = rows.filter((r) => (r.klass === 'Thin' || r.klass === 'Trap')
    && (r.tx24.unique_traders || 0) >= 300)
    .sort((a, b) => (b.tx24.unique_traders || 0) - (a.tx24.unique_traders || 0)).slice(0, 5);
  return {
    generatedAt: new Date().toISOString(), universe: rows.length, byClass,
    medianChurn: +median(rows.map((r) => r.churn)).toFixed(2),
    medianLiquidity: Math.round(median(rows.map((r) => r.liquidity))),
    trapShare: rows.length ? Math.round(((byClass.Thin + byClass.Trap) / rows.length) * 100) : 0,
    // Share of today's volume that printed on Thin/Trap reserves.
    thinVolumeShare: totalVol ? Math.round((thinVol / totalVol) * 100) : 0,
    totalVolume: Math.round(totalVol),
    movers, traps, breadth, fresh, deep, crowdTrap,
  };
}

export function finishWallet(addr, rows, source) {
  const total = rows.reduce((s, r) => s + r.value, 0);
  for (const r of rows) {
    r.share = total ? +(r.value / total * 100).toFixed(2) : 0;
    r.klass = r.liquidity >= 500000 ? 'Deep' : r.liquidity >= 100000 ? 'Tradable'
      : r.liquidity >= 20000 ? 'Thin' : 'Trap';
    // Estimated cost of exiting the whole position at once (our model).
    r.exitSlippagePct = r.liquidity >= 1e12 ? 0
      : exitSim(r.liquidity, [r.value])[0].slippagePct;
  }
  const atRisk = rows.filter((r) => r.klass === 'Thin' || r.klass === 'Trap')
    .reduce((s, r) => s + r.value, 0);
  const worst = rows.filter((r) => r.klass === 'Thin' || r.klass === 'Trap')
    .sort((a, b) => b.value - a.value)[0] || null;
  return { address: addr, source, totalValue: +total.toFixed(2),
    atRiskValue: +atRisk.toFixed(2), atRiskShare: total ? +(atRisk / total * 100).toFixed(1) : 0,
    worstHolding: worst ? { symbol: worst.symbol, value: +worst.value.toFixed(2),
      klass: worst.klass, liquidity: worst.liquidity,
      exitSlippagePct: worst.exitSlippagePct } : null,
    holdings: rows.slice(0, 30) };
}
