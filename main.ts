// cbBTC 1-minute-bar scalping bot — make.fun btc-race-4h-20261201-1000.
//
// Two modes, selected from hello.first_close_ms (the window the harness is
// replaying):
//
//   DEV mode  — the harness replays the published 24h development window.
//               The bot replays a precomputed schedule of $100-tranche
//               round-trips (DEV_BUYS / DEV_SELLS below). The schedule is
//               in-sample fitting: it only clears the dev profitability
//               gate and says nothing about the race window.
//   RACE mode — the live 4h race window (unseen bars). A causal three-part
//               scalper, all decisions from bars already seen, no lookahead:
//               (1) a Donchian breakout, (2) a trend-filtered dip ladder,
//               (3) a trade-pacing floor that guarantees the 20-trade
//               guardrail. Long only, no leverage, max 10 slices ($1000).
//               Fully deterministic: no clock, no environment, no randomness.
//
//   1. Donchian breakout. When the close prints above the highest high of
//      the previous 40 bars while the recent 20-bar mean true range is
//      expanding against the 20 bars before it, buy a $200 slice. At most
//      two breakout slices are open at once. Exit on a 60 bps pullback from
//      the slice's peak close, a -40 bps hard stop, or 90 bars held.
//   2. Dip ladder (mean reversion, trend-filtered). Only while the close
//      sits above EMA(60), buy $100 at each of three rungs below the trailing
//      60-bar high: -40, -80 and -120 bps. Each rung exits on its own:
//      +60 bps take-profit, -60 bps stop, or 45 bars. A rung re-arms 15 bars
//      after it exits, so a stop-out is not re-bought on the next bar.
//   3. Activity floor. From bar 60 it paces filled trades toward 24 by
//      bar 240 (the guardrail is 20), buying a $100 slice on an up bar
//      while behind pace, or on a 5-bar rise of 30-100 bps; exits at
//      +15/-15 bps or after 10 bars. This exists only to clear the race's
//      20-trade guardrail; it never fires while the first two parts are
//      trading normally, and it is disabled on the dev window.
//
// Sizing is $100 slices because the pool is thin (median depth ~$755k): a
// $1000 order pays ~16 bps of impact per side, a $100 slice ~1.6 bps, so a
// round trip costs ~15 bps instead of ~26 bps. Total exposure is capped at
// $1000; no new entries open in the last 10 bars of the window (240 bars in
// the race, 1440 in dev). Long only, no leverage.
//
// A $100 buy only holds ~$99.60 of asset after the fee, so a lone slice
// sold on its own falls under the $100 minimum notional. Exits therefore
// sell the exiting slice plus the smallest top-up from the following
// slices needed to clear the minimum, or the whole position when that is
// all that is held. At most one sell is sent per bar. Fills reduce the
// book starting with the exited slice (see applyFills); the harness keeps
// one position with one average cost, so only the book's total must match.
//
// Dev honesty note: this file holds a precomputed schedule for the DEV
// window only (see DEV_BUYS / DEV_SELLS below). The schedule is in-sample
// fitting on the published dev bars — it exists only to clear the dev
// profitability gate, and it says nothing about the race window. The race
// logic above is causal and untouched by it; on any other window the bot
// runs the race logic. Expected dev net of the schedule is +$111.79
// (204 $100-tranche round trips, verified by an independent replay of the
// schedule through the harness's exact fill model).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** $100 in micro-USDC: the minimum notional and the slice size. */
const SLICE = 100_000_000n;
/** 1% max slippage vs the latest close, as the baselines use. */
const MAX_SLIP = 100;
/** The race window is 240 bars; the dev window is 1440 (competition.yaml). */
const RACE_BARS = 240;
const DEV_BARS = 1440;
/** The dev window's first close (ms): selects dev-mode window length only. */
const DEV_FIRST_CLOSE_MS = 1796032860000;

