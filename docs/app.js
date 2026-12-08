import { num, shapePool, aggregateRadar, buildDigest, exitSim, finishWallet } from './model.js';
const $ = (s) => document.querySelector(s);
const fmt$ = (n) => n >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? '$' + (n / 1e6).toFixed(2) + 'M'
  : n >= 1e3 ? '$' + (n / 1e3).toFixed(1) + 'k' : '$' + n.toFixed(2);
const SUB = '₀₁₂₃₄₅₆₇₈₉';
const fmtP = (n) => {
  if (!n || n <= 0) return '$0';
  if (n >= 1) return '$' + n.toLocaleString(undefined, { maximumFractionDigits: 4 });
  if (n >= 0.0001) return '$' + n.toPrecision(3);
  // Tiny prices DexScreener-style: $0.0₈153 instead of $1.53e-9.
  const zeros = Math.ceil(-Math.log10(n)) - 1;
  const sig = (n * 10 ** (zeros + 1)).toFixed(2).replace('.', '').slice(0, 3);
  return '$0.0' + String(zeros).split('').map((d) => SUB[+d]).join('') + sig;
};
const pct = (n) => `<span class="${n >= 0 ? 'pos' : 'neg'}">${n >= 0 ? '+' : ''}${n.toFixed(1)}%</span>`;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const scoreColor = (s) => s >= 75 ? '#34d399' : s >= 55 ? '#2dd4bf' : s >= 35 ? '#fbbf24' : '#f87171';
let ROWS = [], DIGEST = null, klassFilter = '';

async function api(path) {
  const r = await fetch(path); const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}
