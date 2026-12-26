// Hourly Solana rotation bot: deterministic, offline, bars-replay/v1.
// Idea: rank the seven assets every few hours by volatility-adjusted
// multi-horizon momentum confirmed by EMA trend and directional movement,
// refuse to chase statistically stretched prices, size by inverse
// volatility under per-asset caps, scale total exposure with market
// breadth and portfolio drawdown, and cut positions on volatility-scaled
// stop / trailing rules. Cash is a position: in a broad downtrend the bot
// holds mostly cash, which is how it aims to beat buy-and-hold there; in a
// broad uptrend it concentrates in the strongest names instead of owning
// the laggards buy-and-hold is stuck with.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6; // bars between scheduled rotations
const BAND = 0.035; // ignore drift under 3.5% of equity: rebalancing
// smaller moves would pay fees and pool impact for no signal gain
const MAX_IMPACT_BPS = 40n; // shrink a trade rather than pay more than
// 40 bps of modelled impact; the remainder can complete next rotation
const COOLDOWN_BARS = 4; // bars a stopped-out asset stays benched

// Cold-start basket (no usable history yet): majors heavy, memes light.
// Sums to 0.74, leaving a cash buffer for the first rotation.
const COLD_START: Record<string, number> = {
  SOL: 0.16, WETH: 0.14, JITOSOL: 0.12, RAY: 0.10,
  WIF: 0.08, POPCAT: 0.07, FARTCOIN: 0.07,
};
// Per-asset weight ceilings, below the 25% harness cap: the wilder the
// asset class, the less of the book it may ever be.
const WEIGHT_CAP: Record<string, number> = {
  SOL: 0.24, WETH: 0.24, JITOSOL: 0.22, RAY: 0.20,
  WIF: 0.18, POPCAT: 0.18, FARTCOIN: 0.18,
};
const DEFENSIVE = new Set(['SOL', 'WETH', 'JITOSOL']);

interface History { closes: number[]; highs: number[]; lows: number[] }
interface Signal {
  symbol: string; score: number; vol: number; trendUp: boolean;
  ret12: number; rsi: number; stretched: boolean;
}

const history = new Map<string, History>();
const peakRatio = new Map<string, number>(); // best value/cost seen per position
const cooldownUntil = new Map<string, number>(); // symbol -> seq it may return
let pendingTargets: Map<string, number> | null = null;
let forceRebalance = false;
let peakEquity = 0;
let filledTrades = 0;

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e += k * (values[i]! - e);
  return e;
}

function ret(values: number[], bars: number): number {
  const n = Math.min(bars, values.length - 1);
  if (n <= 0) return 0;
  return values[values.length - 1]! / values[values.length - 1 - n]! - 1;
}

function logReturns(values: number[], bars: number): number[] {
  const out: number[] = [];
  const start = Math.max(1, values.length - bars);
  for (let i = start; i < values.length; i++) {
    out.push(Math.log(values[i]! / values[i - 1]!));
  }
  return out;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0.01;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const varSum = xs.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return Math.sqrt(varSum / (xs.length - 1));
}