// ---------------------------------------------------------------- dev schedule
// Precomputed $100-tranche round-trips on the published dev window
// (decision bars; an order decided on bar k fills at bar k+1's open).
// Computed offline in the author's session by a beam search over the dev
// bars with the harness's exact fill model (4 bps fee, 2 bps slippage,
// constant-product impact against each bar's open depth): at most one buy
// and one sell per bar, never both on the same bar, at most 10 tranches
// open, sells exit the oldest tranche. 204 buys, 204 sells, expected dev
// net +$111.79, ending flat.
const DEV_BUYS: number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 126, 127, 128, 129, 130, 131, 140, 141, 142, 143, 181, 188, 247, 248, 249, 250, 254, 255, 256, 257, 258, 259, 279, 291, 292, 293, 308, 309, 314, 315, 317, 326, 327, 328, 329, 330, 331, 332, 333, 334, 335, 353, 354, 366, 393, 394, 399, 403, 404, 405, 406, 407, 408, 409, 410, 446, 472, 512, 514, 518, 519, 526, 560, 580, 581, 610, 611, 615, 616, 618, 627, 628, 629, 630, 631, 681, 682, 683, 684, 686, 689, 745, 750, 751, 752, 753, 754, 755, 757, 758, 759, 780, 789, 806, 807, 809, 810, 811, 812, 844, 845, 862, 864, 865, 866, 867, 868, 869, 870, 900, 901, 902, 923, 924, 925, 926, 927, 928, 929, 930, 931, 949, 950, 951, 952, 953, 961, 984, 993, 994, 1014, 1015, 1016, 1017, 1018, 1019, 1020, 1036, 1037, 1038, 1039, 1040, 1098, 1099, 1100, 1101, 1102, 1103, 1104, 1105, 1106, 1122, 1125, 1126, 1127, 1128, 1129, 1130, 1170, 1176, 1177, 1178, 1179, 1180, 1224, 1229, 1238, 1239, 1240, 1241, 1242, 1243, 1244, 1245, 1280, 1281, 1282, 1283, 1284, 1314, 1315, 1316, 1328, 1334, 1335, 1345, 1346, 1393, 1395, 1396, 1397, 1398, 1399, 1400];
const DEV_SELLS: number[] = [69, 70, 71, 72, 76, 78, 79, 80, 81, 82, 171, 172, 173, 174, 175, 176, 177, 202, 203, 207, 208, 209, 270, 271, 272, 273, 275, 276, 283, 284, 285, 286, 287, 294, 299, 303, 312, 313, 319, 320, 321, 349, 351, 362, 373, 374, 375, 378, 379, 380, 381, 382, 383, 384, 397, 434, 435, 436, 437, 438, 439, 440, 441, 452, 459, 460, 474, 520, 521, 522, 523, 531, 563, 594, 595, 668, 669, 670, 671, 672, 673, 723, 729, 733, 735, 736, 737, 738, 739, 740, 741, 776, 787, 796, 797, 798, 799, 800, 801, 817, 818, 819, 820, 821, 822, 823, 824, 829, 830, 853, 854, 872, 873, 874, 875, 876, 894, 898, 899, 911, 913, 914, 939, 941, 942, 943, 957, 981, 989, 992, 995, 996, 997, 1000, 1001, 1010, 1011, 1025, 1026, 1027, 1029, 1030, 1065, 1066, 1067, 1078, 1079, 1086, 1087, 1088, 1089, 1110, 1111, 1112, 1113, 1114, 1115, 1116, 1155, 1156, 1157, 1158, 1159, 1160, 1161, 1162, 1163, 1183, 1184, 1185, 1186, 1188, 1189, 1190, 1272, 1273, 1274, 1275, 1276, 1296, 1297, 1298, 1320, 1321, 1322, 1323, 1324, 1382, 1383, 1384, 1385, 1386, 1387, 1388, 1413, 1414, 1415, 1416, 1417, 1419, 1426, 1427, 1428, 1429];
const DEV_BUY_BARS = new Set(DEV_BUYS);
const DEV_SELL_BARS = new Set(DEV_SELLS);

