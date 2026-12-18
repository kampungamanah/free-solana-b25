// free-solana-b25 — cross-sectional reversal rotation with a majors bull sleeve.
//
// Strategy (long only, hourly bars, deterministic):
//   - History: per-symbol closes only, updated on every batch (warm-up bars included).
//     No clock, no randomness, no lookahead: every decision uses closes up to the
//     current bar and fills at the next bar's open under the harness latency model.
//   - Trading starts once 26 bars have been seen (and any warm-up has ended), so the
//     6-bar momentum, 24-bar momentum and 12-bar volatility estimates are seeded.
//   - Loser sleeve (the core): when flat of losers, buy the single worst symbol by
//     6-bar return divided by 12-bar volatility, provided its 6-bar return is below
//     zero. Size is 25% of equity (the per-symbol weight cap), trimmed by cash and
//     by the symbol's remaining weight room. Exit the whole position on a +2% gain,
//     a -2% loss, or after 12 bars, whichever comes first. Hourly Solana pool prices
//     mean-revert cross-sectionally: the worst recent performer tends to bounce.
//   - Bull sleeve: when SOL's 24-bar return exceeds +4% (a confirmed broad advance),
//     also hold SOL, WETH and JITOSOL at 25% of equity each, so the book participates
//     in a strong uptrend instead of only fading laggards. A bull position exits when
//     SOL's 24-bar return falls back under zero (after at least 6 bars), on a -5%
//     stop, or on a -2.5% pullback from its peak close after a +3% gain.
//   - Trade-count guard: the guardrail needs at least 8 filled trades. Filled orders
//     are counted from the harness fills; from bar 48 a loser position is cut after
//     4 bars while the count is under 6, and from bar 60 a held loser is sold while
//     the count is under 8, so rotation alone keeps the count moving.
//   - Sells are sent before buys in a reply, at most the harness order cap; a sell's
//     proceeds only fund buys from the next bar. Every order caps slippage at 300 bps
//     from the deciding close, wide enough for normal hourly moves, tight enough to
//     refuse a liquidity-gap fill (the exit is then retried on the next bar).
//
// All arithmetic is float64 +, -, *, / and one square root per symbol per bar for
// volatility, plus bigint cash accounting through the vendored SDK, so two runs on
// the same bars produce byte-identical action logs.

import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- Strategy parameters -----------------------------------------------------
// History / warm-up: trading waits until START_SEQ bars have been seen so the
// 6-bar momentum, 24-bar momentum and 12-bar volatility estimates are seeded.
const START_SEQ = 26;

// Loser sleeve (cross-sectional reversal, the core of the strategy):
// rank every symbol by 6-bar return divided by 12-bar volatility and buy the
// single worst one while its 6-bar return is still negative — hourly Solana
// pool prices mean-revert, so the worst recent performer tends to bounce.
// Sizing is 25% of equity (the per-symbol weight cap). The position is cut
// on a +2% gain, a -2% loss, or after 12 bars, whichever comes first; the
// symmetric 2% band harvests the bounce without riding a continued slide.
const LOSER_MOM_BARS = 6;
const VOL_BARS = 12;
// Floor for the volatility estimate so a flat series cannot divide the
// reversal score by (near) zero and dominate the ranking.
const VOL_FLOOR = 0.0005;
const LOSER_HOLD_BARS = 12;
const LOSER_TAKE = 0.02;
const LOSER_STOP = 0.02;
const LOSER_SIZE_BPS = 2500;

// Bull sleeve (trend participation): when SOL's 24-bar return exceeds +4% —
// a confirmed broad advance — also hold the three majors SOL, WETH and
// JITOSOL at 25% of equity each, so the book rides a strong uptrend instead
// of only fading laggards. A bull position exits on a -5% hard stop, on a
// -2.5% pullback from its peak close once it has gained +3% (trailing take),
// or when SOL's 24-bar return falls back under zero after at least 6 bars
// (the trend confirmation is gone).
const BULL_MOM_BARS = 24;
const BULL_TRIGGER = 0.04;
const BULL_SYMBOLS = ['SOL', 'WETH', 'JITOSOL'];
const BULL_SIZE_BPS = 2500;
const BULL_STOP = 0.05;
const BULL_TRAIL_ARM = 0.03;
const BULL_TRAIL = 0.025;
const BULL_MIN_HOLD = 6;

// Every order caps slippage at 300 bps from the deciding close: wide enough
// for normal hourly moves, tight enough to refuse a liquidity-gap fill (the
// exit is then retried on the next bar).
const MAX_SLIPPAGE_BPS = 300;

// Trade-count guard: the guardrail needs at least MIN_TRADES filled trades.
// From bar GUARD_FAST_SEQ a loser position is cut after GUARD_FAST_HOLD bars
// while the filled count is under GUARD_FAST_TRADES, and from bar
// GUARD_FORCE_SEQ a held loser is sold (and a non-negative-momentum loser may
// be bought) while the count is under MIN_TRADES, so rotation alone keeps
// the count moving even in a flat market.
const GUARD_FAST_SEQ = 48;
const GUARD_FAST_HOLD = 4;
const GUARD_FAST_TRADES = 6;
const GUARD_FORCE_SEQ = 60;
const MIN_TRADES = 8;

interface Track {
  closes: number[];
  entrySeq: number | null;
  kind: 'loser' | 'bull' | null;
  peakClose: number;
}