// Static-demo mode: when there is no server (e.g. GitHub Pages), talk to
// CoinGecko's public GeckoTerminal endpoints + Solana RPC directly from
// the browser. Same shared model (model.js), no API key anywhere.
const GT = 'https://api.geckoterminal.com/api/v2';
const RPC = 'https://api.mainnet-beta.solana.com';
let STATIC = false;
async function gt(path) {
  const r = await fetch(GT + path, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error('upstream ' + r.status);
  return r.json();
}
async function directRadar() {
  const pages = ['/networks/solana/trending_pools?page=1&include=base_token,dex',
    '/networks/solana/pools?page=1&include=base_token,dex',
    '/networks/solana/pools?page=2&include=base_token,dex',
    '/networks/solana/new_pools?page=1&include=base_token,dex'];
  const res = await Promise.allSettled(pages.map(gt));
  return aggregateRadar(res.map((r) => (r.status === 'fulfilled' ? r.value : null)));
}
async function getRadar() {
  if (!STATIC) {
    try { return await api('/api/radar'); }
    catch { STATIC = true; }
  }
  return { mode: 'static-public', rows: await directRadar() };
}
async function getDigest() {
  if (!STATIC) {
    try { return await api('/api/digest'); }
    catch { STATIC = true; }
  }
  return { mode: 'static-public', digest: buildDigest(await directRadar()) };
}
async function getToken(addr) {
  if (!STATIC) {
    try { return await api('/api/token/' + addr); }
    catch { STATIC = true; }
  }
  const [tok, pools] = await Promise.allSettled([
    gt(`/networks/solana/tokens/${addr}`),
    gt(`/networks/solana/tokens/${addr}/pools?page=1&include=base_token,dex`),
  ]);
  const t = tok.status === 'fulfilled' ? tok.value.data?.attributes : null;
  const poolRows = pools.status === 'fulfilled'
    ? (pools.value.data || []).map((i) => shapePool(i, pools.value.included))
        .sort((a, b) => b.liquidity - a.liquidity).slice(0, 8) : [];
  let ohlcv = [];
  if (poolRows[0]) {
    try {
      const o = await gt(`/networks/solana/pools/${poolRows[0].pool}/ohlcv/hour?limit=48`);
      ohlcv = (o.data?.attributes?.ohlcv_list || []).map((c) => ({ t: c[0], c: c[4], v: c[5] })).reverse();
    } catch { /* chart is best-effort */ }
  }
  const totalReserve = num(t?.total_reserve_in_usd);
  const best = poolRows[0] || null;
  return { token: { address: addr, name: t?.name || poolRows[0]?.symbol || addr.slice(0, 6),
    symbol: t?.symbol || poolRows[0]?.symbol || '', image: t?.image_url || null,
    price: num(t?.price_usd), fdv: num(t?.fdv_usd), totalReserve,
    volume24: num(t?.volume_usd?.h24), poolCount: poolRows.length,
    concentrationPct: best ? +Math.min(100, (best.liquidity
      / Math.max(totalReserve, poolRows.reduce((s, p) => s + p.liquidity, 0), 1)) * 100).toFixed(1) : null,
    exitSim: best ? exitSim(best.liquidity) : [], pools: poolRows, ohlcv, info: null } };
}
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}
async function getWallet(addr) {
  if (!STATIC) {
    try { return await api('/api/wallet/' + addr); }
    catch { STATIC = true; }
  }
  const PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
  const [sol, ...sets] = await Promise.all([
    rpc('getBalance', [addr]),
    ...PROGRAMS.map((p) => rpc('getTokenAccountsByOwner',
      [addr, { programId: p }, { encoding: 'jsonParsed' }]).catch(() => ({ value: [] }))),
  ]);
  const held = new Map();
  for (const set of sets) for (const acc of set.value || []) {
    const info = acc.account.data.parsed.info;
    const amt = info.tokenAmount.uiAmount || 0;
    if (amt > 0) held.set(info.mint, (held.get(info.mint) || 0) + amt);
  }
  const mints = [...held.keys()].slice(0, 60);
  const meta = new Map();
  for (let i = 0; i < mints.length; i += 30) {
    try {
      const m = await gt(`/networks/solana/tokens/multi/${mints.slice(i, i + 30).join(',')}`);
      for (const d of m.data || []) meta.set(d.attributes.address, d.attributes);
    } catch { /* unpriced stays unpriced */ }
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
    let solPrice = num(meta.get('So11111111111111111111111111111111111111112')?.price_usd);
    if (!solPrice) {
      try { const s = await gt('/simple/networks/solana/token_price/So11111111111111111111111111111111111111112');
        solPrice = num(Object.values(s.data.attributes.token_prices)[0]); } catch { solPrice = 0; }
    }
    if (solPrice) rows.unshift({ mint: 'SOL', symbol: 'SOL', name: 'Solana', image: null,
      amount: solAmt, price: solPrice, value: solAmt * solPrice, change24: null, liquidity: 1e12 });
  }
  return { wallet: finishWallet(addr, rows, 'solana-rpc+coingecko-prices (static)') };
}
async function loadRadar() {
  $('#rows').innerHTML = '<tr><td colspan="12" class="loading">Scanning Solana pools…</td></tr>';
  try {
    const j = await getRadar(); ROWS = j.rows;
    $('#mode').textContent = j.mode === 'coingecko-pro' ? '● CoinGecko Pro API (Analyst)' : j.mode === 'static-public' ? '● CoinGecko public data (static demo)' : '● CoinGecko / GeckoTerminal public data';
    renderStats(); renderRows();
  } catch (e) { $('#rows').innerHTML = `<tr><td colspan="12" class="loading">Data hiccup: ${esc(e.message)} — hit Refresh.</td></tr>`; }
}
function renderStats() {
  const by = { Deep: 0, Tradable: 0, Thin: 0, Trap: 0 };
  ROWS.forEach((r) => by[r.klass]++);
  const traps = ROWS.filter((r) => r.flags.includes('PAPER_LIQUIDITY')).length;
  $('#stats').innerHTML = [
    [ROWS.length, 'tokens on radar'], [by.Deep + by.Tradable, 'with a real exit (Deep+Tradable)'],
    [by.Thin + by.Trap, 'thin / trap liquidity'], [traps, 'paper-liquidity flags'],
    [fmt$(ROWS.reduce((s, r) => s + r.volume24, 0)), '24h volume scanned'],
  ].map(([v, l]) => `<div class="stat"><b>${v}</b><span>${l}</span></div>`).join('');
}
function renderRows() {
  const q = $('#q').value.trim().toLowerCase(), minLiq = +$('#minLiq').value, sort = $('#sort').value;
  let rows = ROWS.filter((r) => r.liquidity >= minLiq && (!klassFilter || r.klass === klassFilter)
    && (!q || r.symbol.toLowerCase().includes(q) || r.token.toLowerCase() === q));
  const key = { score: 'score', volume24: 'volume24', liquidity: 'liquidity', churn: 'churn' }[sort];
  rows.sort((a, b) => sort === 'change24' ? Math.abs(b.change.h24) - Math.abs(a.change.h24) : b[key] - a[key]);
  $('#rows').innerHTML = rows.slice(0, 80).map((r, i) => `<tr class="row" data-token="${r.token}">
    <td class="muted">${i + 1}</td>
    <td class="tok"><span class="tok">${r.image ? `<img src="${esc(r.image)}" alt="" loading="lazy" onerror="this.remove()">` : ''}
      <span><b>${esc(r.symbol)}</b><small>${esc(r.dex)} · ${r.token.slice(0, 4)}…${r.token.slice(-4)}</small></span></span></td>
    <td>${fmtP(r.price)}</td><td>${pct(r.change.h24)}</td><td>${fmt$(r.liquidity)}</td>
    <td>${fmt$(r.volume24)}</td><td>${r.churn}×</td><td>${(r.tx24.unique_traders || 0).toLocaleString()}</td>
    <td>${r.leverage ? r.leverage + '×' : '—'}</td>
    <td><span class="score">${r.score}<span class="meter"><i style="width:${r.score}%;background:${scoreColor(r.score)}"></i></span></span></td>
    <td><span class="klass ${r.klass}">${r.klass}</span></td>
    <td>${r.flags.map((f) => `<span class="flag">${f.replaceAll('_', ' ')}</span>`).join('') || '<span class="muted">—</span>'}</td></tr>`).join('')
    || '<tr><td colspan="12" class="loading">No tokens match those filters — most Trap pools sit under $50k, try Min liquidity: any.</td></tr>';
  document.querySelectorAll('tr.row').forEach((tr) => tr.onclick = () => openToken(tr.dataset.token));
}
async function openToken(addr) {
  const d = $('#drawer'); d.hidden = false;
  $('#drawerBody').innerHTML = '<p class="loading">Loading token…</p>';
  try {
    const { token: t } = await getToken(addr);
    const best = t.pools[0];
    $('#drawerBody').innerHTML = `
      <h2>${t.image ? `<img src="${esc(t.image)}" width="34" style="border-radius:50%;vertical-align:-8px" onerror="this.remove()">` : ''}
      ${esc(t.symbol)} <small class="muted">${esc(t.name)}</small></h2>
      <p class="muted" style="word-break:break-all">${t.address}</p>
      <div class="kv"><span>Price</span><b>${fmtP(t.price)}</b></div>
      <div class="kv"><span>Total reserves (all pools)</span><b>${fmt$(t.totalReserve)}</b></div>
      ${t.concentrationPct != null ? `<div class="kv"><span>Exit concentration</span><b>${t.concentrationPct}% in 1 of ${t.poolCount} pools</b></div>` : ''}
      <div class="kv"><span>FDV</span><b>${fmt$(t.fdv)}</b></div>
      <div class="kv"><span>Volume 24h</span><b>${fmt$(t.volume24)}</b></div>
      ${best ? `<div class="kv"><span>Exit Score (best pool)</span><b style="color:${scoreColor(best.score)}">${best.score} · ${best.klass}</b></div>
      <div class="kv"><span>Score parts</span><small>depth ${best.parts.depth} · churn ${best.parts.churn} · breadth ${best.parts.breadth} · pressure ${best.parts.pressure} · age ${best.parts.age}${best.parts.levPenalty ? ' · FDV penalty −' + best.parts.levPenalty : ''}</small></div>` : ''}
      ${t.info ? `<div class="kv"><span>GT Score</span><b>${t.info.gtScore ?? '—'}</b></div>
      <div class="kv"><span>Mint / freeze authority</span><b>${t.info.mintAuthority ? '⚠️ active' : 'renounced'} / ${t.info.freezeAuthority ? '⚠️ active' : 'renounced'}</b></div>
      <div class="kv"><span>Holders (top-10 share)</span><b>${t.info.holders ?? '—'} (${t.info.top10Pct ?? '—'}%)</b></div>` : ''}
      ${t.exitSim?.length ? `<h3>🚪 Exit simulator <small class="muted">(estimate, best pool)</small></h3>
      ${t.exitSim.map((s) => `<div class="kv"><span>Sell ${fmt$(s.sellUsd)} at spot</span>
        <span style="text-align:right">receive ≈ <b>${fmt$(s.receivedUsd)}</b>
        <small class="${s.slippagePct > 10 ? 'neg' : s.slippagePct > 3 ? '' : 'pos'}">−${s.slippagePct}% slippage</small></span></div>`).join('')}
      <p class="muted">Constant-product estimate on pool reserves, before fees — a floor on exit cost, not a quote.</p>` : ''}
      <h3>Price, last 48h (hourly)</h3><canvas id="chart" width="860" height="300"></canvas>
      <h3>Top pools</h3>${t.pools.map((p) => `<div class="kv"><span>${esc(p.name)}<br><small class="muted">${esc(p.dex)}</small></span>
        <span style="text-align:right">${fmt$(p.liquidity)} liq · ${p.churn}× churn<br>
        <span class="klass ${p.klass}">${p.score} ${p.klass}</span></span></div>`).join('')}
      <p class="muted">Data by CoinGecko. Exit Score is LongTail Radar's model.</p>`;
    drawChart(t.ohlcv);
  } catch (e) { $('#drawerBody').innerHTML = `<p class="loading">${esc(e.message)}</p>`; }
}
function drawChart(pts) {
  const c = $('#chart'); if (!c || pts.length < 2) return;
  const x = c.getContext('2d'), W = c.width, H = c.height;
  const vals = pts.map((p) => p.c), lo = Math.min(...vals), hi = Math.max(...vals), pad = (hi - lo) * 0.1 || hi * 0.01;
  x.strokeStyle = '#34d399'; x.lineWidth = 3; x.beginPath();
  pts.forEach((p, i) => { const px = i / (pts.length - 1) * (W - 20) + 10;
    const py = H - 14 - (p.c - lo + pad) / (hi - lo + pad * 2) * (H - 28);
    i ? x.lineTo(px, py) : x.moveTo(px, py); });
  x.stroke(); x.lineTo(W - 10, H); x.lineTo(10, H); x.closePath();
  x.fillStyle = 'rgba(52,211,153,.14)'; x.fill();
}
function digestText(d) {
  const line = (r, extra) => `• $${r.symbol} ${extra} (liq ${fmt$(r.liquidity)}, churn ${r.churn}×, score ${r.score}/${r.klass})`;
  return `📡 Solana Long-Tail Digest — ${new Date(d.generatedAt).toUTCString().slice(0, 16)}
${d.trapShare}% of the ${d.universe} tokens on radar sit in Thin/Trap liquidity, and ${d.thinVolumeShare}% of today's ${fmt$(d.totalVolume)} scanned volume printed on those thin reserves. Median pool: ${fmt$(d.medianLiquidity)}, median churn ${d.medianChurn}×.
🚪 Deep exits: ${d.deep.map((r) => '$' + r.symbol + ' (' + r.score + ')').join(', ') || 'none today'}
🧾 Paper liquidity (volume recycling through thin reserves):
${d.traps.map((r) => line(r, r.change.h24.toFixed(1) + '% 24h')).join('\n') || '• none flagged'}
${d.crowdTrap?.length ? `👥 Crowded but thin — hundreds of traders, weak exit:\n${d.crowdTrap.map((r) => line(r, (r.tx24.unique_traders || 0).toLocaleString() + ' traders')).join('\n')}\n` : ''}📈 Biggest movers with real depth:
${d.movers.map((r) => line(r, r.change.h24.toFixed(1) + '% 24h')).join('\n')}
Data by CoinGecko · Exit Score by LongTail Radar`;
}
async function loadDigest() {
  try {
    const j = await getDigest(); DIGEST = j.digest; const d = DIGEST;
    $('#digestMeta').textContent = `Generated ${new Date(d.generatedAt).toLocaleString()} · ${d.universe} Solana tokens · Data by CoinGecko`;
    const list = (rows, extra) => '<ul>' + rows.map((r) => `<li><span><b>$${esc(r.symbol)}</b>
      <span class="klass ${r.klass}">${r.score} ${r.klass}</span><br><small>${extra(r)}</small></span>
      <span style="text-align:right">${fmt$(r.liquidity)}<br><small>liquidity</small></span></li>`).join('') + '</ul>';
    $('#digestBody').innerHTML = `
      <div class="card"><h3>🌊 The state of the long tail</h3>
        <p><b>${d.trapShare}%</b> of today's ${d.universe}-token universe sits in <b>Thin or Trap</b> liquidity —
        positions there are easy to enter and hard to leave. Worse, <b>${d.thinVolumeShare}%</b> of today's
        ${fmt$(d.totalVolume)} scanned volume printed on those thin reserves. Median pool holds
        ${fmt$(d.medianLiquidity)} with ${d.medianChurn}× daily churn.</p>
        <p class="muted">Deep ${d.byClass.Deep} · Tradable ${d.byClass.Tradable} · Thin ${d.byClass.Thin} · Trap ${d.byClass.Trap}</p></div>
      <div class="card"><h3>🚪 Deep exits</h3><p>Highest Exit Scores — depth, breadth and sane churn.</p>
        ${list(d.deep, (r) => `${r.churn}× churn · ${(r.tx24.unique_traders || 0).toLocaleString()} traders`)}</div>
      <div class="card"><h3>🧾 Paper liquidity</h3><p>Volume recycling through thin reserves. The exit is narrower than the chart suggests.</p>
        ${list(d.traps, (r) => `${r.churn}× churn · ${fmt$(r.volume24)} vol on ${fmt$(r.liquidity)}`)}</div>
      <div class="card"><h3>📈 Movers with real depth</h3><p>Biggest 24h moves among pools holding $50k+.</p>
        ${list(d.movers, (r) => `${r.change.h24.toFixed(1)}% 24h · ${r.churn}× churn`)}</div>
      <div class="card"><h3>👥 Where the crowd actually is</h3><p>Most unique traders in 24h — breadth beats wash volume.</p>
        ${list(d.breadth, (r) => `${(r.tx24.unique_traders || 0).toLocaleString()} unique traders`)}</div>
      ${d.crowdTrap?.length ? `<div class="card"><h3>⚠️ Crowded but thin</h3><p>Hundreds of traders in 24h, Thin/Trap exit.
        If sentiment flips, they all leave through the same keyhole.</p>
        ${list(d.crowdTrap, (r) => `${(r.tx24.unique_traders || 0).toLocaleString()} traders · ${r.churn}× churn`)}</div>` : ''}
      <div class="card"><h3>🌱 New pools that survived day one</h3><p>Under 24h old, $20k+ liquidity, best scores first.</p>
        ${d.fresh.length ? list(d.fresh, (r) => `born ${new Date(r.createdAt).toLocaleTimeString()} · ${r.churn}× churn`) : '<p class="muted">None cleared the bar right now.</p>'}</div>`;
  } catch (e) { $('#digestBody').innerHTML = `<p class="loading">${esc(e.message)}</p>`; }
}
async function scanWallet(addr) {
  const box = $('#walletResult');
  box.innerHTML = '<p class="loading">Pricing holdings with CoinGecko data…</p>';
  try {
    const { wallet: w } = await getWallet(addr);
    box.innerHTML = `<div class="stats">
      <div class="stat"><b>${fmt$(w.totalValue)}</b><span>priced holdings</span></div>
      <div class="stat"><b style="color:${w.atRiskShare > 40 ? 'var(--red)' : w.atRiskShare > 15 ? 'var(--amber)' : 'var(--green)'}">${w.atRiskShare}%</b>
      <span>in Thin/Trap liquidity (${fmt$(w.atRiskValue)})</span></div>
      <div class="stat"><b>${w.holdings.length}</b><span>priced tokens</span></div></div>
      ${w.worstHolding && w.worstHolding.value > 10 ? `<p class="foot">⚠️ Biggest trapped position: <b>$${esc(w.worstHolding.symbol)}</b>
        ${fmt$(w.worstHolding.value)} behind ${fmt$(w.worstHolding.liquidity)} of pool liquidity —
        exiting it all at once costs an estimated <b>−${w.worstHolding.exitSlippagePct}%</b> to slippage alone.</p>` : ''}
      <div class="tablewrap"><table><thead><tr><th style="text-align:left">Token</th><th>Amount</th><th>Price</th>
      <th>Value</th><th>Share</th><th>Pool liquidity</th><th>Full-exit slippage ≈</th><th>Exit class</th></tr></thead><tbody>
      ${w.holdings.map((h) => `<tr><td class="tok"><span class="tok">${h.image ? `<img src="${esc(h.image)}" onerror="this.remove()">` : ''}
        <span><b>${esc(h.symbol)}</b><small>${esc(h.name)}</small></span></span></td>
        <td>${h.amount.toLocaleString(undefined, { maximumFractionDigits: 4 })}</td><td>${fmtP(h.price)}</td>
        <td>${fmt$(h.value)}</td><td>${h.share}%</td><td>${h.liquidity >= 1e12 ? 'native' : fmt$(h.liquidity)}</td>
        <td class="${h.exitSlippagePct > 10 ? 'neg' : ''}">−${h.exitSlippagePct}%</td>
        <td><span class="klass ${h.klass}">${h.klass}</span></td></tr>`).join('')}
      </tbody></table></div>
      <p class="foot">Source: ${esc(w.source)} · Data by CoinGecko · unpriced tokens are omitted, never estimated.</p>`;
  } catch (e) { box.innerHTML = `<p class="loading">Couldn't scan that wallet: ${esc(e.message)}</p>`; }
}
// wiring
document.querySelectorAll('.tab').forEach((t) => t.onclick = () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
  ['radar', 'digest', 'wallet'].forEach((k) => $('#tab-' + k).hidden = k !== t.dataset.tab);
  if (t.dataset.tab === 'digest' && !DIGEST) loadDigest();
});
$('#classChips').onclick = (e) => { if (!e.target.dataset.k && e.target.dataset.k !== '') return;
  klassFilter = e.target.dataset.k;
  document.querySelectorAll('#classChips .chip').forEach((c) => c.classList.toggle('active', c === e.target));
  renderRows(); };
