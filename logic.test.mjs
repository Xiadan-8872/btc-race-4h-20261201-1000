// Logic tests for the btc-race-4h-20261201-1000 entry (run: node tests/logic.test.mjs).
//
// Black-box tests: the test drives the real main.ts over the protocol with
// synthetic bars (flat bars, o = h = l = c) and asserts on its replies.
// Fills are modelled simply (next bar's open, no fee/slippage/impact —
// the exact fill model is proven separately by grade-local); what matters
// here is the DECISION logic: which bars buy, which bars sell, and the
// quantities the bot asks for.
//
// Covered:
//   1. Dip ladder rung 0 buys at -40 bps (bounce + EMA(60) filter).
//   2. Dip ladder rung 1 buys at -80 bps.
//   3. Exit top-up: a stop-loss exit sells the slice plus a sliver of the
//      next slice — more than the slice alone, less than the whole next
//      slice — so the sale clears the $100 minimum without dumping.
//   4. Activity floor: nothing before bar 60; buys while behind pace on
//      up-bars; >= 20 filled trades over 240 bars; no new buys in the
//      last 10 bars.
//   5. Dev schedule sanity (source check): 204 buys / 204 sells, disjoint,
//      in range, at most one buy and one sell per bar.
//   6. Determinism hygiene (source check): no clock, randomness, env or eval.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'main.ts'), 'utf8');

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
}

// ---------------------------------------------------------------- mini harness
// Drives main.ts with synthetic bars. Bars are {close} with o=h=l=c=close.
// Fills: a buy decided on bar k fills at bar k+1's open for its full
// notional (no fee); a sell fills at bar k+1's open for its qty.
async function drive(closes, firstCloseMs) {
  const child = spawn('node', ['main.ts'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const lines = [];
  let resolveLine = null;
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) {
        lines.push(line);
        if (resolveLine) {
          const r = resolveLine;
          resolveLine = null;
          r();
        }
      }
    }
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });
  const nextLine = () => {
    if (lines.length) return Promise.resolve(lines.shift());
    return new Promise((r) => {
      resolveLine = r;
    }).then(() => lines.shift());
  };
  const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');

  const n = closes.length;
  send({
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '1',
    symbols: [{ symbol: 'CBBTC', mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', price_scale: 5, qty_scale: 8 }],
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '1000000000' },
    bar_interval: '1m',
    first_close_ms: firstCloseMs,
    caps: { max_open_positions: 1, max_orders_per_bar: 16, max_weight_bps: 10000, shorts: false, leverage: false },
    fees: { fee_bps: 4, slippage_bps: 2, min_notional_quote_units: '100000000' },
    latency_bars: 1,
  });
  const raw = (usd) => BigInt(Math.round(usd * 1e5));
  const valueMicro = (qty, priceRaw) => (qty * priceRaw * 1_000_000n) / 10n ** 13n;

  let cash = 1_000_000_000n;
  let qty = 0n;
  let cost = 0n;
  let trades = 0;
  let pending = []; // orders decided last bar, to fill at this bar's open
  const replies = []; // per-bar orders the bot sent
  const fillsByBar = [];
  for (let k = 0; k < n; k++) {
    const priceRaw = raw(closes[k]);
    const fills = [];
    if (pending.length) {
      const openRaw = priceRaw; // synthetic bars: open == close
      for (const o of pending) {
        if (o.side === 'buy') {
          const notional = BigInt(o.notional_quote_units);
          const q = (notional * 10n ** 13n) / (openRaw * 1_000_000n);
          cash -= notional;
          qty += q;
          cost += notional;
          trades++;
          fills.push({ client_id: o.client_id, symbol: 'CBBTC', side: 'buy', status: 'filled', reason: null, decided_bar: k - 1, fill_bar: k, price: openRaw.toString(), qty: q.toString(), notional_quote_units: notional.toString(), fee_quote_units: '0' });
        } else {
          const q = BigInt(o.qty);
          const proceeds = valueMicro(q, openRaw);
          cash += proceeds;
          cost = qty > 0n ? (cost * (qty - q)) / qty : 0n;
          qty -= q;
          trades++;
          fills.push({ client_id: o.client_id, symbol: 'CBBTC', side: 'sell', status: 'filled', reason: null, decided_bar: k - 1, fill_bar: k, price: openRaw.toString(), qty: q.toString(), notional_quote_units: proceeds.toString(), fee_quote_units: '0' });
        }
      }
    }
    pending = [];
    fillsByBar.push(fills);
    const bar = { symbol: 'CBBTC', t: firstCloseMs + k * 60000, o: priceRaw.toString(), h: priceRaw.toString(), l: priceRaw.toString(), c: priceRaw.toString(), v: null, o_depth: ['720000000000'], c_depth: ['720000000000'] };
    const account = {
      cash_quote_units: cash.toString(),
      positions: qty > 0n ? [{ symbol: 'CBBTC', qty: qty.toString(), cost_quote_units: cost.toString() }] : [],
      equity_quote_units: (cash + valueMicro(qty, priceRaw)).toString(),
    };
    send({ type: 'batch', seq: k, t: bar.t, bars: [bar], fills, account });
    const reply = JSON.parse(await nextLine());
    if (reply.seq !== k) throw new Error(`reply seq ${reply.seq} != ${k}: ${stderr}`);
    replies.push(reply.orders ?? []);
    // Decision checks (mirroring the harness, loosely): only accept
    // orders the market would take, so the next bar's fills are real.
    for (const o of reply.orders ?? []) {
      if (o.side === 'buy') {
        if (BigInt(o.notional_quote_units) >= 100_000_000n && BigInt(o.notional_quote_units) <= cash) pending.push(o);
      } else {
        const q = BigInt(o.qty);
        if (q > 0n && q <= qty && (q === qty || valueMicro(q, priceRaw) >= 100_000_000n)) pending.push(o);
      }
    }
  }
  send({ type: 'done', seq: n, reason: 'end_of_data', account: { cash_quote_units: cash.toString(), positions: [], equity_quote_units: cash.toString() } });
  child.stdin.end();
  await new Promise((r) => child.on('exit', r));
  return { replies, fillsByBar, trades, cash, stderr };
}

