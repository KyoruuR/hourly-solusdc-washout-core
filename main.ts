// Hourly SOL/USDC paper-trading bot for make.fun bars-replay/v1.
//
// Strategy (deterministic, hindsight-clean, no external data):
//   1. Core sleeve: on the first tradable batch, buy an equal-weight basket
//      worth 20% of equity across every priced symbol and hold it. This keeps
//      some upside participation if the forward window trends up (the prize
//      requires beating an equal-weight buy-and-hold), while most capital
//      stays in cash.
//   2. Washout sleeve: when a symbol has fallen at least 2.1% over the last
//      6 hourly bars, buy a tranche worth up to 17% of equity (never taking
//      the symbol past ~24% of equity, under the 25% weight cap). A repeat
//      washout in the same symbol after a 4-bar cooldown adds a tranche and
//      averages the lot's entry price; the lot's clock does not reset.
//   3. Lot exits: sell the whole washout lot when it is up 3% (take profit),
//      down 5% (stop), or 11 bars old (time exit), whichever comes first.
//   4. Activity guard: if fewer than 10 trades have filled by bar 36, the
//      washout threshold relaxes to 60% so the minimum-trade guardrail is
//      met even in a quiet window.
//
// Parameters were picked from a flat region of a local sensitivity sweep on
// the kit's dev window (and its return-mirrored twin, as an up-regime check),
// not from the single best cell. Orders decided on a bar fill at the next
// bar's open; lot quantity and entry price are taken from the actual fills,
// so slippage and fees are accounted for by construction.

import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CORE_BPS = 2000n;          // core basket size, bps of equity
const DROP = 0.021;              // washout trigger: fall over LOOKBACK bars
const LOOKBACK = 6;              // bars
const TRANCHE_BPS = 1700n;       // washout tranche size, bps of equity
const MAX_SYMBOL_BPS = 2400n;    // never take one symbol past this (cap 2500)
const TAKE_PROFIT = 0.03;
const STOP_LOSS = 0.05;
const HOLD_BARS = 11;
const COOLDOWN_BARS = 4;
const BUY_SLIPPAGE_BPS = 150;
const SELL_SLIPPAGE_BPS = 300;
const CORE_SLIPPAGE_BPS = 1000;

interface Lot { qty: bigint; price: bigint; bornSeq: number; closing: boolean }

const history = new Map<string, bigint[]>();
const lots = new Map<string, Lot>();
const pending = new Map<string, { kind: 'core' | 'washout' | 'exit'; symbol: string; seq: number }>();
const lastBuySeq = new Map<string, number>();
let coreDone = false;
let tradesFilled = 0;
let counter = 0;

function cid(tag: string): string {
  counter += 1;
  return `${tag}${counter}`;
}

function absorbFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status === 'filled') tradesFilled += 1;
    const p = pending.get(fill.client_id);
    if (p === undefined) continue;
    pending.delete(fill.client_id);
    if (p.kind === 'washout') {
      if (fill.status !== 'filled') continue;
      const qty = BigInt(fill.qty);
      const price = BigInt(fill.price);
      const lot = lots.get(p.symbol);
      if (lot === undefined) {
        // bornSeq is our own decision seq: fill.decided_bar is a timestamp.
        lots.set(p.symbol, { qty, price, bornSeq: p.seq, closing: false });
      } else {
        const total = lot.qty + qty;
        if (total > 0n) lot.price = (lot.price * lot.qty + price * qty) / total;
        lot.qty = total;
      }
    } else if (p.kind === 'exit') {
      if (fill.status === 'filled') {
        lots.delete(p.symbol);
      } else {
        const lot = lots.get(p.symbol);
        if (lot !== undefined) lot.closing = false;
      }
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  absorbFills(batch);
  for (const bar of batch.bars) {
    const closes = history.get(bar.symbol) ?? [];
    closes.push(BigInt(bar.c));
    history.set(bar.symbol, closes);
  }
  if (state.warmingUp) return [];
  const seq = state.seq;
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const equity = state.equity;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;

  // 1. Core basket on the first tradable batch.
  if (!coreDone) {
    const priced = symbols.filter((s) => state.close(s) !== null);
    if (priced.length === 0) return [];
    coreDone = true;
    const each = (equity * CORE_BPS) / 10000n / BigInt(priced.length);
    for (const symbol of priced) {
      let amount = each;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount > cashLeft) amount = cashLeft;
      if (amount >= minNotional) {
        const id = cid('c');
        pending.set(id, { kind: 'core', symbol, seq });
        orders.push({
          side: 'buy', client_id: id, symbol,
          notional_quote_units: amount, max_slippage_bps: CORE_SLIPPAGE_BPS,
        });
        cashLeft -= amount;
      }
    }
    return orders;
  }

  // 2. Washout lot exits.
  for (const symbol of [...lots.keys()].sort()) {
    const lot = lots.get(symbol)!;
    if (lot.closing || lot.qty <= 0n) continue;
    const close = state.close(symbol);
    if (close === null || lot.price <= 0n) continue;
    const pnl = Number(close) / Number(lot.price) - 1;
    const aged = seq - lot.bornSeq >= HOLD_BARS;
    if (pnl >= TAKE_PROFIT || pnl <= -STOP_LOSS || aged) {
      const held = state.positions.get(symbol)?.qty ?? 0n;
      const qty = lot.qty < held ? lot.qty : held;
      if (qty > 0n) {
        const id = cid('x');
        pending.set(id, { kind: 'exit', symbol, seq });
        lot.closing = true;
        orders.push({
          side: 'sell', client_id: id, symbol,
          qty, max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }
  }

  // 3. Washout entries (a sell this bar does not fund a buy, so buys are
  //    sized against cash on hand only).
  const threshold = seq >= 36 && tradesFilled < 10 ? DROP * 0.6 : DROP;
  for (const symbol of symbols) {
    const closes = history.get(symbol) ?? [];
    if (closes.length <= LOOKBACK) continue;
    if (seq - (lastBuySeq.get(symbol) ?? -1_000_000_000) < COOLDOWN_BARS) continue;
    const ret = Number(closes[closes.length - 1]) / Number(closes[closes.length - 1 - LOOKBACK]) - 1;
    if (ret > -threshold) continue;
    const heldValue = state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
    let amount = (equity * TRANCHE_BPS) / 10000n;
    const room = (equity * MAX_SYMBOL_BPS) / 10000n - heldValue;
    if (amount > room) amount = room;
    const weightRoom = state.weightRoom(symbol);
    if (amount > weightRoom) amount = weightRoom;
    const cashCap = (cashLeft * 98n) / 100n;
    if (amount > cashCap) amount = cashCap;
    const floor = equity / 200n > minNotional ? equity / 200n : minNotional;
    if (amount >= floor) {
      const id = cid('w');
      pending.set(id, { kind: 'washout', symbol, seq });
      lastBuySeq.set(symbol, seq);
      orders.push({
        side: 'buy', client_id: id, symbol,
        notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      cashLeft -= amount;
    }
  }
  return orders;
}

await runBars({ onBatch });
