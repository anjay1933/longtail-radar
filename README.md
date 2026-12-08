# 📡 LongTail Radar — Solana Exit-Liquidity Digest

**Which Solana long-tail tokens have a real exit, and which are paper?**

LongTail Radar screens Solana's long tail (trending, top and brand-new pools), grades every token
with an **Exit Score** — liquidity depth, volume/liquidity churn, unique-trader breadth, buyer
pressure, pool age and FDV/liquidity leverage — and turns it into a publishable daily digest plus a
wallet exposure audit. Built for retail Solana traders and the X/newsletter creators who cover
memecoin markets: the insight raw pool data doesn't show is that a token can print $1M of volume on
$1.4k of reserves, and the chart will never tell you the exit is a keyhole.

Built during the **CoinGecko × Superteam Long Tail hackathon** (1–15 Dec 2026),
Analytics, Data & Media track.

![Radar](screenshots/1-radar.png.jpg)
![Daily Digest](screenshots/2-digest.png.jpg)
![Token detail](screenshots/3-token.png.jpg)
![Wallet X-Ray](screenshots/4-wallet.png.jpg)

## What it does

- **📡 Radar** — live screen of ~50+ Solana long-tail tokens (majors/stablecoins excluded), best pool
  per token, filterable by class/liquidity, sortable by score, volume, churn or move. Flags:
  `PAPER LIQUIDITY` (churn > 8×), `SELL PRESSURE`, `NEW POOL`, `FDV LEVERAGE`, `LOW BREADTH`,
  `THIN RESERVES`. Click any token for pools, 48h chart, the full score breakdown, exit
  concentration (% of reserves in the best pool) and an **exit simulator** — estimated
  proceeds/slippage for selling $100/$500/$1k/$5k (constant-product estimate, labelled).
- **🗞 Daily Digest** — an auto-written brief from the same live data: state of the long tail
  (% of tokens *and* % of today's volume in Thin/Trap), deep exits, paper-liquidity traps,
  crowded-but-thin tokens, movers with real depth, crowd breadth, new pools that survived
  day one. One click copies a ready-to-post brief for X / a newsletter.
- **🩻 Wallet X-Ray** — connect Phantom/Solflare (read-only, no signing) or paste any address:
  holdings priced with CoinGecko data, each graded by the pool liquidity behind it, with the
  headline number — **what % of the bag sits in Thin/Trap liquidity** — plus your biggest
  trapped position and estimated full-exit slippage per holding.

Exit Score, classes (Deep / Tradable / Thin / Trap) and flags are LongTail Radar's own model,
disclosed in the UI — they are not CoinGecko fields. Not financial advice.

## How CoinGecko API is used

CoinGecko data is the product's core; every number on screen comes from it, attributed
("Data by CoinGecko") in the header, digest, token drawer, wallet view and footer.

| Surface | CoinGecko endpoint |
|---|---|
| Radar universe | `GET /onchain/networks/solana/trending_pools`, `/pools`, `/new_pools` (include base_token, dex) |
| Token detail | `GET /onchain/networks/solana/tokens/{address}`, `/tokens/{address}/pools`, `/pools/{pool}/ohlcv/hour` |
| Safety (Analyst) | `GET /onchain/networks/solana/tokens/{address}/info` — GT Score, mint/freeze authority, holder distribution |
| Wallet X-Ray (Analyst) | `GET /onchain/wallets/{address}/balances?networks=solana` — priced holdings + pool liquidity |
| Wallet fallback pricing | `GET /onchain/networks/solana/tokens/multi/{addresses}`, `/onchain/simple/networks/solana/token_price/{address}` |

The key lives **only** in the server environment (`COINGECKO_API_KEY`, header `x-cg-pro-api-key`
against `https://pro-api.coingecko.com/api/v3`) and is proxied through `/api/*` — it never reaches
the browser. Without a key the server falls back to CoinGecko's public GeckoTerminal DEX endpoints
(same response shapes), so a fresh clone runs end-to-end with zero setup; adding the Analyst key
upgrades wallet balances and token safety data automatically. The scoring model is shared
(`public/model.js`), so the UI also runs as a **static demo** (e.g. GitHub Pages): if `/api/*`
is absent it talks to CoinGecko's public endpoints + Solana RPC directly from the browser —
same scores, no key anywhere. The server adds 60s caching with stale-while-revalidate, so
judges never hit an upstream rate limit or an error page.

## How Solana is used

- All market data is Solana onchain DEX data (Raydium, Orca, PumpSwap, Meteora pools via CoinGecko).
- Wallet X-Ray reads real Solana accounts: native SOL + SPL/Token-2022 balances via
  `getBalance` / `getTokenAccountsByOwner` JSON-RPC (or CoinGecko wallet balances on Analyst).
- Phantom/Solflare connect via their injected providers — read-only address access, no transactions.

## Setup

```bash
git clone <this-repo> && cd longtail-radar
cp .env.example .env        # optional: add COINGECKO_API_KEY (Analyst) — see below
npm start                   # zero dependencies, Node >= 20
# open http://localhost:3000
npm test                    # scoring-model smoke test
```

Hackathon builders: claim the free Analyst key (until 31 Dec 2026) at https://tally.so/r/4arjxO
and put it in `.env`. Never commit a real key — `.env` is gitignored.

## Deploy (live link)

Any Node host works; the API key stays in host env vars, never in the repo:

- **Render**: `render.yaml` included — New → Blueprint, set `COINGECKO_API_KEY`.
- **Railway / Fly / VPS**: `Dockerfile` included, or start command `node server.mjs`.
- **GitHub Pages (static demo)**: serve `public/` — runs in public-data mode with no key at
  all. Never embed a real API key in static files; the key only ever lives in server env.

## Architecture

```
public/          static UI (vanilla JS + canvas chart, no build step)
public/model.js  shared Exit Score model + digest writer (server AND static demo)
server.mjs       zero-dependency Node server: static files + /api/radar|digest|token|wallet
                 CoinGecko proxy + stale-while-revalidate cache
test/smoke.mjs   scoring invariants (deep pool → Deep, paper pool → Trap)
bench/           model bench: monotonicity, churn penalty, caps, slippage math (11 checks)
screenshots/     Radar, Digest, Token detail, Wallet X-Ray
```

Deep links for demos: `/?tab=digest`, `/?tab=wallet&wallet=<address>`, `/?token=<mint>`.

Data by [CoinGecko](https://www.coingecko.com/en/api). Built with the Long Tail Builder Kit
endpoint guide; original product, not a kit recipe reskin.
