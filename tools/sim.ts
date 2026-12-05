// Local research simulator for the completion-ride strategy. An independent
// re-implementation of the replay market model as the kit documents it:
// orders decided on slot s fill at s+2, persistent self-impact on reserves,
// curve fees from the landing trade (95+30 bps fallback), a 105,000-lamport
// tx fee per order, a seeded 2% failed-tx draw, closes on completion and at
// the end of the window. The score that counts is always grade-local.
//
//   node tools/sim.ts [--params '{"slBps":1500}'] [--verbose] [--per-mint] [--kit <dir>]
//
// Not part of the bot: the grader runs main.ts only.

import { gunzipSync } from 'node:zlib';
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createStrategy, DEFAULT_PARAMS, type Params, type StratOrder, type StratState, type CurveInfo, type PositionInfo, type FillInfo } from '../strategy.ts';

const BPS = 10_000n;
const TX_FEE = 105_000n;
const START = 10_000_000_000n;
const LAMPORTS_PER_SOL = 1_000_000_000n;

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const feeOf = (amount: bigint, bps: bigint) => ceilDiv(amount * bps, BPS);

/** 64-bit mix used only for the seeded failed-tx draw (deterministic). */
function mix64(z0: bigint): bigint {
  const MASK = (1n << 64n) - 1n;
  let z = z0 & MASK;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return z ^ (z >> 31n);
}
function keyed(seed: bigint, ...parts: bigint[]): bigint {
  const GAMMA = 0x9e3779b97f4a7c15n;
  let h = mix64(seed + GAMMA);
  for (const p of parts) h = mix64((h ^ p) + GAMMA);
  return h;
}

interface Reserves {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}
interface MintRt {
  state: Reserves;
  stateSlot: number;
  lastTrade: any | null;
  lastTradeSlot: number;
  complete: boolean;
  offsetQ: bigint;
  offsetT: bigint;
}
interface Pending {
  order: StratOrder;
  clientId: string;
  seq: number;
  index: number;
  decidedSlot: number;
  fillSlot: number;
  reject: string | null;
  decision: Reserves | null;
}

function offsetReserves(r: Reserves, oq: bigint, ot: bigint): Reserves {
  // The bot's own fills scale the reserves: buys add quote and remove tokens.
  // Clamp so a sell never takes more quote than the curve holds.
  let num = 1n;
  let den = 1n;
  if (ot > r.rt) {
    num = r.rt;
    den = ot;
  }
  if (oq < 0n && r.rq * den < num * -oq) {
    num = r.rq;
    den = -oq;
  }
  const scale = (x: bigint) => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
  const q = scale(oq);
  const t = scale(ot);
  return { vq: r.vq + q, rq: r.rq + q, vt: r.vt - t, rt: r.rt - t };
}

/** Tokens a buy of `spend` receives at reserves s with fee bps p (protocol) and c (creator). */
function quoteBuy(spend: bigint, s: Reserves, p: bigint, c: bigint) {
  const net0 = (spend * BPS) / (BPS + p + c);
  const fee = feeOf(net0, p);
  const cf = feeOf(net0, c);
  const over = net0 + fee + cf > spend ? net0 + fee + cf - spend : 0n;
  const q = net0 - over;
  const t = q <= 1n ? 0n : ((q - 1n) * s.vt) / (s.vq + q - 1n);
  if (t > s.rt) {
    const tc = s.rt;
    if (tc === 0n) return { q: 0n, t: 0n, fee: 0n, cf: 0n, paid: 0n };
    const qq = (tc * s.vq) / (s.vt - tc) + 1n;
    const f2 = feeOf(qq, p);
    const c2 = feeOf(qq, c);
    return { q: qq, t: tc, fee: f2, cf: c2, paid: qq + f2 + c2 };
  }
  return { q, t, fee, cf, paid: q + fee + cf };
}

/** SOL a sell of `t` tokens receives at reserves s. */
function quoteSell(t: bigint, s: Reserves, p: bigint, c: bigint) {
  const q = (t * s.vq) / (s.vt + t);
  const fee = feeOf(q, p);
  const cf = feeOf(q, c);
  return { q, fee, cf, proceeds: q - fee - cf };
}

