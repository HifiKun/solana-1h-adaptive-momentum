// Adaptive multi-horizon momentum for Solana 1H bars (paper trading only).
//
// Idea: the final window is only 72 hourly bars with no shorts, a 25% weight
// cap per asset, ~15 bps of fees/slippage plus pool impact per trade, and a
// prize only for beating equal-weight buy-and-hold. So the bot must be
// invested early when the tape rises, concentrated in the strongest assets,
// and mostly in cash when the tape falls -- without churning every hour.
//
//   - Score per asset: returns over 1/3/6/12/24 bars (each scaled by
//     1/sqrt(horizon), weights 0.5/1/1/1/1) plus an EMA trend term
//     (EMA3 vs EMA12, price vs EMA24).
//   - Rebalance every 12 bars. Breadth decides concentration: a strong
//     average score holds the top 4 (nearly fully invested at the weight
//     cap), a positive average holds the top 3, otherwise only the top 2
//     with positive scores, scaled down further when breadth is poor.
//   - The first tradable bar buys a half-size starter position in the
//     strongest assets so an opening rally is not missed while history
//     is still thin (full size if a warm-up already supplied history).
//   - Between rebalances, a position down 8% from cost with a negative
//     score is cut immediately.
//   - Sells go first; buys that need the proceeds are sent next bar,
//     because a sell never funds a buy in the same reply.
// Deterministic: no clock, no randomness, no environment reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const MAX_WEIGHT = 0.245;
const SLIPPAGE_BPS = 300;
const HORIZONS: [number, number][] = [[1, 0.5], [3, 1], [6, 1], [12, 1], [24, 1]];

interface Series {
  closes: number[];
  firstOpen: number;
  ema3: number;
  ema12: number;
  ema24: number;
}

const series = new Map<string, Series>();
let firstTradable = -1;
let lastRebalance = -1000;
let pendingTarget: Map<string, number> | null = null;
let currentTarget = new Map<string, number>();

function priceOf(state: BarsState, symbol: string, raw: string): number {
  const scale = state.symbols.get(symbol)?.price_scale ?? 0;
  return Number(raw) / 10 ** scale;
}

function scoreOf(s: Series): number {
  const n = s.closes.length;
  if (n === 0) return -Infinity;
  const now = s.closes[n - 1]!;
  let score = 0;
  for (const [k, w] of HORIZONS) {
    const then = n - 1 - k >= 0 ? s.closes[n - 1 - k]! : s.firstOpen;
    if (then > 0) score += (w / Math.sqrt(k)) * (now / then - 1);
  }
  score += 0.5 * (3 * (s.ema3 / s.ema12 - 1) + (now / s.ema24 - 1));
  return score;
}

function computeTarget(state: BarsState, initial: boolean): Map<string, number> {
  const scored = state.hello.symbols
    .map(({ symbol }) => ({ symbol, score: scoreOf(series.get(symbol)!) }))
    .filter((x) => Number.isFinite(x.score))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const target = new Map<string, number>();
  if (scored.length === 0) return target;
  const avg = scored.reduce((a, x) => a + x.score, 0) / scored.length;
  const median = scored[Math.floor(scored.length / 2)]!.score;
  const breadth = scored.filter((x) => x.score > 0).length / scored.length;
  const topN = avg > 0.01 ? 4 : avg > 0 ? 3 : 2;
  let exposure = initial && state.warmupBars < 12 ? 0.5 : 1.0;
  if (!initial && median <= 0) {
    exposure *= Math.max(0, Math.min(1, (breadth - 0.25) / 0.5));
  }
  const picks = scored.slice(0, topN).filter((x) => initial || x.score > 0);
  if (picks.length === 0 || exposure <= 0) return target;
  const weight = Math.min(MAX_WEIGHT, exposure / picks.length);
  for (const p of picks) target.set(p.symbol, weight);
  return target;
}

/** Orders moving the book toward target weights; sells first, buys capped by cash on hand. */
function ordersToward(state: BarsState, target: Map<string, number>): { orders: OrderInput[]; needsNextBar: boolean } {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  let needsNextBar = false;
  // Sells: exit or trim anything above its target weight.
  for (const [symbol, pos] of state.positions) {
    const value = Number(state.value(symbol, pos.qty));
    const want = (target.get(symbol) ?? 0) * equity;
    if (value > want + Math.max(minNotional, equity * 0.005)) {
      const sellValue = value - want;
      const qty = sellValue >= value * 0.98 ? pos.qty : (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(value)));
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      if (want > 0) needsNextBar = false;
    }
  }
  // Buys: only with cash already on hand; the rest waits for sell proceeds.
  let cash = Number(state.cash);
  for (const [symbol, weight] of target) {
    const held = state.positions.get(symbol);
    const value = held ? Number(state.value(symbol, held.qty)) : 0;
    const want = weight * equity;
    const room = Number(state.weightRoom(symbol));
    let buy = Math.min(want - value, room);
    if (buy <= Math.max(minNotional, equity * 0.005)) continue;
    if (buy > cash) {
      needsNextBar = true;
      buy = cash;
    }
    if (buy < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(buy)), max_slippage_bps: SLIPPAGE_BPS });
    cash -= buy;
  }
  return { orders: orders.slice(0, state.hello.caps.max_orders_per_bar), needsNextBar };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const close = priceOf(state, bar.symbol, bar.c);
      let s = series.get(bar.symbol);
      if (!s) {
        s = { closes: [], firstOpen: priceOf(state, bar.symbol, bar.o), ema3: close, ema12: close, ema24: close };
        series.set(bar.symbol, s);
      }
      s.closes.push(close);
      s.ema3 += (2 / 4) * (close - s.ema3);
      s.ema12 += (2 / 13) * (close - s.ema12);
      s.ema24 += (2 / 25) * (close - s.ema24);
    }
    if (state.warmingUp) return [];
    if (firstTradable < 0) firstTradable = batch.seq;
    const elapsed = batch.seq - firstTradable;

    // Finish a rebalance whose buys waited on sell proceeds.
    if (pendingTarget) {
      const target = pendingTarget;
      pendingTarget = null;
      return ordersToward(state, target).orders;
    }

    const isRebalance = elapsed === 0 || elapsed - lastRebalance >= REBALANCE_EVERY;
    if (isRebalance) {
      const target = computeTarget(state, elapsed === 0);
      const diff = [...new Set([...target.keys(), ...currentTarget.keys()])]
        .reduce((a, sym) => a + Math.abs((target.get(sym) ?? 0) - (currentTarget.get(sym) ?? 0)), 0);
      lastRebalance = elapsed;
      if (elapsed > 0 && diff < 0.05) return [];
      currentTarget = target;
      const { orders, needsNextBar } = ordersToward(state, target);
      const sold = orders.some((o) => o.side === 'sell');
      if (sold && needsNextBar) pendingTarget = target;
      return orders;
    }

    // Protective cut between rebalances.
    const cuts: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const value = Number(state.value(symbol, pos.qty));
      const s = series.get(symbol);
      if (s && value < 0.92 * Number(pos.cost) && scoreOf(s) < 0) {
        cuts.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        currentTarget.delete(symbol);
      }
    }
    return cuts;
  },
});