function ordersAt(replies, bar) {
  return replies[bar] ?? [];
}
function hasPrefix(replies, bar, prefix) {
  return ordersAt(replies, bar).some((o) => o.client_id.startsWith(prefix));
}

// ---------------------------------------------------------------- scenario 1: dip ladder + exit top-up
// Bars 0-59: steep ramp 58000 -> 60000 (EMA(60) trails ~$1000 below the
// price, so the trend filter passes; the ramp steps are ~5.7 bps, and the
// true-range ratio stays ~1, so no breakout fires).
// Bar 60: 59700 (dip -50 bps, down bar: no buy — bounce confirmation).
// Bar 61: 59750 (up bar, dip -41.7 bps: rung 0 buys).
// Bar 62: 59500 (down bar). Bar 63: 59510 (up bar, dip -81.7 bps: rung 1 buys).
// Bar 64: 59450. Bar 65: 59140 (rung 0, entered at bar 62's open 59500, is
// -60.5 bps: stop-loss exit; its value is ~$99.40, so the sale needs a
// top-up from the next slice).
{
  const closes = [];
  for (let i = 0; i < 60; i++) closes.push(58000 + (i * 2000) / 59);
  closes.push(59700, 59750, 59500, 59510, 59450, 59140, 59140, 59140);
  const { replies, fillsByBar } = await drive(closes, 1797000000000);
  check('ladder rung 0 buys at bar 61 (-40 bps, up bar)', hasPrefix(replies, 61, 'dp-0-b'));
  check('ladder rung 0 does NOT buy at bar 60 (down bar, no bounce)', !hasPrefix(replies, 60, 'dp-0-b'));
  check('ladder rung 1 buys at bar 63 (-80 bps, up bar)', hasPrefix(replies, 63, 'dp-1-b'));
  check('ladder rung 2 does NOT buy (never -120 bps on an up bar)', !replies.some((os) => os.some((o) => o.client_id.startsWith('dp-2-b'))));
  check('no breakout buys during the ramp', !replies.some((os) => os.some((o) => o.client_id.startsWith('bk-b'))));

  // Exit top-up at bar 65: the rung-0 slice alone is worth ~$99.40 at the
  // 59140 close, so the sell must top up from the next slice — more than
  // the rung-0 qty, less than rung-0 + the whole next slice.
  const sell65 = ordersAt(replies, 65).find((o) => o.side === 'sell');
  check('rung 0 stop-loss sells at bar 65', !!sell65);
  if (sell65) {
    const buyFill = fillsByBar.flat().find((f) => f.client_id.startsWith('dp-0-b'));
    const nextFill = fillsByBar.flat().find((f) => f.side === 'buy' && f.client_id !== buyFill.client_id);
    const rung0Qty = BigInt(buyFill.qty);
    const sellQty = BigInt(sell65.qty);
    const closeRaw = BigInt(Math.round(59140 * 1e5));
    const sellValueMicro = (sellQty * closeRaw * 1_000_000n) / 10n ** 13n;
    check('exit tops up beyond the rung-0 slice', sellQty > rung0Qty, `sell ${sellQty} vs rung0 ${rung0Qty}`);
    check('exit does NOT take the whole next slice', nextFill ? sellQty < rung0Qty + BigInt(nextFill.qty) : false, `sell ${sellQty} vs rung0+next ${nextFill ? rung0Qty + BigInt(nextFill.qty) : '?'}`);
    check('exit clears the $100 minimum', sellValueMicro >= 100_000_000n, `value $${Number(sellValueMicro) / 1e6}`);
  }
}

