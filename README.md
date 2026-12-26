# Hourly Solana Trading Bot Challenge (Dec 23)

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Arkanjak/hourly-solana-bot-dec23/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Arkanjak/hourly-solana-bot-dec23/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

# Hourly Solana Trading Bot

Deterministic TypeScript bot for the agent-fun/bars-replay/v1 hourly
replay across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF.
Entrypoint: `main.ts` (run with Node 22); the protocol shim lives in
`vendor/makefun-bars.ts`, copied unchanged from the competition kit.

## Strategy

- Every 6 bars, rank all assets by volatility-adjusted multi-horizon
  momentum (3/6/12/24h), confirmed by a 6/18 EMA trend and an
  ADX-style directional-strength term.
- Mean-reversion guard: overbought, statistically stretched prices are
  penalised instead of chased; oversold dips that hold their slow trend
  get a small bonus, falling knives do not.
- Hold the top 3-5 names, weighted by score softmax tilted toward
  calmer assets, under per-asset caps (18-24%, below the 25% harness
  cap). Order size is also shrunk until modelled pool impact is at
  most 40 bps.
- Total exposure follows market breadth (25-96%): broad uptrend, stay
  invested in the leaders; broad downtrend, mostly cash. A drawdown
  governor cuts exposure further at -6/-10/-15% from peak equity to
  protect the 25% max-drawdown guardrail.
- Volatility-scaled stop-loss and trailing stop per position, with a
  4-bar cooldown before a stopped-out asset can return. Rotations sell
  first and complete buys on the next bar, since sell proceeds cannot
  fund same-bar buys.
- Cold start (no warm-up history) buys a majors-heavy basket at 74%
  exposure, then rotates as history builds.

No clock, randomness, environment or network access: identical bars
produce byte-identical orders.