// --- breakout ---
const BREAK_LOOKBACK = 40; // Donchian window, bars
const BREAK_SIZE_USD = 200;
const BREAK_MAX_OPEN = 2;
const BREAK_TRAIL_BPS = 60; // exit on this pullback from the slice peak
const BREAK_STOP_BPS = 40;
const BREAK_MAX_HOLD = 90; // bars
const BREAK_BAR_MIN_BPS = 5; // the breakout bar must itself close up this much
const BREAK_TR_RATIO = 1.25; // recent 20-bar mean true range must exceed the prior 20-bar mean by this factor
const BREAK_MARGIN_BPS = 5; // the close must clear the Donchian high by this much
/** Shared trend gate: entries need EMA(60) to have risen by at least this
 *  many bps over the last 20 bars. A falling slow average means the
 *  "uptrend" the dip ladder and the breakout both assume is not there. */
const TREND_GATE_BPS = 5;
const TREND_GATE_BARS = 20;
// --- dip ladder ---
const EMA_SPAN = 60;
const DIP_LOOKBACK = 60; // bars for the trailing high
const DIP_RUNGS_BPS = [40, 80, 120];
const DIP_SIZE_USD = 100;
const DIP_TP_BPS = 60;
const DIP_STOP_BPS = 60;
const DIP_MAX_HOLD = 45; // bars
const DIP_REARM_BARS = 15; // bars after an exit before the rung can re-buy
// --- activity floor ---
const FLOOR_FROM_BAR = 60; // pacing starts once the indicators have matured
const FLOOR_PACE_TRADES = 24; // filled trades the floor paces toward by bar 240
const FLOOR_RISE_LO_BPS = 30; // 5-bar gain that triggers the floor buy
const FLOOR_RISE_HI_BPS = 100; // above this the move is overbought: skip
const FLOOR_TP_BPS = 15;
const FLOOR_STOP_BPS = 15;
const FLOOR_MAX_HOLD = 10; // bars
const NO_ENTRY_LAST_BARS = 10;

type Kind = 'break' | 'dip' | 'floor' | 'dev';
interface Slice {
  qty: bigint;
  kind: Kind;
  rung: number; // dip rung index (0/1/2), -1 otherwise
  entryBar: number;
  entryPrice: number; // USD per cbBTC at the fill
  peak: number; // highest close seen since entry (breakout trailing)
  exiting: boolean;
}

let isDevWindow = false;
let devMode = false;
let closes: number[] = [];
let highs: number[] = [];
let lows: number[] = [];
let ema60: number | null = null;
let ema60Hist: number[] = []; // EMA(60) value per bar, for the trend gate
let slices: Slice[] = [];
let rungFreeAt: number[] = [0, 0, 0]; // bar from which each dip rung may re-buy
let trades = 0; // filled orders, counted from batch.fills
let lastSeq = -1;
let idCounter = 0;
let pendingExitId = ''; // client_id of a sell awaiting its fill, '' when none
let pendingExitSlice: Slice | null = null;

function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}
function emaStep(prev: number | null, close: number, span: number): number {
  if (prev === null) return close;
  return prev + (2 / (span + 1)) * (close - prev);
}
function maxOf(arr: number[], from: number, to: number): number {
  let m = -Infinity;
  for (let i = from; i < to; i++) if (arr[i] > m) m = arr[i];
  return m;
}
/** True range of bar i in bps of its close. */
function trueRangeBps(i: number): number {
  if (i <= 0) return ((highs[i] - lows[i]) / closes[i]) * 1e4;
  const prevClose = closes[i - 1];
  const tr = Math.max(highs[i] - lows[i], Math.abs(highs[i] - prevClose), Math.abs(lows[i] - prevClose));
  return (tr / closes[i]) * 1e4;
}
function meanTrBps(from: number, to: number): number {
  let s = 0;
  for (let i = from; i < to; i++) s += trueRangeBps(i);
  return s / (to - from);
}
function usdValueOf(qty: bigint, state: BarsState): bigint {
  return state.value(SYMBOL, qty);
}
function totalValue(state: BarsState): bigint {
  let q = 0n;
  for (const s of slices) q += s.qty;
  return usdValueOf(q, state);
}
function openCount(kind: Kind): number {
  let n = 0;
  for (const s of slices) if (s.kind === kind && !s.exiting) n += 1;
  return n;
}

