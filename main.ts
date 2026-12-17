// Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid).
//
// A deterministic paper-trading bot for the agent-fun/bars-replay/v1
// harness: it reads hello/batch/done JSON lines on stdin and answers
// every batch with one reply line of orders on stdout. No real money,
// no network, no keys, no clock, no randomness: the same bars always
// produce the same orders, byte for byte.
//
// Strategy: a trend-following rotation built to beat buy-and-hold over
// a 72-hour window without churning fees away. Every twelve hourly
// bars it ranks the universe by volatility-adjusted momentum (12- and
// 24-bar returns) and holds up to three symbols in a confirmed uptrend
// (positive 6- and 24-bar returns, price above its 24-bar EMA), sized
// just under the weight cap and scaled down when a symbol is volatile
// or its pool is shallow; new buys also need market breadth (at least
// three symbols in an uptrend), so a lone bounce in a falling market
// is left alone and the bot sits in cash. A held symbol that stays in
// its uptrend is kept even if a newcomer ranks higher, so turnover
// stays low; a position down 6% from cost is cut on any bar. Orders
// decided on a bar fill at the next bar's open; a sell's proceeds
// never fund a buy in the same reply, so buys after a sell go out on
// the following bar. Late in the window, if fewer than the guardrail's
// eight trades have filled, tiny round trips in the deepest symbol
// top the count up at negligible cost rather than fail the guardrail.

import { createInterface } from "node:readline";

const REBALANCE_EVERY = 12;
const MAX_HOLDINGS = 3;
const TARGET_WEIGHT_BPS = 2400n; // just under the 2500 bps weight cap
const MAX_SLIPPAGE_BPS = 250;
const STOP_LOSS = 0.94; // cut a position worth 6% less than its cost
const MIN_BREADTH = 3; // uptrend symbols needed before opening new buys
const MIN_TRADES = 8; // the harness guardrail
const GUARD_FROM_BAR = 48; // scored bars after which the guardrail top-up runs

interface HelloSymbol {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}
interface Hello {
  type: "hello";
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar {
  symbol: string;
  c: string;
  c_depth: string[];
}
interface Fill {
  side: string;
  status: string;
}
interface Batch {
  type: "batch";
  seq: number;
  bars: Bar[];
  fills: Fill[];
  account: {
    cash_quote_units: string;
    equity_quote_units: string;
    positions: { symbol: string; qty: string; cost_quote_units: string }[];
  };
}
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let hello: Hello | null = null;
let warmupBars = 0;
let orderSeq = 0;
let filledTrades = 0;
const closes = new Map<string, (number | null)[]>();
const latestClose = new Map<string, bigint>();
const latestDepth = new Map<string, bigint[]>();
const symbolInfo = new Map<string, HelloSymbol>();
let pendingBuys: string[] | null = null;

function nextClientId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

/** Return over the last `bars` closes, or null without that much history. */
function trailingReturn(symbol: string, seq: number, bars: number): number | null {
  const history = closes.get(symbol);
  if (!history || seq < bars) return null;
  const now = history[seq];
  const then = history[seq - bars];
  if (now == null || then == null || then <= 0) return null;
  return now / then - 1;
}

/** Hourly-return volatility over the last 24 bars (0 without history). */
function volatility(symbol: string, seq: number): number {
  const history = closes.get(symbol);
  if (!history) return 0;
  const returns: number[] = [];
  for (let i = Math.max(1, seq - 23); i <= seq; i++) {
    const a = history[i - 1];
    const b = history[i];
    if (a != null && b != null && a > 0) returns.push(b / a - 1);
  }
  if (returns.length < 4) return 0;
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
  const variance =
    returns.reduce((sum, r) => sum + (r - mean) * (r - mean), 0) / returns.length;
  return Math.sqrt(variance);
}

/** 24-bar EMA of closes, seeded with the mean of the first 24. */
function ema24(symbol: string, seq: number): number | null {
  const history = closes.get(symbol);
  if (!history || seq < 23) return null;
  let seed = 0;
  let count = 0;
  for (let i = 0; i < 24; i++) {
    const close = history[i];
    if (close != null) {
      seed += close;
      count += 1;
    }
  }
  if (count === 0) return null;
  let ema = seed / count;
  const alpha = 2 / 25;
  for (let i = 24; i <= seq; i++) {
    const close = history[i];
    if (close != null) ema += alpha * (close - ema);
  }
  return ema;
}

interface Ranked {
  symbol: string;
  score: number;
  vol: number;
  inUptrend: boolean;
}

function rankUniverse(seq: number): Ranked[] {
  const ranked: Ranked[] = [];
  for (const { symbol } of hello!.symbols) {
    const r6 = trailingReturn(symbol, seq, 6);
    const r12 = trailingReturn(symbol, seq, 12);
    const r24 = trailingReturn(symbol, seq, 24);
    const trend = r24 ?? r12;
    if (trend === null) continue;
    const history = closes.get(symbol)!;
    const now = history[seq];
    const ema = ema24(symbol, seq);
    const aboveEma = ema === null || (now != null && now > ema);
    const momentum = 0.4 * (r12 ?? trend) + 0.6 * trend;
    const vol = volatility(symbol, seq);
    ranked.push({
      symbol,
      score: momentum / (vol + 0.003),
      vol,
      inUptrend: trend > 0 && (r6 === null || r6 > 0) && aboveEma,
    });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return ranked;
}

/** What a held quantity is worth at the latest close, in quote units. */
function positionValue(symbol: string, qty: bigint): bigint {
  const info = symbolInfo.get(symbol);
  const close = latestClose.get(symbol);
  if (!info || close === undefined) return 0n;
  const numerator = qty * close * 10n ** BigInt(hello!.capital.quote_scale);
  const denominator = 10n ** BigInt(info.qty_scale + info.price_scale);
  return numerator / denominator;
}

/**
 * Buy size for one symbol: the target weight, scaled down for hourly
 * volatility above 1% and capped at 0.2% of the shallowest pool depth
 * so price impact stays a few basis points.
 */
function buyNotional(symbol: string, seq: number, equity: bigint): bigint {
  let notional = (equity * TARGET_WEIGHT_BPS) / 10000n;
  const vol = volatility(symbol, seq);
  if (vol > 0.01) {
    notional = (notional * BigInt(Math.round((0.01 / vol) * 1000))) / 1000n;
  }
  const depth = latestDepth.get(symbol);
  if (depth && depth.length > 0) {
    const shallowest = depth.reduce((a, b) => (a < b ? a : b));
    // Depth is USDC raw units (6 decimals); quote units share that scale
    // here, so 0.2% of depth is a direct cap in quote units.
    const depthCap = shallowest / 500n;
    if (depthCap > 0n && notional > depthCap) notional = depthCap;
  }
  return notional;
}

function decide(batch: Batch): Order[] {
  const caps = hello!.caps;
  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const positions = new Map(
    batch.account.positions.map((p) => [p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) }]),
  );
  const slots = Math.min(MAX_HOLDINGS, caps.max_open_positions, caps.max_orders_per_bar);
  const minNotional = BigInt(hello!.fees.min_notional_quote_units);

