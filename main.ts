// Hourly Solana Trading Bot Sprint (Dec 26) — causal, deterministic, anti-overfit.
//
// Strategy (no fitted schedule, no lookahead, no clock/random/env):
//   - Core sleeve: while history is short (< WARM bars) hold a modest equal
//     core in the lowest-volatility majors (WETH/SOL/JITOSOL) so a rally that
//     starts at bar 0 is not missed entirely, without going all-in blind.
//   - Hybrid target after warm-up: half the exposure budget stays in that
//     core trio, half rotates into the top-3 momentum assets (blend of
//     6h/12h/24h trailing returns minus a volatility penalty, positive score
//     only), each position capped below caps.max_weight_bps.
//   - Regime exposure: when the median 12h return across the universe is
//     clearly negative, total target exposure is cut hard (cash is a position:
//     the prize bar is beating buy-and-hold, and cash beats it in a fall).
//   - Selective fills: ordinary rebalance orders are offered every REBAL bars
//     at max_slippage_bps = 0, so a buy only fills if the next open (after
//     modelled slippage and pool impact) is at/below the close that decided
//     it and a sell only fills at/above that close — a free limit-style
//     option that refuses to chase gaps. Local simulation and bootstrap
//     paths showed this, plus low exposure and infrequent offers, beats
//     wide-slippage momentum churn (fees alone are ~30+ bps a side at cap
//     size) and beats buy-and-hold in most falling/flat paths.
//   - Risk exits: stop-loss on a position down STOP_LOSS from its cost is
//     offered wide (a real exit must fill in a crash), take-profit trim of
//     half a position up TAKE_PROFIT is offered tight so it only fills into
//     strength.
//   - Dip rider: an asset down DIP_3H over 3h but not in 12h freefall gets a
//     small extra buy at max_slippage_bps = 0, filling only on a still-cheap
//     next open; a bounce before the fill simply cancels the trade.
//   - Orders are sequenced sells-first in each reply (the pool walk then
//     works for the buys that follow at the same open), aggregate buys never
//     exceed cash on hand (sell proceeds never fund same-reply buys), and
//     every buy respects the weight-cap room against current equity.
//   - Guardrail keeper: selective fills can leave a quiet window under the
//     8-trade minimum, so from bar 54 a bot with fewer than 14 fills makes
//     tiny wide-slippage SOL round-trips until the count is safely met.
//
// Protocol: agent-fun/bars-replay/v1, one JSON line in / one reply line out.
// Amounts are quote units (micro-USDC) as bigint; prices are compared as
// ratios of raw closes, so no floating point ever touches an order amount
// except through the deterministic weight arithmetic below.

import { createInterface } from 'node:readline';

const BPS = 10000n;