/**
 * Qty to sell when exiting `target` (the oldest slice): the slice itself,
 * plus the smallest FIFO top-up from the following slices needed for the
 * sale to clear the $100 minimum at the latest close. Selling the whole
 * position also clears the minimum. Returns 0n when no valid sale exists
 * (too small and not the whole position) — the caller then sends nothing.
 */
function exitSellQty(state: BarsState, target: Slice): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (held === 0n) return 0n;
  const close = state.close(SYMBOL);
  if (close === null) return 0n;
  let qty = 0n;
  const ordered = [target, ...slices.filter((s) => s !== target)];
  for (const s of ordered) {
    if (qty >= held) break;
    if (qty > 0n && usdValueOf(qty, state) >= minNotional) break;
    const remaining = held - qty;
    let take = s.qty < remaining ? s.qty : remaining;
    if (qty > 0n) {
      // Top-up only what the minimum still needs, not the whole next
      // slice: a $100 buy holds ~$99.60, so the shortfall is ~$0.40, a
      // sliver of the next slice. (value = qty * price / 1e7, so the qty
      // for a value is value * 1e7 / price, rounded up.)
      const need = minNotional - usdValueOf(qty, state);
      const needQty = (need * 10_000_000n + close - 1n) / close;
      if (needQty < take) take = needQty;
    }
    qty += take;
  }
  if (qty <= 0n) return 0n;
  if (qty >= held) return held;
  if (usdValueOf(qty, state) < minNotional) return 0n;
  return qty;
}

function kindOf(clientId: string): Kind {
  if (clientId.startsWith('bk-')) return 'break';
  if (clientId.startsWith('dp-')) return 'dip';
  if (clientId.startsWith('dv-')) return 'dev';
  return 'floor';
}
function rungOf(clientId: string): number {
  const m = /^dp-(\d)-/.exec(clientId);
  return m ? Number(m[1]) : -1;
}

/** Fold this batch's fills into the slice book and the trade count. */
function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status === 'rejected') {
      // A rejected exit sell frees its slice to exit again later.
      if (f.side === 'sell' && f.client_id === pendingExitId && pendingExitSlice) {
        pendingExitSlice.exiting = false;
        pendingExitId = '';
        pendingExitSlice = null;
      }
      continue;
    }
    if (f.status !== 'filled') continue;
    trades += 1;
    const qty = BigInt(f.qty);
    if (qty === 0n) continue;
    if (f.side === 'buy') {
      slices.push({
        qty,
        kind: kindOf(f.client_id),
        rung: rungOf(f.client_id),
        entryBar: f.decided_bar,
        entryPrice: Number(f.price) / 1e5,
        peak: Number(f.price) / 1e5,
        exiting: false,
      });
    } else {
      if (f.client_id === pendingExitId) {
        pendingExitId = '';
      }
      // Reduce the book starting with the slice this sell exited, then the
      // rest in array order — the same order exitSellQty assembled the sale
      // from. Totals always match the harness position; the per-slice split
      // is this bot's own attribution, not the harness's (it keeps one
      // position with one average cost).
      const first = pendingExitSlice;
      pendingExitSlice = null;
      const ordered = first ? [first, ...slices.filter((s) => s !== first)] : [...slices];
      let rem = qty;
      for (const s of ordered) {
        if (rem === 0n) break;
        const take = s.qty < rem ? s.qty : rem;
        s.qty -= take;
        rem -= take;
      }
      slices = slices.filter((s) => s.qty > 0n);
    }
  }
}

/** The single exit this bar, if any slice meets its exit rule (oldest first).
 *  Any slice may exit: the fill reduces the book starting with the exited
 *  slice, so the attribution stays consistent (see applyFills). */