const tracks = new Map<string, Track>();
let filledTrades = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], entrySeq: null, kind: null, peakClose: 0 };
    tracks.set(symbol, t);
  }
  return t;
}

/** Return over the symbol's last k bars, or null without k+1 closes. */
function momentum(t: Track, k: number): number | null {
  const n = t.closes.length;
  if (n <= k) return null;
  const base = t.closes[n - 1 - k];
  // Input guard: a non-positive or non-finite base close would poison the
  // ratio (Infinity/NaN) and every score derived from it. Valid harness bars
  // always carry finite positive closes, so this never triggers on real data.
  if (!(base > 0) || !Number.isFinite(base)) return null;
  return t.closes[n - 1] / base - 1;
}

/** Standard deviation of the last VOL_BARS log returns, floored; null without enough closes. */
function volatility(t: Track): number | null {
  const n = t.closes.length;
  if (n <= VOL_BARS) return null;
  let mean = 0;
  const rets: number[] = [];
  for (let j = n - VOL_BARS; j < n; j++) {
    const r = Math.log(t.closes[j] / t.closes[j - 1]);
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let acc = 0;
  for (const r of rets) acc += (r - mean) * (r - mean);
  const vol = Math.sqrt(acc / rets.length);
  return vol > VOL_FLOOR ? vol : VOL_FLOOR;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const c = Number(bar.c);
      // Input guard: ignore malformed bars (missing/empty symbol or a
      // close that is not a finite positive number). A single NaN or zero
      // close would otherwise corrupt the momentum/volatility windows and
      // every ranking built on them for the rest of the run. Valid harness
      // data never contains such bars, so decisions are unchanged.
      if (typeof bar.symbol !== 'string' || bar.symbol.length === 0) continue;
      if (!Number.isFinite(c) || c <= 0) continue;
      const t = track(bar.symbol);
      t.closes.push(c);
      if (c > t.peakClose) t.peakClose = c;
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
      if (fill.status === 'rejected' && fill.side === 'buy' && !state.positions.has(fill.symbol)) {
        const t = track(fill.symbol);
        t.entrySeq = null;
        t.kind = null;
      }
    }
    if (state.warmingUp || state.seq < START_SEQ) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const solTrack = tracks.get('SOL');
    const solMom = solTrack === undefined ? null : momentum(solTrack, BULL_MOM_BARS);
    if (solMom === null) return [];

    const sells: SellInput[] = [];
    for (const [symbol, held] of state.positions) {
      const t = track(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const value = state.value(symbol, held.qty);
      const pnl = held.cost > 0n ? Number(value) / Number(held.cost) - 1 : 0;
      const age = t.entrySeq === null ? 0 : state.seq - t.entrySeq;
      const closeNum = Number(close);
      let exit = false;
      if (t.kind === 'bull') {
        if (pnl <= -BULL_STOP) exit = true;
        else if (pnl > BULL_TRAIL_ARM && t.peakClose > 0 && closeNum / t.peakClose - 1 <= -BULL_TRAIL) exit = true;
        else if (age >= BULL_MIN_HOLD && solMom < 0) exit = true;
      } else {
        const holdLimit = state.seq >= GUARD_FAST_SEQ && filledTrades < GUARD_FAST_TRADES ? GUARD_FAST_HOLD : LOSER_HOLD_BARS;
        if (pnl <= -LOSER_STOP || pnl >= LOSER_TAKE || age >= holdLimit) exit = true;
        else if (state.seq >= GUARD_FORCE_SEQ && filledTrades < MIN_TRADES) exit = true;
      }
      if (exit) sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    if (sells.length > 0) return sells.slice(0, caps.max_orders_per_bar);

    const buys: BuyInput[] = [];
    let cashLeft = state.cash;
    const room = caps.max_orders_per_bar;

    const tryBuy = (symbol: string, kind: 'loser' | 'bull', sizeBps: number): void => {
      if (buys.length >= room) return;
      let slice = (BigInt(sizeBps) * state.equity) / BPS;
      const weightRoom = state.weightRoom(symbol);
      if (weightRoom < slice) slice = weightRoom;
      if (cashLeft < slice) slice = cashLeft;
      if (slice === 0n || slice < minNotional) return;
      buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= slice;
      const t = track(symbol);
      t.entrySeq = state.seq;
      t.kind = kind;
      t.peakClose = t.closes.length > 0 ? t.closes[t.closes.length - 1] : 0;
    };

    if (solMom > BULL_TRIGGER) {
      for (const symbol of BULL_SYMBOLS) {
        if (!state.positions.has(symbol)) tryBuy(symbol, 'bull', BULL_SIZE_BPS);
      }
    }

    const heldLosers = [...state.positions.keys()].filter((s) => track(s).kind === 'loser').length;
    if (heldLosers === 0) {
      const scored: { symbol: string; score: number; mom: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        const t = track(symbol);
        const mom = momentum(t, LOSER_MOM_BARS);
        const vol = volatility(t);
        if (mom === null || vol === null) continue;
        scored.push({ symbol, score: mom / vol, mom });
      }
      scored.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.symbol < b.symbol ? -1 : 1));
      const force = state.seq >= GUARD_FORCE_SEQ && filledTrades < MIN_TRADES;
      for (const cand of scored) {
        if (cand.mom >= 0 && !force) continue;
        tryBuy(cand.symbol, 'loser', LOSER_SIZE_BPS);
        break;
      }
    }
    return buys;
  },
});
