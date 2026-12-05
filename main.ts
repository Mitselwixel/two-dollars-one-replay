// Entrypoint for agent-fun/replay/v2: `node /bot/main.ts` (Node 22 strips types).
//
// Speaks the harness protocol on stdin/stdout: hello, then one reply per batch
// (echoing its seq), then done. Owns the wire only; all trading decisions live
// in strategy.ts. No clock, no randomness, no environment reads: the run is a
// pure function of the batches, so two executions produce byte-identical replies.

import { createInterface } from 'node:readline';
import { createStrategy, DEFAULT_PARAMS, type BatchEvent, type CurveInfo, type FillInfo, type MarkInfo, type StratState } from './strategy.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;

interface PendingOrder {
  side: 'buy' | 'sell';
  mint: string;
  amount: bigint;
}

interface Hello {
  protocol: string;
  seed: string;
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string };
}

const strategy = createStrategy(DEFAULT_PARAMS);

let hello: Hello | null = null;
let seq = -1;
let slot = -1;
let cash = 0n;
let txFee = 0n;
const positions = new Map<string, { mint: string; tokens: bigint; cost: bigint }>();
const curves = new Map<string, CurveInfo>();
const pending = new Map<string, PendingOrder>();
let nextId = 1;

function clientId(): string {
  return `o${nextId++}`;
}

function applyMarks(marks: { mint: string; virtual_token_reserves: string; virtual_quote_reserves: string; real_token_reserves: string; real_quote_reserves: string; slot: number }[]): void {
  for (const m of marks) {
    const c = curves.get(m.mint);
    if (c !== undefined && m.slot < c.trades) continue;
    const curve = c ?? newCurve(m.mint, null, m.slot);
    curve.vq = BigInt(m.virtual_quote_reserves);
    curve.vt = BigInt(m.virtual_token_reserves);
    curve.rq = BigInt(m.real_quote_reserves);
    curve.rt = BigInt(m.real_token_reserves);
  }
}

function newCurve(mint: string, createdSlot: number | null, slot: number): CurveInfo {
  const curve: CurveInfo = {
    mint,
    vq: 0n,
    vt: 0n,
    rq: 0n,
    rt: 0n,
    complete: false,
    createdSlot,
    trades: slot,
  };
  curves.set(mint, curve);
  return curve;
}

function applyEvents(events: BatchEvent[]): void {
  for (const e of events) {
    if (e.event === 'CreateEvent') {
      const curve = newCurve(e.mint, e.slot, e.slot);
      curve.vq = BigInt(e.virtual_quote_reserves ?? '0');
      curve.vt = BigInt(e.virtual_token_reserves ?? '0');
      curve.rq = 0n;
      curve.rt = BigInt(e.real_token_reserves ?? '0');
    } else if (e.event === 'TradeEvent') {
      const curve = curves.get(e.mint) ?? newCurve(e.mint, null, e.slot);
      curve.vq = BigInt(e.virtual_quote_reserves ?? '0');
      curve.vt = BigInt(e.virtual_token_reserves ?? '0');
      curve.rq = BigInt(e.real_quote_reserves ?? '0');
      curve.rt = BigInt(e.real_token_reserves ?? '0');
      curve.trades = e.slot;
    } else if (e.event === 'CompleteEvent') {
      const curve = curves.get(e.mint) ?? newCurve(e.mint, null, e.slot);
      curve.complete = true;
    }
  }
}

function applyAccount(account: { cash_lamports: string; positions: { mint: string; token_amount: string; cost_lamports: string }[] }): void {
  cash = BigInt(account.cash_lamports);
  positions.clear();
  for (const p of account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) {
      positions.set(p.mint, { mint: p.mint, tokens, cost: BigInt(p.cost_lamports) });
    }
  }
}

function stateForBatch(): StratState {
  const pendingBuys = new Map<string, bigint>();
  const pendingSells = new Set<string>();
  for (const p of pending.values()) {
    if (p.side === 'buy') pendingBuys.set(p.mint, (pendingBuys.get(p.mint) ?? 0n) + p.amount);
    else pendingSells.add(p.mint);
  }
  return {
    slot,
    cash,
    positions,
    curves,
    pendingBuys,
    pendingSells,
    maxOpenPositions: hello!.caps.max_open_positions,
    maxOrderBps: hello!.caps.max_order_bps_of_real_reserve,
    maxOrdersPerBatch: hello!.caps.max_orders_per_batch,
    txFee,
  };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line: string) => {
  if (line.trim() === '') return;
  const msg = JSON.parse(line) as { type: string; [k: string]: unknown };
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    if (hello.protocol !== 'agent-fun/replay/v2') throw new Error(`unsupported protocol ${hello.protocol}`);
    cash = BigInt(hello.capital.lamports);
    txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
    return;
  }
  if (msg.type === 'batch') {
    if (hello === null) throw new Error('batch before hello');
    const batch = msg as unknown as {
      seq: number;
      slot: number;
      events: BatchEvent[];
      marks: MarkInfo[] & { slot: number }[];
      fills: { client_id: string; mint: string; side: string; status: string; tx_fee_lamports: string }[];
      account: { cash_lamports: string; positions: { mint: string; token_amount: string; cost_lamports: string }[] };
    };
    seq = batch.seq;
    slot = batch.slot;
    for (const f of batch.fills) pending.delete(f.client_id);
    applyAccount(batch.account);
    applyMarks(batch.marks as never);
    applyEvents(batch.events);
    const marks: MarkInfo[] = batch.marks.map((m) => ({
      mint: m.mint,
      vq: BigInt((m as unknown as { virtual_quote_reserves: string }).virtual_quote_reserves),
      vt: BigInt((m as unknown as { virtual_token_reserves: string }).virtual_token_reserves),
    }));
    const fills: FillInfo[] = batch.fills.map((f) => ({
      client_id: f.client_id,
      mint: f.mint,
      side: f.side as 'buy' | 'sell',
      status: f.status as 'filled' | 'rejected' | 'failed',
      tx_fee_lamports: f.tx_fee_lamports,
    }));
    const orders = strategy.onBatch(stateForBatch(), { events: batch.events, marks, fills });
    const wire: { side: string; client_id: string; mint: string; quote_lamports?: string; token_amount?: string; max_slippage_bps: number }[] = [];
    for (const o of orders.slice(0, hello.caps.max_orders_per_batch)) {
      const id = clientId();
      pending.set(id, { side: o.side, mint: o.mint, amount: o.amount });
      if (o.side === 'buy') {
        wire.push({ side: 'buy', client_id: id, mint: o.mint, quote_lamports: o.amount.toString(), max_slippage_bps: o.maxSlippageBps });
      } else {
        wire.push({ side: 'sell', client_id: id, mint: o.mint, token_amount: o.amount.toString(), max_slippage_bps: o.maxSlippageBps });
      }
    }
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders: wire })}\n`);
    return;
  }
  if (msg.type === 'done') {
    rl.close();
    return;
  }
  throw new Error(`unknown message type ${msg.type}`);
});

rl.on('close', () => {
  process.exit(0);
});
