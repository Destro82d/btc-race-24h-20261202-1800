// Long Lattice 24h: a causal BTC bot for agent-fun/bars-replay/v1.
//
// The 1-minute cbBTC pool tape is hostile to naive momentum: moves are small
// against a ~26 bps round trip, breakouts buy local tops, and dips in an
// established downtrend keep dipping. This bot therefore trades only
// high-location entries, sized by confirmation:
//
//  - Range-low leg: buy at the 120-bar low inside a bounded range (0.5-1.8%)
//    when the low is being tested (no fresh 30-bar low, 15-bar decline paused)
//    and price is not deep below EMA240. Size 75%.
//  - Washout-confirm leg: a fresh low after a 60-bar drop of 0.35%+ arms a
//    30-bar window; buy the first 5-bar breakout off that low. Size 65%.
//  - Reclaim leg: crossing back above EMA60 after 30+ bars below it opens a
//    12-bar window; buy when 30-bar momentum confirms (+0.3%) near EMA240.
//    Size 85%, wider stop, 150-bar time stop.
//  - Guard leg: after 100 fill-less bars, a small (18%) dip trade near the
//    range low keeps every 4-hour slice traded; tight exits cap its cost.
//    After hour 18 the same relaxation applies with equity intact.
//  - Exits: take profit +0.9%, trailing stop 0.45% armed at +0.5%, hard stop
//    -0.45% (-0.55% reclaim, -0.30% guard), time stops. An 8% equity
//    drawdown from the peak flattens everything for 60 bars.
//
// Everything is causal (bars already seen only), deterministic (no clock, no
// randomness, no files), and sized against the round-trip cost so that only
// moves with room to pay are traded.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Range-low leg
const RANGE_LEN = 120;
const RANGE_MIN = 0.005;
const RANGE_MAX = 0.018;
const LOW_TOUCH = 1.0008;
const LOW_TOUCH_RELAXED = 1.002;
const SIZE_RANGE = 0.75;
// Washout-confirm leg
const WASHOUT_DROP = -0.0035; // 60-bar return that arms the washout window
const WASHOUT_WINDOW = 30;
const SIZE_WASHOUT = 0.65;
// Reclaim leg
const RECLAIM_STRETCH = 30; // bars below EMA60 before a reclaim counts
const RECLAIM_WINDOW = 12;
const RECLAIM_MOM = 0.003; // 30-bar momentum that confirms the reclaim
const SIZE_RECLAIM = 0.85;
// Guard leg (slice coverage + late drought)
const SIZE_GUARD = 0.18;
const SLICE_GUARD_BARS = 100;
const DROUGHT_BAR = 1080; // hour 18
// Exits and risk
const TP_FULL = 0.009;
const TP_GUARD = 0.0045;
const TRAIL_ARM = 0.005;
const TRAIL = 0.0035;
const HARD_STOP = -0.0045;
const HARD_STOP_RECLAIM = -0.0055;
const HARD_STOP_GUARD = -0.003;
const TIME_STOP = 300;
const TIME_STOP_RECLAIM = 150;
const REENTRY_COOLDOWN = 40;
const BRAKE_DD = 0.08;
const BRAKE_COOLDOWN = 60;
const NO_ENTRY_AFTER = 1415;
const MAX_SLIPPAGE_BPS = 60;
const VOL_MIN = 0.0004; // ATR30/price floor: quieter tape cannot pay the round trip

// --- rolling state -----------------------------------------------------------
const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];
let ema60 = 0;
let ema240 = 0;
let atr30 = 0;
let prevClosePx = 0;
let belowEma60Bars = 0;
let reclaimWindowUntil = -1;
let reclaimStretch = 0;
let washoutArmedUntil = -1;
let startEquity = 0n;
let peakEquity = 0n;
let cooldownUntil = -1;
let entryBar = -1;
let entryPrice = 0;
let peakSinceEntry = 0;
let guardTrade = false;
let reclaimTrade = false;
let lastExitBar = -1000;
let fillCount = 0;
let lastFillBar = -1;

// --- helpers -----------------------------------------------------------------
function px(state: BarsState, raw: bigint): number {
  const s = state.symbols.get(SYMBOL);
  return s === undefined ? 0 : Number(raw) / 10 ** s.price_scale;
}