export interface SimResult {
  net: bigint;
  halves: [bigint, bigint];
  fills: number;
  mints: number;
  trips: number;
  failed: number;
  rejected: Record<string, number>;
  maxDD: number;
  perMint: Map<string, bigint>;
  log: string[];
}

const PART = /^part-\d{5}\.ndjson\.gz$/;

function readDatasetEvents(kit: string, manifest: any): any[] {
  const dir = `${kit}/dataset`;
  const listed: unknown = manifest?.files;
  const paths = Array.isArray(listed) && listed.length > 0
    ? listed.map((f: any) => String(f?.path))
    : readdirSync(`${dir}/events`).map((n) => `events/${n}`).filter((p) => PART.test(p.split('/').pop()!)).sort();
  const events: any[] = [];
  for (const p of paths) {
    const full = p.startsWith('events/') ? `${dir}/${p}` : `${dir}/events/${p}`;
    for (const l of gunzipSync(readFileSync(full)).toString('utf8').split('\n')) {
      if (l.length > 0) events.push(JSON.parse(l));
    }
  }
  return events;
}

export function simulate(kit: string, params: Params, verbose = false): SimResult {
  const manifest = JSON.parse(readFileSync(`${kit}/dataset/manifest.json`, 'utf8'));
  const events = readDatasetEvents(kit, manifest);
  const sample = manifest.universe.sample;
  const universe = new Set<string>();
  for (const e of events) {
    if (e.event !== 'CreateEvent') continue;
    if (e.quote_mint !== '11111111111111111111111111111111' || e.is_mayhem_mode || e.is_cashback_enabled) continue;
    const h = BigInt(`0x${createHash('sha256').update(e.mint, 'utf8').digest('hex')}`);
    if (h % BigInt(sample.modulus) === BigInt(sample.residue)) universe.add(e.mint);
  }
  const batches: { slot: number; events: any[] }[] = [];
  for (const e of events) {
    if (!universe.has(e.mint)) continue;
    const tail = batches[batches.length - 1];
    if (tail !== undefined && tail.slot === e.slot) tail.events.push(e);
    else batches.push({ slot: e.slot, events: [e] });
  }
  const endSlot: number = manifest.window.end_slot;
  const seed = 1351489192800835981n;
  const failKey = keyed(seed, 0x6661696c2d6b6579n);

  let cash = START;
  const mints = new Map<string, MintRt>();
  const positions = new Map<string, PositionInfo>();
  const curves = new Map<string, CurveInfo>();
  const pending: Pending[] = [];
  const usedIds = new Set<string>();
  const perMint = new Map<string, bigint>();
  const log: string[] = [];
  const rejected: Record<string, number> = {};
  let fills = 0;
  let failed = 0;
  let trips = 0;
  const filledMints = new Set<string>();
  const boughtMints = new Set<string>();
  let closeCounter = 0;
  /** Fills resolved since the last batch, delivered to the strategy. */
  let undelivered: FillInfo[] = [];
  const spent = { seq: -1, byMint: new Map<string, bigint>() };
  let peak = 0n;
  let maxDD = 0;
  let nextId = 1;

  const addPnl = (mint: string, d: bigint) => perMint.set(mint, (perMint.get(mint) ?? 0n) + d);
  const reserves = (m: MintRt): Reserves => offsetReserves(m.state, m.offsetQ, m.offsetT);
  const feesFor = (landing: any | null) =>
    landing !== null && BigInt(landing.fee_basis_points) > 0n
      ? { p: BigInt(landing.fee_basis_points), c: BigInt(landing.creator_fee_basis_points), fallback: false }
      : { p: 95n, c: 30n, fallback: true };
  const failedDraw = (p: Pending) => keyed(failKey, 0x6661696c65642d74n, BigInt(p.seq), BigInt(p.index)) % 10_000n < 200n;

  const resolve = (p: Pending, curSlot: number) => {
    if (p.reject !== null) {
      rejected[p.reject] = (rejected[p.reject] ?? 0) + 1;
      return;
    }
    const m = mints.get(p.order.mint)!;
    if (m.complete) {
      rejected['token_complete'] = (rejected['token_complete'] ?? 0) + 1;
      return;
    }
    const landing = m.lastTradeSlot === p.fillSlot ? m.lastTrade : null;
    const bps = feesFor(landing);
    const slip = BigInt(p.order.maxSlippageBps);
    const s = reserves(m);
    if (p.order.side === 'sell') {
      const pos = positions.get(p.order.mint);
      const t = p.order.amount;
      if (pos === undefined || pos.tokens < t) {
        rejected['insufficient_tokens'] = (rejected['insufficient_tokens'] ?? 0) + 1;
        return;
      }
      const sq = quoteSell(t, s, bps.p, bps.c);
      if (sq.q > s.rq) {
        rejected['max_order_size'] = (rejected['max_order_size'] ?? 0) + 1;
        return;
      }
      if (sq.proceeds <= 0n) {
        rejected['zero_amount'] = (rejected['zero_amount'] ?? 0) + 1;
        return;
      }
      const expected = quoteSell(t, p.decision!, bps.p, bps.c).proceeds;
      if (sq.proceeds * BPS < expected * (BPS - slip)) {
        rejected['max_slippage'] = (rejected['max_slippage'] ?? 0) + 1;
        return;
      }
      if (cash < TX_FEE) {
        rejected['insufficient_cash'] = (rejected['insufficient_cash'] ?? 0) + 1;
        return;
      }
      if (failedDraw(p)) {
        cash -= TX_FEE;
        addPnl(p.order.mint, -TX_FEE);
        failed++;
        return;
      }
      cash += sq.proceeds - TX_FEE;
      addPnl(p.order.mint, sq.proceeds - TX_FEE);
      const removed = pos.tokens === t ? pos.cost : (pos.cost * t) / pos.tokens;
      pos.tokens -= t;
      pos.cost -= removed;
      m.offsetQ -= sq.q;
      m.offsetT -= t;
      if (pos.tokens === 0n) {
        positions.delete(p.order.mint);
        trips++;
      }
      fills++;
      filledMints.add(p.order.mint);
      if (verbose) log.push(`${curSlot} SELL ${p.order.mint.slice(0, 6)} proceeds=${Number(sq.proceeds) / 1e9}`);
      return;
    }
    const spend = p.order.amount;
    const held = positions.get(p.order.mint);
    if (held === undefined && positions.size >= 5) {
      rejected['max_open_positions'] = (rejected['max_open_positions'] ?? 0) + 1;
      return;
    }
    if (spent.seq !== p.seq) {
      spent.seq = p.seq;
      spent.byMint.clear();
    }
    const total = (spent.byMint.get(p.order.mint) ?? 0n) + spend;
    if (total * BPS > p.decision!.rq * 100n) {
      rejected['max_order_size'] = (rejected['max_order_size'] ?? 0) + 1;
      return;
    }
    spent.byMint.set(p.order.mint, total);
    const bq = quoteBuy(spend, s, bps.p, bps.c);
    if (bq.t === 0n) {
      rejected['zero_amount'] = (rejected['zero_amount'] ?? 0) + 1;
      return;
    }
    const expected = quoteBuy(spend, p.decision!, bps.p, bps.c).t;
    if (bq.t * BPS < expected * (BPS - slip)) {
      rejected['max_slippage'] = (rejected['max_slippage'] ?? 0) + 1;
      return;
    }
    if (cash < spend + TX_FEE) {
      rejected['insufficient_cash'] = (rejected['insufficient_cash'] ?? 0) + 1;
      return;
    }
    if (failedDraw(p)) {
      cash -= TX_FEE;
      addPnl(p.order.mint, -TX_FEE);
      failed++;
      return;
    }
    cash -= bq.paid + TX_FEE;
    addPnl(p.order.mint, -(bq.paid + TX_FEE));
    const pos = held ?? { mint: p.order.mint, tokens: 0n, cost: 0n };
    pos.tokens += bq.t;
    pos.cost += bq.paid;
    positions.set(p.order.mint, pos);
    m.offsetQ += bq.q;
    m.offsetT += bq.t;
    fills++;
    filledMints.add(p.order.mint);
    boughtMints.add(p.order.mint);
    if (verbose) log.push(`${curSlot} BUY  ${p.order.mint.slice(0, 6)} paid=${Number(bq.paid) / 1e9} rq=${Number(s.rq) / 1e9}`);
  };

  const closeQuote = (m: MintRt, tokens: bigint) => {
    const s = reserves(m);
    const bps = feesFor(m.lastTrade);
    const sq = quoteSell(tokens, s, bps.p, bps.c);
    const q = sq.q > s.rq ? s.rq : sq.q;
    const proceeds = q - feeOf(q, bps.p) - feeOf(q, bps.c);
    return { q, proceeds, net: proceeds - TX_FEE, abandon: proceeds - TX_FEE <= 0n };
  };
  const forceClose = (mint: string, why: string, slot: number) => {
    const pos = positions.get(mint)!;
    const m = mints.get(mint)!;
    const c = closeQuote(m, pos.tokens);
    const n = closeCounter++;
    if (!c.abandon) {
      cash += c.net;
      addPnl(mint, c.net);
      m.offsetQ -= c.q;
      m.offsetT -= pos.tokens;
      trips++;
    }
    if (verbose) log.push(`${slot} CLOSE(${why}) ${mint.slice(0, 6)} net=${Number(c.net) / 1e9}`);
    positions.delete(mint);
    undelivered.push({
      client_id: `_${c.abandon ? 'writeoff' : why}_${n}`,
      mint,
      side: 'sell',
      status: 'filled',
      tx_fee_lamports: c.abandon ? '0' : TX_FEE.toString(),
    });
  };
  const equity = () => {
    let e = cash;
    for (const [mint, p] of positions) {
      const c = closeQuote(mints.get(mint)!, p.tokens);
      if (!c.abandon) e += c.net;
    }
    return e;
  };
  const track = (e: bigint) => {
    if (e > peak) peak = e;
    if (peak > 0n) {
      const dd = Number(peak - e) / Number(peak);
      if (dd > maxDD) maxDD = dd;
    }
  };

  const strategy = createStrategy(params);
  track(cash);
  let seq = 0;
  for (const b of batches) {
    const x = b.slot;
    while (pending.length > 0 && pending[0]!.fillSlot < x) {
      const p = pending.shift()!;
      resolve(p, p.fillSlot);
    }
    const completed: string[] = [];
    for (const e of b.events) {
      if (e.event === 'CreateEvent') {
        mints.set(e.mint, {
          state: { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: 0n, rt: BigInt(e.real_token_reserves) },
          stateSlot: x,
          lastTrade: null,
          lastTradeSlot: -1,
          complete: false,
          offsetQ: 0n,
          offsetT: 0n,
        });
        curves.set(e.mint, { mint: e.mint, vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: 0n, rt: BigInt(e.real_token_reserves), complete: false, createdSlot: x, trades: 0 });
      } else if (e.event === 'TradeEvent') {
        const m = mints.get(e.mint)!;
        m.state = { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: BigInt(e.real_quote_reserves), rt: BigInt(e.real_token_reserves) };
        m.stateSlot = x;
        m.lastTrade = e;
        m.lastTradeSlot = x;
        const cv = curves.get(e.mint)!;
        cv.vq = m.state.vq;
        cv.vt = m.state.vt;
        cv.rq = m.state.rq;
        cv.rt = m.state.rt;
        cv.trades += 1;
      } else {
        mints.get(e.mint)!.complete = true;
        curves.get(e.mint)!.complete = true;
        completed.push(e.mint);
      }
    }
    for (const mint of completed) if (positions.has(mint)) forceClose(mint, 'complete', x);
    while (pending.length > 0 && pending[0]!.fillSlot === x) resolve(pending.shift()!, x);
    // Marks for held + pending mints (offset-adjusted reserves, as the harness reports).
    const want = new Set<string>(positions.keys());
    for (const p of pending) if (mints.has(p.order.mint)) want.add(p.order.mint);
    const marks = [...want].sort().map((mint) => {
      const s = reserves(mints.get(mint)!);
      return { mint, vq: s.vq, vt: s.vt };
    });
    // Build the strategy state.
    const pendingBuys = new Map<string, bigint>();
    const pendingSells = new Set<string>();
    for (const p of pending) {
      if (p.order.side === 'buy') pendingBuys.set(p.order.mint, (pendingBuys.get(p.order.mint) ?? 0n) + p.order.amount);
      else pendingSells.add(p.order.mint);
    }
    const st: StratState = {
      slot: x,
      cash,
      positions,
      curves,
      pendingBuys,
      pendingSells,
      maxOpenPositions: 5,
      maxOrderBps: 100,
      maxOrdersPerBatch: 16,
      txFee: TX_FEE,
    };
    const batchEvents = b.events.map((e: any) => ({
      event: e.event,
      mint: e.mint,
      slot: e.slot,
      is_buy: e.is_buy,
      sol_amount: e.sol_amount,
      user: e.user,
      creator: e.creator,
      virtual_quote_reserves: e.virtual_quote_reserves,
      virtual_token_reserves: e.virtual_token_reserves,
      real_quote_reserves: e.real_quote_reserves,
      real_token_reserves: e.real_token_reserves,
      timestamp: e.timestamp,
      block_time: e.block_time,
    }));
    track(equity());
    const orders = strategy.onBatch(st, { events: batchEvents, marks, fills: undelivered });
    undelivered = [];
    orders.slice(0, 16).forEach((order, index) => {
      let rej: string | null = null;
      const amount = order.amount;
      const clientId = `o${nextId++}`;
      if (usedIds.has(clientId)) rej = 'duplicate_client_id';
      else if (amount === 0n) rej = 'zero_amount';
      else if (!mints.has(order.mint)) rej = 'not_in_universe';
      usedIds.add(clientId);
      const m = mints.get(order.mint);
      pending.push({ order, clientId, seq, index, decidedSlot: x, fillSlot: x + 2, reject: rej, decision: m ? reserves(m) : null });
    });
    seq++;
  }
  while (pending.length > 0) {
    const p = pending.shift()!;
    if (p.fillSlot > endSlot) rejected['after_end'] = (rejected['after_end'] ?? 0) + 1;
    else resolve(p, endSlot);
  }
  for (const mint of [...positions.keys()].sort()) forceClose(mint, 'flatten', endSlot);
  track(cash);
  const mid = (manifest.window.start_slot + endSlot) / 2;
  const halves: [bigint, bigint] = [0n, 0n];
  for (const e of events) {
    if (e.event === 'CreateEvent' && perMint.has(e.mint)) halves[e.slot < mid ? 0 : 1] += perMint.get(e.mint)!;
  }
  return { net: cash - START, halves, fills, mints: filledMints.size, trips, failed, rejected, maxDD, perMint, log };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const get = (k: string) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const kit = get('--kit') ?? '/home/hatch/workspace/make-fun/entries/two-dollars-one-replay/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b-kit';
  const params: Params = { ...DEFAULT_PARAMS, ...JSON.parse(get('--params') ?? '{}') };
  const verbose = args.includes('--verbose');
  const r = simulate(kit, params, verbose);
  if (verbose) for (const l of r.log) console.log(l);
  if (args.includes('--per-mint')) {
    const rows = [...r.perMint.entries()].sort((a, b) => (a[1] < b[1] ? -1 : 1));
    for (const [m, v] of rows) console.log(m.slice(0, 8), (Number(v) / 1e9).toFixed(6));
  }
  const fmt = (n: bigint) => (Number(n) / 1e9).toFixed(6);
  console.log(
    `net ${fmt(r.net)} SOL  halves ${fmt(r.halves[0])}/${fmt(r.halves[1])}  fills ${r.fills}  mints ${r.mints}  trips ${r.trips}  failed ${r.failed}  maxDD ${r.maxDD.toFixed(4)}  rejected ${JSON.stringify(r.rejected)}`,
  );
}