['q', 'minLiq', 'sort'].forEach((id) => $('#' + id).addEventListener('input', renderRows));
$('#refresh').onclick = () => { DIGEST = null; loadRadar(); };
$('#drawerClose').onclick = () => $('#drawer').hidden = true;
$('#copyDigest').onclick = async () => { if (!DIGEST) await loadDigest();
  await navigator.clipboard.writeText(digestText(DIGEST));
  $('#copyDigest').textContent = '✓ Copied — paste it anywhere';
  setTimeout(() => $('#copyDigest').textContent = 'Copy brief for X / newsletter', 2500); };
$('#scanWallet').onclick = () => { const a = $('#walletAddr').value.trim();
  if (a) scanWallet(a); };
$('#connectBtn').onclick = async () => {
  const provider = window.solflare || window.solana;
  if (!provider) { document.querySelector('[data-tab="wallet"]').click();
    $('#walletResult').innerHTML = '<p class="loading">No Phantom/Solflare detected in this browser — paste an address instead, same X-Ray.</p>'; return; }
  try { const r = await provider.connect();
    const addr = (r.publicKey || provider.publicKey).toString();
    $('#connectBtn').textContent = '● ' + addr.slice(0, 4) + '…' + addr.slice(-4);
    document.querySelector('[data-tab="wallet"]').click();
    $('#walletAddr').value = addr; scanWallet(addr);
  } catch { /* user declined */ }
};
loadRadar();
const params = new URLSearchParams(location.search);
if (params.get('tab')) document.querySelector(`[data-tab="${params.get('tab')}"]`)?.click();
if (params.get('wallet')) { $('#walletAddr').value = params.get('wallet'); scanWallet(params.get('wallet')); }
if (params.get('token')) openToken(params.get('token'));