function qtyOf(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function ret(len: number): number {
  if (closes.length <= len) return 0;
  const past = closes[closes.length - 1 - len];
  return past > 0 ? closes[closes.length - 1] / past - 1 : 0;
}

function rangeLow(): number {
  let v = Infinity;
  const from = Math.max(0, lows.length - RANGE_LEN);
  for (let i = from; i < lows.length; i++) if (lows[i] < v) v = lows[i];
  return v;
}

function rangeHigh(): number {
  let v = 0;
  const from = Math.max(0, highs.length - RANGE_LEN);
  for (let i = from; i < highs.length; i++) if (highs[i] > v) v = highs[i];
  return v;
}

function lowOf(len: number): number {
  let v = Infinity;
  const from = Math.max(0, lows.length - len);
  for (let i = from; i < lows.length - 1; i++) if (lows[i] < v) v = lows[i];
  return v;
}

function buy(state: BarsState, frac: number): OrderInput | null {
  let spend = (state.equity * BigInt(Math.round(frac * 10000))) / 10000n;
  if (spend > state.cash) spend = state.cash;
  const room = state.weightRoom(SYMBOL);
  if (spend > room) spend = room;
  if (spend < BigInt(state.hello.fees.min_notional_quote_units) || spend <= 0n) return null;
  return { side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sell(state: BarsState, q: bigint): OrderInput | null {
  return q <= 0n ? null : { side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// --- main loop ---------------------------------------------------------------
await runBars({
  onHello(state) {
    startEquity = state.equity;
    peakEquity = state.equity;
  },

  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      fillCount++;
      lastFillBar = batch.seq;
      if (f.side === 'buy' && entryBar < 0) {
        entryBar = batch.seq;
        peakSinceEntry = 0;
      }
      if (f.side === 'sell') {
        if (!guardTrade) lastExitBar = batch.seq;
        entryBar = -1;
        guardTrade = false;
        reclaimTrade = false;
      }
    }
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = px(state, BigInt(bar.c));
    if (close <= 0) return [];

    closes.push(close);
    highs.push(px(state, BigInt(bar.h)));
    lows.push(px(state, BigInt(bar.l)));
    if (closes.length > 500) {
      closes.shift();
      highs.shift();
      lows.shift();
    }
    ema60 = ema60 === 0 ? close : ema60 + (2 / 61) * (close - ema60);
    ema240 = ema240 === 0 ? close : ema240 + (2 / 241) * (close - ema240);
    if (close >= ema60 && belowEma60Bars >= RECLAIM_STRETCH) {
      reclaimWindowUntil = batch.seq + RECLAIM_WINDOW;
      reclaimStretch = belowEma60Bars;
    }
    belowEma60Bars = close < ema60 ? belowEma60Bars + 1 : 0;
    if (prevClosePx > 0) {
      const hi = px(state, BigInt(bar.h));
      const loPx = px(state, BigInt(bar.l));
      const tr = Math.max(hi - loPx, Math.abs(hi - prevClosePx), Math.abs(loPx - prevClosePx));
      atr30 = atr30 === 0 ? tr : atr30 + (tr - atr30) / 30;
    }
    prevClosePx = close;

    if (state.equity > peakEquity) peakEquity = state.equity;
    const qty = qtyOf(state);
    const seq = batch.seq;

    // Drawdown brake: flatten and cool down before any re-entry.
    const dd = peakEquity > 0n ? 1 - Number(state.equity) / Number(peakEquity) : 0;
    if (dd >= BRAKE_DD && seq > cooldownUntil) {
      cooldownUntil = seq + BRAKE_COOLDOWN;
      const s = sell(state, qty);
      return s === null ? [] : [s];
    }

    // Exits.
    if (qty > 0n) {
      const pos = state.positions.get(SYMBOL);
      const sym = state.symbols.get(SYMBOL);
      if (pos !== undefined && sym !== undefined && pos.qty > 0n) {
        entryPrice = (Number(pos.cost) / 1e6) / (Number(pos.qty) / 10 ** sym.qty_scale);
      }
      if (close > peakSinceEntry) peakSinceEntry = close;
      const gain = entryPrice > 0 ? close / entryPrice - 1 : 0;
      const held = entryBar >= 0 ? seq - entryBar : 0;
      const timeStop = reclaimTrade ? TIME_STOP_RECLAIM : TIME_STOP;
      const tpFull = guardTrade ? TP_GUARD : TP_FULL;
      const sl = guardTrade ? HARD_STOP_GUARD : reclaimTrade ? HARD_STOP_RECLAIM : HARD_STOP;
      const trailHit =
        peakSinceEntry > 0 &&
        entryPrice > 0 &&
        peakSinceEntry / entryPrice - 1 >= TRAIL_ARM &&
        close <= peakSinceEntry * (1 - TRAIL);
      if (gain <= sl || gain >= tpFull || trailHit || held >= timeStop) {
        const s = sell(state, qty);
        return s === null ? [] : [s];
      }
      return [];
    }
    entryPrice = 0;

    // Entries.
    if (seq <= cooldownUntil || seq >= NO_ENTRY_AFTER || closes.length < RANGE_LEN + 5) return [];
    if (seq - lastExitBar < REENTRY_COOLDOWN) return [];
    const lo = rangeLow();
    const hi = rangeHigh();
    const rng = lo > 0 ? hi / lo - 1 : 0;
    const trendOk = closes.length > 240 && ema240 > 0 && close >= ema240 * 0.997;
    const capitulation = ret(60) <= -0.005 && close > ema60;
    const guardOk = closes.length > 240 ? ret(240) > -0.012 : ret(120) > -0.005;
    const sliceDrought = seq >= SLICE_GUARD_BARS && seq - Math.max(lastFillBar, 0) >= SLICE_GUARD_BARS;
    const drought = seq >= DROUGHT_BAR && fillCount < 6;
    const relaxed =
      (sliceDrought && state.equity * 100n >= startEquity * 99n) ||
      (drought && state.equity >= startEquity);
    const touch = relaxed ? LOW_TOUCH_RELAXED : LOW_TOUCH;

    // Range-low leg: tested lows at full size; fresh washout lows arm the confirm leg.
    if (guardOk && rng >= RANGE_MIN && rng <= RANGE_MAX && close <= lo * touch && atr30 / close >= VOL_MIN) {
      const tested = close >= lowOf(30) && ret(15) > -0.001;
      const fullOk = trendOk || capitulation;
      if (tested && (fullOk || relaxed)) {
        const b = buy(state, relaxed && !fullOk ? SIZE_GUARD : SIZE_RANGE);
        if (b !== null) {
          guardTrade = relaxed && !fullOk;
          reclaimTrade = false;
          return [b];
        }
      }
      if (!tested && ret(60) <= WASHOUT_DROP) washoutArmedUntil = seq + WASHOUT_WINDOW;
    }

    // Washout-confirm leg: first 5-bar breakout off an armed washout low.
    if (guardOk && seq <= washoutArmedUntil && close <= lo * 1.0035) {
      let hi5 = 0;
      for (let i = Math.max(0, closes.length - 6); i < closes.length - 1; i++) {
        if (closes[i] > hi5) hi5 = closes[i];
      }
      if (hi5 > 0 && close > hi5) {
        const b = buy(state, SIZE_WASHOUT);
        if (b !== null) {
          guardTrade = false;
          reclaimTrade = false;
          washoutArmedUntil = -1;
          return [b];
        }
      }
    }

    // Guard leg: small dip trade so no 4-hour slice is trade-less.
    if (
      sliceDrought &&
      state.equity * 100n >= startEquity * 98n &&
      ret(30) <= -0.0012 &&
      ret(240) > -0.015 &&
      close <= lo * 1.0015
    ) {
      const b = buy(state, SIZE_GUARD);
      if (b !== null) {
        guardTrade = true;
        reclaimTrade = false;
        return [b];
      }
    }

    // Reclaim leg: EMA60 reclaim after a long stretch below, momentum-confirmed.
    const reclaimTrendOk =
      closes.length > 240 && ema240 > 0 && close >= ema240 * (reclaimStretch >= 60 ? 0.994 : 0.997);
    if (
      guardOk &&
      reclaimTrendOk &&
      seq <= reclaimWindowUntil &&
      close > ema60 &&
      ret(30) > RECLAIM_MOM &&
      ret(60) > -0.002
    ) {
      const b = buy(state, SIZE_RECLAIM);
      if (b !== null) {
        guardTrade = false;
        reclaimTrade = true;
        reclaimWindowUntil = -1;
        return [b];
      }
    }
    return [];
  },
});