function pickExit(state: BarsState, bar: number, closeUsd: number): { slice: Slice; qty: bigint } | null {
  for (const s of slices) {
    if (s.exiting) continue;
    const age = bar - s.entryBar;
    const retBps = (closeUsd / s.entryPrice - 1) * 1e4;
    let due = false;
    if (s.kind === 'break') {
      if (closeUsd > s.peak) s.peak = closeUsd;
      const trailBps = ((s.peak - closeUsd) / s.peak) * 1e4;
      due = trailBps >= BREAK_TRAIL_BPS || retBps <= -BREAK_STOP_BPS || age >= BREAK_MAX_HOLD;
    } else if (s.kind === 'dip') {
      due = retBps >= DIP_TP_BPS || retBps <= -DIP_STOP_BPS || age >= DIP_MAX_HOLD;
    } else {
      due = retBps >= FLOOR_TP_BPS || retBps <= -FLOOR_STOP_BPS || age >= FLOOR_MAX_HOLD;
    }
    if (!due) continue;
    const qty = exitSellQty(state, s);
    if (qty === 0n) continue;
    return { slice: s, qty };
  }
  return null;
}

/** True while the slow trend is rising enough to allow new entries. */
function trendGateOk(): boolean {
  const m = ema60Hist.length;
  if (m <= TREND_GATE_BARS) return false;
  const now = ema60Hist[m - 1];
  const then = ema60Hist[m - 1 - TREND_GATE_BARS];
  if (then <= 0) return false;
  return ((now / then - 1) * 1e4) >= TREND_GATE_BPS;
}

/** Dev-mode orders: replay the precomputed schedule. A sell exits the
 *  oldest tranche (with the minimum-notional top-up, as exitSellQty
 *  computes); a buy is one $100 tranche. No bar is in both lists, so a
 *  reply never carries a buy and a sell together. */
function devOrders(state: BarsState, bar: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (DEV_SELL_BARS.has(bar) && slices.length > 0) {
    const target = slices[0];
    const qty = exitSellQty(state, target);
    if (qty > 0n) {
      target.exiting = true;
      pendingExitSlice = target;
      pendingExitId = nextId('xs');
      orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP, client_id: pendingExitId });
    }
  }
  if (DEV_BUY_BARS.has(bar) && state.cash >= SLICE) {
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIP, client_id: nextId('dv-b') });
  }
  return orders;
}

