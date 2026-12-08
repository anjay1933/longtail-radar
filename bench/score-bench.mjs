// Bench: Exit Score + exit-simulator invariants (synthetic pools, no network).
// Guards the model against regressions: depth monotonicity, churn penalty,
// liquidity caps, flag thresholds, slippage math.
import { scorePool, exitSim } from '../server.mjs';

let fail = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
  if (!cond) fail++;
};
const pool = (liq, vol, fdv, buyers, sellers, unique, ageDays) => scorePool({
  reserve_in_usd: String(liq), volume_usd: { h24: String(vol) }, fdv_usd: String(fdv),
  transactions: { h24: { buyers, sellers, unique_traders: unique } },
  pool_created_at: new Date(Date.now() - ageDays * 864e5).toISOString(),
});

// Depth monotonicity: same churn/breadth shape, more liquidity never scores less.
let prev = -1, mono = true;
for (const liq of [2e3, 1e4, 5e4, 2e5, 1e6, 5e6]) {
  const s = pool(liq, liq * 0.8, liq * 8, 400, 350, 700, 30).score;
  if (s < prev) mono = false;
  prev = s;
}
check('depth monotonicity', mono);

// Churn penalty: paper liquidity (50x churn) scores far below sane churn (1x).
const sane = pool(1e5, 1e5, 8e5, 400, 350, 700, 30);
const paper = pool(1e5, 5e6, 8e5, 400, 350, 700, 30);
check('churn penalty >= 15 pts', sane.score - paper.score >= 15, `${sane.score} vs ${paper.score}`);
check('PAPER_LIQUIDITY flag at churn>8', paper.flags.includes('PAPER_LIQUIDITY'));

// Liquidity caps: breadth alone cannot fake Deep on thin reserves.
const thinCrowd = pool(3e4, 2e4, 2e5, 3000, 2500, 5000, 60);
check('liq<50k caps score <=69', thinCrowd.score <= 69, `score=${thinCrowd.score}`);
const midCrowd = pool(1e5, 8e4, 8e5, 3000, 2500, 5000, 60);
check('liq<150k caps score <=74', midCrowd.score <= 74, `score=${midCrowd.score}`);

// Class boundaries cover the full 0-100 range without gaps.
const classes = new Set([pool(5e6, 3e6, 4e7, 900, 800, 1600, 90).klass,
  pool(8e4, 2.4e5, 2.4e6, 120, 130, 250, 10).klass,
  pool(3e4, 1.2e5, 9e5, 55, 65, 120, 3).klass,
  pool(3e3, 4e5, 3e6, 20, 80, 90, 0).klass]);
check('all four classes reachable', classes.size === 4, [...classes].join(','));

// Exit simulator math: received = X/(1+X/quote), quote = liq/2.
const sim = exitSim(100000, [100, 1000, 5000, 50000]);
check('exitSim $100 on $100k liq ~0.2% slip', Math.abs(sim[0].slippagePct - 0.2) < 0.05, `${sim[0].slippagePct}%`);
check('exitSim $5k on $100k liq ~9.09% slip', Math.abs(sim[2].slippagePct - 9.09) < 0.05, `${sim[2].slippagePct}%`);
check('exitSim received < sell, monotonic slip',
  sim.every((s) => s.receivedUsd < s.sellUsd)
  && sim.every((s, i) => i === 0 || s.slippagePct > sim[i - 1].slippagePct));
check('exitSim zero liquidity -> 100% slip', exitSim(0, [500])[0].slippagePct === 100);

// Score always in [0,100] across a coarse grid (stress / sensitivity).
let inRange = true;
for (const liq of [500, 5e3, 5e4, 5e5, 5e6]) for (const churn of [0, 0.1, 1, 10, 100, 1000])
  for (const u of [0, 10, 100, 1000, 5000]) {
    const s = pool(liq, liq * churn, liq * 30, u / 2, u / 2, u, 2).score;
    if (!(s >= 0 && s <= 100)) inRange = false;
  }
check('score in [0,100] over 150-case grid', inRange);

console.log(fail ? `\n${fail} FAILURES` : '\nbench OK — all invariants hold');
process.exit(fail ? 1 : 0);