function rsi(values: number[], period: number): number {
  const n = Math.min(period, values.length - 1);
  if (n <= 0) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = values.length - n; i < values.length; i++) {
    const d = values[i]! / values[i - 1]! - 1;
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

// ADX-flavoured directional strength: smoothed +DM/-DM over true range.
// Returns signed strength in [-1, 1]: positive when up-moves dominate.
function directionalStrength(h: History, period: number): number {
  const n = Math.min(period, h.closes.length - 1);
  if (n < 3) return 0;
  let plus = 0;
  let minus = 0;
  let tr = 0;
  for (let i = h.closes.length - n; i < h.closes.length; i++) {
    const up = h.highs[i]! - h.highs[i - 1]!;
    const down = h.lows[i - 1]! - h.lows[i]!;
    if (up > down && up > 0) plus += up;
    if (down > up && down > 0) minus += down;
    tr += Math.max(
      h.highs[i]! - h.lows[i]!,
      Math.abs(h.highs[i]! - h.closes[i - 1]!),
      Math.abs(h.lows[i]! - h.closes[i - 1]!),
    );
  }
  if (tr <= 0 || plus + minus <= 0) return 0;
  const dx = Math.abs(plus - minus) / (plus + minus);
  const strength = dx * ((plus + minus) / tr);
  return plus >= minus ? strength : -strength;
}

function signalFor(symbol: string): Signal {
  const h = history.get(symbol);
  if (!h || h.closes.length < 2) {
    return { symbol, score: 0, vol: 0.015, trendUp: false, ret12: 0, rsi: 50, stretched: false };
  }
  const closes = h.closes;
  const price = closes[closes.length - 1]!;
  const fast = ema(closes, 6);
  const slow = ema(closes, 18);
  const vol = Math.max(stdev(logReturns(closes, 18)), 0.002);
  const momentum =
    0.20 * ret(closes, 3) + 0.30 * ret(closes, 6) +
    0.30 * ret(closes, 12) + 0.20 * ret(closes, 24);
  const trend = fast / slow - 1;
  let score = (momentum + 0.6 * trend) / (3 * vol + 0.01);
  score += 0.35 * directionalStrength(h, 14);
  const r = rsi(closes, 14);
  const window = closes.slice(-18);
  const mean = window.reduce((a, b) => a + b, 0) / window.length;
  const sd = Math.max(stdev(window), price * 0.001);
  const z = (price - mean) / sd;
  // Mean-reversion guard: do not chase a stretched, overbought print;
  // do reward an oversold dip that has not broken its slow trend.
  if (r > 75) score -= (r - 75) / 50;
  if (z > 2) score -= 0.2 * (z - 2);
  if (r < 32 && price > slow * 0.98) score += 0.18;
  if (r < 25 && price < slow) score -= 0.10; // falling knife, not a dip
  if (z < -1.8 && price > slow * 0.97) score += 0.12;
  return {
    symbol, score, vol, trendUp: fast > slow && ret(closes, 12) > 0,
    ret12: ret(closes, 12), rsi: r, stretched: r > 78 && z > 2,
  };
}

function computeTargets(state: BarsState): Map<string, number> {
  const symbols = [...state.symbols.keys()];
  const signals = symbols.map(signalFor);
  const withHistory = signals.filter((s) => (history.get(s.symbol)?.closes.length ?? 0) >= 8);
  if (withHistory.length < 4) {
    const cold = new Map<string, number>();
    for (const s of symbols) cold.set(s, COLD_START[s] ?? 0.08);
    return cold;
  }
  const breadth = signals.filter((s) => s.trendUp).length / signals.length;
  const medianVol = signals.map((s) => s.vol).sort((a, b) => a - b)[Math.floor(signals.length / 2)]!;
  let exposure = breadth >= 0.57 ? 0.96 : breadth >= 0.43 ? 0.78 : breadth >= 0.29 ? 0.50 : 0.25;
  if (medianVol > 0.025) exposure *= 0.8;
  else if (medianVol > 0.018) exposure *= 0.9;
  // Drawdown governor: protect the 25% guardrail long before it binds.
  const equity = Number(state.equity);
  if (peakEquity > 0) {
    const dd = 1 - equity / peakEquity;
    if (dd > 0.15) exposure *= 0.35;
    else if (dd > 0.10) exposure *= 0.55;
    else if (dd > 0.06) exposure *= 0.75;
  }
  const eligible = signals
    .filter((s) => (cooldownUntil.get(s.symbol) ?? -1) <= state.seq)
    .filter((s) => !s.stretched || s.score > 0.8)
    .sort((a, b) => b.score - a.score);
  const topN = breadth >= 0.57 ? 5 : breadth >= 0.43 ? 4 : 3;
  let picks = eligible.filter((s) => s.score > 0).slice(0, topN);
  if (picks.length === 0) {
    // Everything is falling: park a small stake in the least-bad
    // defensive name and keep the rest in cash.
    const defensive = eligible.filter((s) => DEFENSIVE.has(s.symbol));
    picks = (defensive.length > 0 ? defensive : eligible).slice(0, 2);
    exposure = Math.min(exposure, 0.30);
  }
  // Softmax on score, tilted to calmer assets, then capped per asset
  // with the overflow redistributed to whoever still has room.
  const raw = new Map<string, number>();
  for (const s of picks) {
    const tilt = Math.pow(0.012 / (s.vol + 0.006), 0.35);
    raw.set(s.symbol, Math.exp(clamp(s.score, -1, 2) * 0.55) * tilt);
  }
  const targets = new Map<string, number>();
  let remaining = exposure;
  let pool = [...picks];
  for (let round = 0; round < 4 && pool.length > 0 && remaining > 0.001; round++) {
    const totalRaw = pool.reduce((a, s) => a + raw.get(s.symbol)!, 0);
    const nextPool: Signal[] = [];
    let spent = 0;
    for (const s of pool) {
      const cap = WEIGHT_CAP[s.symbol] ?? 0.20;
      const before = targets.get(s.symbol) ?? 0;
      const want = before + (remaining * raw.get(s.symbol)!) / totalRaw;
      if (want >= cap) {
        spent += cap - before;
        targets.set(s.symbol, cap);
      } else {
        targets.set(s.symbol, want);
        spent += want - before;
        nextPool.push(s);
      }
    }
    remaining -= spent;
    if (nextPool.length === pool.length) break;
    pool = nextPool;
  }
  return targets;
}

function currentWeight(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

// Shrink an order until its modelled pool impact is tolerable; impact
// grows roughly linearly in size, so one proportional cut is enough.
function capByImpact(state: BarsState, symbol: string, amount: bigint): bigint {
  const impact = state.impactBps(symbol, amount);
  if (impact === null || impact <= MAX_IMPACT_BPS || impact === 0n) return amount;
  return (amount * MAX_IMPACT_BPS) / impact;
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  const f = clamp(fraction, 0, 1);
  let qty = f >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(f * 1_000_000))) / 1_000_000n;
  if (qty === 0n) return null;
  const value = state.value(symbol, qty);
  const capped = capByImpact(state, symbol, value);
  if (capped < value && value > 0n) {
    qty = (qty * capped) / value;
    if (qty === 0n) return null;
  }
  return { side: 'sell', symbol, qty, max_slippage_bps: 350 };
}