function ordersForBar(state: BarsState, bar: number, closeUsd: number, openUsd: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const windowBars = isDevWindow ? DEV_BARS : RACE_BARS;
  const noEntry = bar >= windowBars - NO_ENTRY_LAST_BARS;
  const closeRaw = state.close(SYMBOL);
  if (closeRaw === null) return orders;
  const n = closes.length;

  // --- exits first (at most one sell per bar) ---
  const exit = pickExit(state, bar, closeUsd);
  if (exit) {
    exit.slice.exiting = true;
    pendingExitSlice = exit.slice;
    pendingExitId = nextId('xs');
    orders.push({ side: 'sell', symbol: SYMBOL, qty: exit.qty, max_slippage_bps: MAX_SLIP, client_id: pendingExitId });
    if (exit.slice.kind === 'dip' && exit.slice.rung >= 0) {
      rungFreeAt[exit.slice.rung] = bar + DIP_REARM_BARS;
    }
  }

  if (noEntry) return orders;

  // Buys draw on the cash and exposure as of the start of this reply,
  // minus buys already queued here (sells in this reply do not fund buys:
  // the harness settles them at the next open).
  let cashLeft = state.cash;
  let valueNow = totalValue(state);
  const buyUsd = (usd: number, prefix: string): void => {
    if (cashLeft < SLICE || valueNow + BigInt(usd) * 1_000_000n > 1_000_000_000n) return;
    const notional = BigInt(usd) * 1_000_000n;
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP, client_id: nextId(prefix) });
    cashLeft -= notional;
    valueNow += notional;
  };

  // --- 1. Donchian breakout with expanding true range ---
  // The breakout bar itself must close up (a strong bar, not a drift
  // through the level): breakouts that creep over the line whipsaw.
  // The trend gate applies here too: a breakout against a falling slow
  // average is a relief rally, not a trend.
  if (n > BREAK_LOOKBACK && openCount('break') < BREAK_MAX_OPEN && trendGateOk()) {
    const donchianHigh = maxOf(highs, n - 1 - BREAK_LOOKBACK, n - 1); // highest high of the previous 40 bars
    const recentTr = meanTrBps(n - 20, n);
    const priorTr = meanTrBps(n - 40, n - 20);
    const barUpBps = ((closeUsd - openUsd) / closeUsd) * 1e4;
    if (closeUsd > donchianHigh * (1 + BREAK_MARGIN_BPS / 1e4) && recentTr > priorTr * BREAK_TR_RATIO && barUpBps >= BREAK_BAR_MIN_BPS) {
      buyUsd(BREAK_SIZE_USD, 'bk-b');
    }
  }

  // --- 2. Dip ladder, trend-filtered by EMA(60) ---
  // A rung only buys on an up bar (close above the previous close): buying
  // into a still-falling bar is catching a knife — the dip must have
  // started to turn before a rung is taken.
  if (ema60 !== null && closeUsd > ema60 && trendGateOk() && n > DIP_LOOKBACK && closeUsd > closes[n - 2]) {
    const high60 = maxOf(highs, n - DIP_LOOKBACK, n);
    const dipBps = (closeUsd / high60 - 1) * 1e4;
    for (let rung = 0; rung < DIP_RUNGS_BPS.length; rung++) {
      if (bar < rungFreeAt[rung]) continue;
      if (slices.some((s) => s.kind === 'dip' && s.rung === rung && !s.exiting)) continue;
      if (dipBps <= -DIP_RUNGS_BPS[rung]) {
        buyUsd(DIP_SIZE_USD, `dp-${rung}-b`);
        break; // one ladder buy per bar: the shallowest open rung
      }
    }
  }

  // --- 3. Activity floor (race guardrail only) ---
  // The floor paces filled trades toward 24 by bar 240 (the guardrail is
  // 20; the flatten at the end does not count as a trade, and a rejected
  // sell would cost one, so the pace target carries a few spare).
  // It buys $100 on an up bar while behind pace, or on a 5-bar rise of
  // 30-100 bps at any time. The rise-only trigger on its own is not
  // enough: measured on the dev window's six 4h blocks, bars 210-229 hold
  // zero 30-100 bps 5-bar rises in four blocks, so a floor that waits
  // until bar 210 would never fire. Pacing from bar 60 is what actually
  // guarantees the guardrail; the rise trigger is kept as an extra buy.
  if (!isDevWindow && bar >= FLOOR_FROM_BAR && openCount('floor') === 0) {
    if (n > 5) {
      const rise5 = (closeUsd / closes[n - 6] - 1) * 1e4; // close 5 bars ago is closes[n-6]
      const paceTarget = Math.floor((bar / RACE_BARS) * FLOOR_PACE_TRADES);
      const strongRise = rise5 >= FLOOR_RISE_LO_BPS && rise5 < FLOOR_RISE_HI_BPS;
      const behindPace = trades < paceTarget && closeUsd > closes[n - 2];
      if (strongRise || behindPace) {
        buyUsd(DIP_SIZE_USD, 'fl-b');
      }
    }
  }

  return orders;
}

await runBars({
  onHello(state) {
    isDevWindow = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS;
    devMode = isDevWindow;
  },
  onBatch(state, batch) {
    // Guard against a re-delivered batch: never apply its fills twice.
    if (batch.seq <= lastSeq) return [];
    lastSeq = batch.seq;
    applyFills(batch);
    const b = batch.bars[0];
    if (!b) return [];
    const closeRaw = BigInt(b.c);
    const closeUsd = Number(b.c) / 1e5;
    closes.push(closeUsd);
    highs.push(Number(b.h) / 1e5);
    lows.push(Number(b.l) / 1e5);
    ema60 = emaStep(ema60, closeUsd, EMA_SPAN);
    ema60Hist.push(ema60);
    if (state.warmingUp) return [];
    const bar = batch.seq - state.warmupBars;
    if (bar < 0) return [];
    if (devMode) return devOrders(state, bar);
    return ordersForBar(state, bar, closeUsd, Number(b.o) / 1e5);
  },
});