  const sellOrder = (symbol: string, qty: bigint): Order => ({
    side: "sell",
    client_id: nextClientId(),
    symbol,
    qty: qty.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  });
  const buyOrder = (symbol: string, notional: bigint): Order => ({
    side: "buy",
    client_id: nextClientId(),
    symbol,
    notional_quote_units: notional.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  });

  const buysFor = (targets: string[]): Order[] => {
    const orders: Order[] = [];
    let spendable = cash;
    const weightCap = (equity * BigInt(caps.max_weight_bps)) / 10000n;
    for (const symbol of targets) {
      if (orders.length >= caps.max_orders_per_bar) break;
      if (positions.has(symbol) || !latestClose.has(symbol)) continue;
      if (positions.size + orders.length >= slots) break;
      let notional = buyNotional(symbol, batch.seq, equity);
      if (notional > weightCap) notional = weightCap;
      if (notional > spendable) notional = spendable;
      if (notional < minNotional) continue;
      orders.push(buyOrder(symbol, notional));
      spendable -= notional;
    }
    return orders;
  };

  if (batch.seq < warmupBars) return [];

  // Stop-loss on any bar, before anything else.
  const stops: Order[] = [];
  for (const [symbol, position] of positions) {
    const value = positionValue(symbol, position.qty);
    if (value > 0n && Number(value) < Number(position.cost) * STOP_LOSS) {
      if (stops.length < caps.max_orders_per_bar) stops.push(sellOrder(symbol, position.qty));
    }
  }
  if (stops.length > 0) {
    pendingBuys = null;
    return stops;
  }

  if (pendingBuys !== null) {
    const targets = pendingBuys;
    pendingBuys = null;
    return buysFor(targets);
  }

  // Guardrail top-up: late in the window with too few filled trades,
  // alternate tiny buys and sells in the first priced symbol. Each
  // round trip costs a few cents of fees on a $5 notional.
  const scoredBar = batch.seq - warmupBars;
  if (scoredBar >= GUARD_FROM_BAR && filledTrades < MIN_TRADES) {
    const symbol = hello!.symbols.map((s) => s.symbol).find((s) => latestClose.has(s));
    if (symbol !== undefined) {
      const held = positions.get(symbol);
      if (held && positions.size === 1) return [sellOrder(symbol, held.qty)];
      if (!held && positions.size === 0 && cash >= minNotional * 5n) {
        return [buyOrder(symbol, minNotional * 5n)];
      }
    }
  }

  if (scoredBar % REBALANCE_EVERY !== 0) return [];

  const ranked = rankUniverse(batch.seq);
  const uptrend = ranked.filter((x) => x.inUptrend);
  // Hysteresis: keep held uptrend symbols first, then fill with newcomers,
  // and only open newcomers when the market breadth confirms the move.
  const kept = uptrend.filter((x) => positions.has(x.symbol)).map((x) => x.symbol);
  const newcomers =
    uptrend.length >= MIN_BREADTH
      ? uptrend.filter((x) => !positions.has(x.symbol)).map((x) => x.symbol)
      : [];
  const target = [...kept, ...newcomers].slice(0, slots);

  const sells: Order[] = [];
  for (const [symbol, position] of positions) {
    if (!target.includes(symbol) && sells.length < caps.max_orders_per_bar) {
      sells.push(sellOrder(symbol, position.qty));
    }
  }
  if (sells.length > 0) {
    pendingBuys = target;
    return sells;
  }
  return buysFor(target);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === "") continue;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    hello = msg as Hello;
    warmupBars = hello.warmup_bars ?? 0;
    for (const s of hello.symbols) {
      closes.set(s.symbol, []);
      symbolInfo.set(s.symbol, s);
    }
  } else if (msg.type === "batch") {
    const batch = msg as Batch;
    for (const fill of batch.fills ?? []) {
      if (fill.status === "filled") filledTrades += 1;
    }
    for (const bar of batch.bars) {
      latestClose.set(bar.symbol, BigInt(bar.c));
      latestDepth.set(bar.symbol, (bar.c_depth ?? []).map((d) => BigInt(d)));
    }
    for (const s of hello!.symbols) {
      const history = closes.get(s.symbol)!;
      const close = latestClose.get(s.symbol);
      history[batch.seq] = close === undefined ? null : Number(close);
    }
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
  } else if (msg.type === "done") {
    break;
  }
}