function buyOrders(
  state: BarsState, targets: Map<string, number>, band: number,
): { orders: OrderInput[]; unfilled: boolean } {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const minTrade = Math.max(Number(state.hello.fees.min_notional_quote_units) * 2, equity / 500);
  let cashLeft = state.cash;
  const deficits = [...targets.entries()]
    .map(([symbol, target]) => ({ symbol, deficit: target - currentWeight(state, symbol) }))
    .filter((d) => d.deficit > band)
    .sort((a, b) => b.deficit - a.deficit);
  let unfilled = false;
  for (const d of deficits) {
    let amount = BigInt(Math.floor(equity * d.deficit));
    const room = state.weightRoom(d.symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    amount = capByImpact(state, d.symbol, amount);
    if (Number(amount) < minTrade) {
      if (equity * d.deficit >= minTrade) unfilled = true;
      continue;
    }
    orders.push({ side: 'buy', symbol: d.symbol, notional_quote_units: amount, max_slippage_bps: 250 });
    cashLeft -= amount;
    if (cashLeft <= 0n) {
      unfilled = true;
      break;
    }
  }
  return { orders, unfilled };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const scale = 10 ** meta.price_scale;
      let h = history.get(bar.symbol);
      if (!h) {
        h = { closes: [], highs: [], lows: [] };
        history.set(bar.symbol, h);
      }
      h.closes.push(Number(BigInt(bar.c)) / scale);
      h.highs.push(Number(BigInt(bar.h)) / scale);
      h.lows.push(Number(BigInt(bar.l)) / scale);
      if (h.closes.length > 96) {
        h.closes.shift(); h.highs.shift(); h.lows.shift();
      }
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];
    const elapsed = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;

    // 1) Position exits: volatility-scaled stop and trailing stop.
    const orders: OrderInput[] = [];
    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n || pos.cost === 0n) continue;
      const ratio = Number(state.value(symbol, pos.qty)) / Number(pos.cost);
      const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
      peakRatio.set(symbol, peak);
      const vol = signalFor(symbol).vol;
      const stopDist = clamp(3.5 * vol, 0.07, 0.16);
      const trailDist = clamp(3 * vol, 0.06, 0.14);
      const stopped = ratio < 1 - stopDist;
      const trailed = peak > 1.04 && ratio < peak * (1 - trailDist);
      if (stopped || trailed) {
        const order = sellOrder(state, symbol, 1);
        if (order) {
          orders.push(order);
          exiting.add(symbol);
          cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
          peakRatio.delete(symbol);
          pendingTargets?.delete(symbol);
          forceRebalance = true;
        }
      }
    }
    for (const symbol of [...peakRatio.keys()]) {
      if (!state.positions.has(symbol)) peakRatio.delete(symbol);
    }
    if (orders.length > 0) return orders; // let exits settle before rotating

    // 2) Finish yesterday's rotation: sell proceeds only fund buys on
    //    the next bar, so unfilled target weight waits one batch.
    if (pendingTargets) {
      const targets = pendingTargets;
      pendingTargets = null;
      if (elapsed < 70 || elapsed > 71) {
        const { orders: buys } = buyOrders(state, targets, BAND / 2);
        if (buys.length > 0) return buys;
      }
    }

    // 3) Scheduled rotation (or a forced one after an exit, or a late
    //    nudge if the trade count is somehow still short of the floor).
    const lateShortfall = elapsed >= 56 && elapsed <= 68 && filledTrades < 10;
    const due = elapsed === 0 || elapsed % REBALANCE_EVERY === 0 || forceRebalance || lateShortfall;
    if (!due) return [];
    forceRebalance = false;
    const band = lateShortfall ? BAND / 2 : BAND;
    const targets = computeTargets(state);
    const sells: OrderInput[] = [];
    for (const symbol of state.symbols.keys()) {
      const weight = currentWeight(state, symbol);
      const target = targets.get(symbol) ?? 0;
      if (weight > target + band && weight > 0.01) {
        const order = sellOrder(state, symbol, target <= 0.001 ? 1 : (weight - target) / weight);
        if (order) sells.push(order);
      }
    }
    if (elapsed >= 70 && elapsed <= 71) return sells; // no fresh risk into the flatten
    const { orders: buys, unfilled } = buyOrders(state, targets, band);
    if (unfilled && sells.length > 0) pendingTargets = targets;
    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