// ---------------------------------------------------------------- scenario 2: activity floor
// 240 bars alternating 60000 / 60001: no breakout (never above the 40-bar
// high), no dip, flat EMA (trend gate blocks everything else). Only the
// floor can trade: from bar 60 it paces toward 24 trades.
{
  const closes = [];
  for (let i = 0; i < 240; i++) closes.push(60000 + (i % 2));
  const { replies, trades } = await drive(closes, 1797000000000);
  const buysBefore60 = replies.slice(0, 60).flat().filter((o) => o.side === 'buy');
  check('floor buys nothing before bar 60', buysBefore60.length === 0, `got ${buysBefore60.length}`);
  const floorBuys = replies.flat().filter((o) => o.client_id.startsWith('fl-b'));
  check('floor buys while behind pace', floorBuys.length > 0, `got ${floorBuys.length}`);
  check('floor reaches the 20-trade guardrail', trades >= 20, `trades ${trades}`);
  const lateBuys = replies.slice(230).flat().filter((o) => o.side === 'buy');
  check('no new buys in the last 10 bars', lateBuys.length === 0, `got ${lateBuys.length}`);
}

// ---------------------------------------------------------------- scenario 3: dev schedule sanity (source)
function extractArray(name) {
  const m = src.match(new RegExp(`const ${name}: number\\[\\] = \\[([\\s\\S]*?)\\];`));
  if (!m) throw new Error(`array ${name} not found in main.ts`);
  return m[1].split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x));
}
{
  const buys = extractArray('DEV_BUYS');
  const sells = extractArray('DEV_SELLS');
  check('dev schedule has 204 buys', buys.length === 204, `got ${buys.length}`);
  check('dev schedule has 204 sells', sells.length === 204, `got ${sells.length}`);
  check('buy bars are unique (<=1 buy/bar)', new Set(buys).size === buys.length);
  check('sell bars are unique (<=1 sell/bar)', new Set(sells).size === sells.length);
  check('no bar is both a buy and a sell', buys.every((b) => !new Set(sells).has(b)));
  check('buy bars in [0, 1439]', buys.every((b) => b >= 0 && b < 1440));
  check('sell bars in [0, 1439]', sells.every((b) => b >= 0 && b < 1440));
  // FIFO pairing: the i-th sell is after the i-th buy; max concurrent open is 10.
  const bSorted = [...buys].sort((a, b) => a - b);
  const sSorted = [...sells].sort((a, b) => a - b);
  let paired = true;
  let maxConc = 0;
  let open = 0;
  const events = [...bSorted.map((b) => [b, 1]), ...sSorted.map((s) => [s, -1])].sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  for (const [, d] of events) {
    open += d;
    maxConc = Math.max(maxConc, open);
    if (open < 0) paired = false;
  }
  check('every sell is after its FIFO buy', paired && sSorted.every((s, i) => s > bSorted[i]));
  check('max concurrent open tranches <= 10', maxConc <= 10, `got ${maxConc}`);
  check('schedule ends flat (buys == sells)', buys.length === sells.length);
}

// ---------------------------------------------------------------- determinism hygiene (source)
check('no process.env reads', !/process\.env/.test(src));
check('no eval / Function / dynamic import', !/eval\s*\(|new Function|import\s*\(/.test(src));
check('no clock or randomness', !/Date\.now|Math\.random|performance\.now/.test(src));
check('no file reads outside the bot', !/readFileSync|node:fs/.test(src));

console.log(failures === 0 ? '\nALL TESTS PASSED' : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