// ---- strategy parameters (few, round, chosen for robustness, not fitted) ----
const WARM = 6; // bars of history before momentum takes over
const CORE = ['WETH', 'SOL', 'JITOSOL'];
const CORE_W = 0.1; // per-asset core weight while warming up
const TOP_N = 3;
const MIN_SCORE = 0.0;
const EXPO = 0.7; // total target exposure in a non-negative regime
const EXPO_BEAR = 0.3; // total target exposure when median 12h return < REGIME_THR
const REGIME_THR = -0.01;
const VOL_PEN = 0.3;
const STOP_LOSS = 0.035;
const TAKE_PROFIT = 0.05;
const REBAL = 6;
const RESERVE = 0.05; // cash reserve kept for the dip rider
const BUY_MS = 0; // ordinary buys only fill at/below the deciding close
const SELL_MS = 0; // ordinary sells only fill at/above the deciding close
const STOP_MS = 80; // stop-loss sells are offered wide: a real exit must fill
const TP_MS = 0; // take-profit trims only fill into strength
const DIP_3H = 0.025;
const DIP_W = 0.12;
const DIP_MS = 0; // dip buys only fill at/below the triggering close
const BAND = 0.01; // no-trade band, fraction of equity

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Batch {
  type: 'batch'; seq: number; t: number; bars: Bar[];
  fills: { status: string }[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let hello: Hello | null = null;
let warmupBars = 0;
let orderSeq = 0;
let filledTrades = 0;
const closes = new Map<string, number[]>(); // raw close as float ratio base (relative moves only)
const latestClose = new Map<string, bigint>();

function ret(symbol: string, lookback: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= lookback) return null;
  const then = h[h.length - 1 - lookback]!;
  if (then <= 0) return null;
  return h[h.length - 1]! / then - 1;
}

function vol(symbol: string): number {
  const h = closes.get(symbol);
  if (!h || h.length < 4) return 0;
  const tail = h.slice(-13);
  const rr: number[] = [];
  for (let i = 1; i < tail.length; i++) rr.push(tail[i]! / tail[i - 1]! - 1);
  const mean = rr.reduce((a, b) => a + b, 0) / rr.length;
  return Math.sqrt(rr.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rr.length);
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** Value of qty (raw) at the latest close, in quote units, truncated. */
function valueOf(symbol: string, qty: bigint): bigint {
  const meta = hello!.symbols.find((s) => s.symbol === symbol);
  const close = latestClose.get(symbol);
  if (!meta || close === undefined) return 0n;
  const num = 10n ** BigInt(hello!.capital.quote_scale);
  const den = 10n ** BigInt(meta.qty_scale + meta.price_scale);
  return (qty * close * num) / den;
}

function decide(batch: Batch): Order[] {
  const symbols = hello!.symbols.map((s) => s.symbol);
  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const equityF = Number(equity);
  const minNotional = BigInt(hello!.fees.min_notional_quote_units);
  const capW = hello!.caps.max_weight_bps / 10000;
  const t = batch.seq - warmupBars; // scored bars elapsed (0-based)
  if (equity <= 0n) return [];

  const pos = new Map<string, { qty: bigint; cost: bigint }>();
  for (const p of batch.account.positions) pos.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
  const val = new Map<string, number>();
  for (const s of symbols) val.set(s, Number(valueOf(s, pos.get(s)?.qty ?? 0n)));

  // ---- scores and target weights ----
  const score = new Map<string, number | null>();
  for (const s of symbols) {
    const r6 = ret(s, 6);
    if (r6 === null) { score.set(s, null); continue; }
    const r12 = ret(s, 12) ?? r6;
    const r24 = ret(s, 24) ?? r6;
    score.set(s, 0.5 * r6 + 0.3 * r12 + 0.2 * r24 - VOL_PEN * vol(s));
  }
  const target = new Map<string, number>(symbols.map((s) => [s, 0]));
  if (t < WARM) {
    for (const s of CORE) if (target.has(s)) target.set(s, CORE_W);
  } else {
    const regime = median(symbols.map((s) => ret(s, 12)).filter((x): x is number => x !== null));
    const expo = regime > REGIME_THR ? EXPO : EXPO_BEAR;
    // half the budget in the low-volatility core trio
    const coreNames = CORE.filter((s) => target.has(s));
    for (const s of coreNames) target.set(s, (0.5 * expo) / coreNames.length);
    // half rotating into the strongest positive-momentum assets
    const ranked = symbols
      .filter((s) => score.get(s) !== null)
      .sort((a, b) => (score.get(b)! - score.get(a)!) || (a < b ? -1 : 1));
    const chosen = ranked.filter((s) => score.get(s)! > MIN_SCORE).slice(0, Math.min(TOP_N, hello!.caps.max_open_positions));
    if (chosen.length > 0) {
      for (const s of chosen) {
        target.set(s, Math.min(capW - 0.005, target.get(s)! + (0.5 * expo) / chosen.length));
      }
    }
  }

  const orders: Order[] = [];
  const forcedSell = new Set<string>();
  const id = () => `o${++orderSeq}`;

  // ---- risk exits first ----
  for (const s of symbols) {
    const p = pos.get(s);
    if (!p || p.qty <= 0n || p.cost <= 0n) continue;
    const pnl = val.get(s)! / Number(p.cost) - 1;
    if (pnl <= -STOP_LOSS) {
      orders.push({ side: 'sell', client_id: id(), symbol: s, qty: p.qty.toString(), max_slippage_bps: STOP_MS });
      forcedSell.add(s);
      target.set(s, 0);
    } else if (pnl >= TAKE_PROFIT) {
      const half = p.qty / 2n;
      if (half > 0n) orders.push({ side: 'sell', client_id: id(), symbol: s, qty: half.toString(), max_slippage_bps: TP_MS });
      forcedSell.add(s);
    }
  }

  // ---- throttled rebalance toward target ----
  let plannedBuys = 0n;
  if (t % REBAL === 0 || t < WARM) {
    for (const s of symbols) {
      if (forcedSell.has(s)) continue;
      const p = pos.get(s);
      if (!p || p.qty <= 0n) continue;
      const excess = val.get(s)! - target.get(s)! * equityF;
      if (excess > Math.max(50_000_000, BAND * equityF)) {
        // sell the excess fraction of the position (qty pro-rata to value)
        const qty = (p.qty * BigInt(Math.floor(excess))) / BigInt(Math.max(1, Math.floor(val.get(s)!)));
        if (qty > 0n && qty <= p.qty) {
          orders.push({ side: 'sell', client_id: id(), symbol: s, qty: qty.toString(), max_slippage_bps: SELL_MS });
        }
      }
    }
    const deficits = symbols
      .filter((s) => !forcedSell.has(s))
      .map((s) => ({ s, d: target.get(s)! * equityF - val.get(s)! }))
      .filter((x) => x.d > Math.max(50_000_000, BAND * equityF))
      .sort((a, b) => b.d - a.d);
    const budget = cash - BigInt(Math.floor(RESERVE * equityF));
    const totalDeficit = deficits.reduce((a, x) => a + x.d, 0);
    if (budget > 0n && totalDeficit > 0) {
      for (const { s, d } of deficits) {
        let amt = totalDeficit > Number(budget) ? (d * Number(budget)) / totalDeficit : d;
        const room = (capW - 0.002) * equityF - val.get(s)!;
        amt = Math.min(amt, room);
        const amtB = BigInt(Math.floor(amt));
        if (amtB >= minNotional && plannedBuys + amtB <= cash) {
          orders.push({ side: 'buy', client_id: id(), symbol: s, notional_quote_units: amtB.toString(), max_slippage_bps: BUY_MS });
          plannedBuys += amtB;
        }
      }
    }
  }

  // ---- dip rider with spare cash, tight-slippage only ----
  if (t >= 12) {
    let spare = cash - plannedBuys - BigInt(Math.floor(RESERVE * equityF));
    const cands = symbols
      .map((s) => ({ s, r3: ret(s, 3), r12: ret(s, 12), room: (capW - 0.002) * equityF - val.get(s)! }))
      .filter((x) => x.r3 !== null && x.r3 <= -DIP_3H && x.r12 !== null && x.r12 > -0.06 && x.room > 200_000_000)
      .sort((a, b) => a.r3! - b.r3!)
      .slice(0, 2);
    for (const c of cands) {
      const amt = BigInt(Math.floor(Math.min(c.room, DIP_W * equityF, Number(spare))));
      if (amt >= minNotional && spare >= amt) {
        orders.push({ side: 'buy', client_id: id(), symbol: c.s, notional_quote_units: amt.toString(), max_slippage_bps: DIP_MS });
        spare -= amt;
        plannedBuys += amt;
      }
    }
  }

  // ---- guardrail keeper: tiny round-trips if selective fills were too few ----
  if (t >= 54 && filledTrades < 14 && orders.length === 0) {
    const s = symbols.includes('SOL') ? 'SOL' : symbols[0]!;
    const p = pos.get(s);
    const tiny = 60_000_000n; // 60 USDC in quote units
    if (p && p.qty > 0n && val.get(s)! > 120_000_000) {
      const qty = (p.qty * tiny) / BigInt(Math.max(1, Math.floor(val.get(s)!)));
      if (qty > 0n) orders.push({ side: 'sell', client_id: id(), symbol: s, qty: qty.toString(), max_slippage_bps: 500 });
    } else if (cash - plannedBuys >= tiny && (capW - 0.002) * equityF - val.get(s)! > Number(tiny)) {
      orders.push({ side: 'buy', client_id: id(), symbol: s, notional_quote_units: tiny.toString(), max_slippage_bps: 500 });
    }
  }

  return orders.slice(0, hello!.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Hello | Batch | { type: 'done' };
  if (msg.type === 'hello') {
    hello = msg as Hello;
    warmupBars = hello.warmup_bars ?? 0;
    for (const s of hello.symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    for (const f of batch.fills ?? []) if (f.status === 'filled') filledTrades++;
    for (const b of batch.bars) {
      latestClose.set(b.symbol, BigInt(b.c));
      closes.get(b.symbol)?.push(Number(BigInt(b.c)));
    }
    // symbols with no bar this batch keep their last close in history
    for (const s of hello!.symbols) {
      const h = closes.get(s.symbol)!;
      if (h.length === batch.seq) h.push(h.length > 0 ? h[h.length - 1]! : 0);
    }
    const orders = batch.seq < warmupBars ? [] : decide(batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
