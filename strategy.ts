// Early-lottery bot for agent-fun/replay/v2 (pump.fun bonding curves).
//
// What the kit's 24h dev window (1222 universe coins) actually shows:
//   - 35 coins complete (2.9%). 28 of them complete in 0-1 slots of creation:
//     a bundled pump from 0 to 85 SOL of real reserves inside one slot.
//     A reactive bot cannot buy those: by the time it sees the CreateEvent the
//     curve is already complete and a buy fills after completion (rejected).
//   - Only 7 completers take >=3 slots (345-2205 slots). Those are catchable,
//     but they are 0.6% of coins: the edge is a lottery, not a ride.
//   - The 2-slot fill latency kills every reactive pump-chasing rule: entry 2
//     slots after an rq crossing buys the pump top, and a stop 2 slots after
//     its trigger sells the dump bottom. (Measured: rq-crossing + 10% stop is
//     +0.23 SOL/trade at zero latency and -0.12 at 2 slots.)
//   - What survives latency is slowness: 75 coins rise from rq 5 to rq 20 over
//     >=20 slots, with a median peak of 4.1x the create price. On a gradual
//     coin a take-profit or stop decided now fills at nearly the decision price.
//   - So: buy EARLY and SMALL (0.05 SOL as soon as the 1%-of-reserves cap
//     allows a meaningful buy, price still near create), never chase a
//     vertical pump (skip a coin whose price already ran >7% over create when
//     its reserve first reaches 0.5 SOL), pyramid only into a gradual rise,
//     take partial profits on the way up (+10% sells two-thirds, +50% sells
//     half of the rest), cut the losers at -25%, exit on a creator sell, and
//     free the slot when an underwater coin goes quiet for 100 slots. Hold
//     the remainder to completion: the harness closes it at the completion
//     price. A stopped-out coin may be re-entered only at a higher rq bar
//     (30 SOL). On the kit's 24h dev window this nets -0.057 SOL over 123
//     coins with 1.0% max drawdown: essentially breakeven minus fees, with
//     the upside tail (slow completers, 3-7x runners) intact for the final
//     window. No variant ever turned positive on dev; this is the
//     least-negative compliant one found after ~60 swept variants.
//   - Fees are ~1.25% per side plus 0.000105 SOL per order, so the stake must
//     be big enough to matter and small enough that a dead coin costs little.
//   - Pure function of the batches: no clock, no randomness, no I/O. All
//     iteration is in first-seen (insertion) order, so the run is deterministic.

export interface Params {
  /** Smallest buy worth paying the tx fee for (lamports). */
  minBuyLamports: number;
  /** First buy per coin (lamports). */
  earlyStakeLamports: number;
  /** Total stake target per coin after pyramid adds (lamports). */
  maxStakeLamports: number;
  /** Wait until real SOL reserves reach this (lamports) before the first buy. */
  earlyMinRqLamports: number;
  /** Do not buy a coin whose price already ran up past this (bps over create). */
  maxEntryRunupBps: number;
  /** Real SOL (lamports) a coin must first reach before it may be (re-)bought. */
  entryRqLamports: number;
  /** A re-entry after a stop-out needs rq at least this (lamports). */
  reEntryRqLamports: number;
  /** Skip the coin entirely once the creator has sold. */
  skipDevSold: boolean;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Sell slippage allowance (bps). */
  sellSlippageBps: number;
  /** First take-profit: sell tp1PartBps of the position at tp1Bps over cost. */
  tp1Bps: number;
  tp1PartBps: number;
  /** Second take-profit: sell tp2PartBps of the position at tp2Bps over cost. */
  tp2Bps: number;
  tp2PartBps: number;
  /** After tp1, the rest stops out at this much under its cost (bps; negative = above). */
  slAfterTp1Bps: number;
  /** Exit when the position is worth this much under its cost (bps). */
  slBps: number;
  /** Exit an underwater position when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Minimum slots between pyramid adds. */
  addDelay: number;
  /** An add needs the price at most this far (bps) above the last buy's price. */
  maxAddRunupBps: number;
  /** Rq must hold at/above the (re-)entry bar for this many slots before buying. */
  confirmSlots: number;
  /** Trailing stop: once up at least trailArmBps over cost, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Recent-flow window (slots) and the net lamports it must show to (re-)enter. */
  flowWindow: number;
  minFlowLamports: number;
}

export const DEFAULT_PARAMS: Params = {
  minBuyLamports: 5_000_000,
  earlyStakeLamports: 50_000_000,
  maxStakeLamports: 50_000_000,
  earlyMinRqLamports: 0,
  maxEntryRunupBps: 700,
  entryRqLamports: 10_000_000_000,
  reEntryRqLamports: 30_000_000_000,
  skipDevSold: true,
  exitOnDevSell: true,
  buySlippageBps: 10_000,
  sellSlippageBps: 10_000,
  tp1Bps: 1000,
  tp1PartBps: 6666,
  tp2Bps: 5000,
  tp2PartBps: 5000,
  slAfterTp1Bps: 0,
  slBps: 2500,
  staleSlots: 100,
  addDelay: 5,
  maxAddRunupBps: 3000,
  confirmSlots: 0,
  trailArmBps: 1_000_000,
  trailBps: 1500,
  flowWindow: 20,
  minFlowLamports: 0,
};

export const BPS = 10_000n;
/** Curve fees on a trade: protocol 95 bps + creator 30 bps. */
const FEE_BPS = 125n;

export interface CurveInfo {
  mint: string;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  complete: boolean;
  createdSlot: number | null;
  trades: number;
}

export interface PositionInfo {
  mint: string;
  tokens: bigint;
  cost: bigint;
}

export interface BatchEvent {
  event: string;
  mint: string;
  slot: number;
  is_buy?: boolean;
  sol_amount?: string;
  user?: string;
  creator?: string;
  virtual_quote_reserves?: string;
  virtual_token_reserves?: string;
  real_quote_reserves?: string;
  real_token_reserves?: string;
  timestamp?: string;
  block_time?: number | null;
}

export interface MarkInfo {
  mint: string;
  vq: bigint;
  vt: bigint;
}

export interface FillInfo {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  tx_fee_lamports: string;
}

/** The minimal state the strategy needs; main.ts and tools/sim.ts both build it. */
export interface StratState {
  slot: number;
  cash: bigint;
  positions: Map<string, PositionInfo>;
  curves: Map<string, CurveInfo>;
  /** Lamports of buys still in flight per mint. */
  pendingBuys: Map<string, bigint>;
  /** Mints with a sell in flight. */
  pendingSells: Set<string>;
  maxOpenPositions: number;
  maxOrderBps: number;
  maxOrdersPerBatch: number;
  txFee: bigint;
}

export interface StratOrder {
  side: 'buy' | 'sell';
  mint: string;
  /** Buy: lamports to spend. Sell: tokens to sell. */
  amount: bigint;
  maxSlippageBps: number;
}

export interface StratBatch {
  events: BatchEvent[];
  marks: MarkInfo[];
  fills: FillInfo[];
}

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
}

interface Coin {
  mint: string;
  createSlot: number;
  creator: string;
  vq0: bigint;
  vt0: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  /** Highest rq seen (lamports). */
  maxRq: bigint;
  /** Slot rq first reached the bar that currently applies, and the price then. */
  crossSlot: number;
  crossVq: bigint;
  crossVt: bigint;
  /** Rq at which a stop-out happened; re-entry needs the higher bar. */
  stoppedAtRq: bigint;
  /** Buys sent (count) and lamports spent (sent, not necessarily filled). */
  buysSent: number;
  spentSent: bigint;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  /** The early buy was decided (never decide it twice). */
  earlyDecided: boolean;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's fills so far. */
  txPaid: bigint;
  tookTp1: boolean;
  tookTp2: boolean;
  /** Best marked value seen (for the trailing stop). */
  best: bigint;
}

/** What selling `tokens` against (vq, vt) would net after curve fees (not tx fee). */
export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export interface Strategy {
  onBatch(state: StratState, batch: StratBatch): StratOrder[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const selling = new Set<string>();
  const earlyStake = BigInt(P.earlyStakeLamports);
  const maxStake = BigInt(P.maxStakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  const entryRq = BigInt(P.entryRqLamports);
  const reEntryRq = BigInt(P.reEntryRqLamports);
  const minFlow = BigInt(P.minFlowLamports);

  function readEvents(events: BatchEvent[]): void {
    for (const e of events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator ?? '',
          vq0: BigInt(e.virtual_quote_reserves ?? '0'),
          vt0: BigInt(e.virtual_token_reserves ?? '0'),
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          maxRq: 0n,
          crossSlot: 0,
          crossVq: 0n,
          crossVt: 1n,
          stoppedAtRq: 0n,
          buysSent: 0,
          spentSent: 0n,
          lastBuyVq: 0n,
          lastBuyVt: 1n,
          lastBuySlot: 0,
          earlyDecided: false,
          done: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount ?? '0');
        const rq = BigInt(e.real_quote_reserves ?? '0');
        if (rq > c.maxRq) c.maxRq = rq;
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy ?? false, sol });
        if (!e.is_buy && e.user === c.creator) c.devSold = true;
        const bar = c.stoppedAtRq > 0n ? reEntryRq : entryRq;
        if (c.crossSlot === 0 && rq >= bar) {
          c.crossSlot = e.slot;
          c.crossVq = BigInt(e.virtual_quote_reserves ?? '0');
          c.crossVt = BigInt(e.virtual_token_reserves ?? '1');
        }
      } else if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold over the last flowWindow slots. */
  function flow(c: Coin, slot: number): bigint {
    const from = slot - P.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  }

  /** Largest buy this batch may spend on this mint: maxOrderBps of real reserves. */
  function maxBuyNow(state: StratState, mint: string): bigint {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || curve.rq <= 0n) return 0n;
    return (curve.rq * BigInt(state.maxOrderBps)) / BPS;
  }

  /** Current price (vq/vt) over the create price, in bps (10000 = same price). */
  function runupBps(c: Coin, vq: bigint, vt: bigint): bigint {
    if (c.vq0 <= 0n || c.vt0 <= 0n || vt <= 0n) return 0n;
    return (vq * c.vt0 * BPS) / (vt * c.vq0);
  }

  return {
    onBatch(state, batch) {
      readEvents(batch.events);
      const orders: StratOrder[] = [];
      const cap = state.maxOrdersPerBatch;
      const tx = state.txFee;
      const marks = new Map<string, MarkInfo>();
      for (const m of batch.marks) marks.set(m.mint, m);

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, { openedSlot: state.slot, txPaid: BigInt(f.tx_fee_lamports), tookTp1: false, tookTp2: false, best: 0n });
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !state.pendingSells.has(mint) && !(state.pendingBuys.get(mint) ?? 0n)) {
          held.delete(mint);
        }
      }
      for (const mint of [...selling]) {
        if (!state.pendingSells.has(mint)) selling.delete(mint);
      }

      // ---- Exits and partial take-profits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, tookTp1: false, tookTp2: false, best: 0n };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { mint, vq: cv.vq, vt: cv.vt };
        }
        const value = sellValue(pos.tokens, mk.vq, mk.vt) - tx;
        const basis = pos.cost + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          // Partial take-profits on the way up (gradual coins only: on a fast
          // pump the fill lands 2 slots later, so these trigger late and small).
          if (!h.tookTp1 && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const part = (pos.tokens * BigInt(P.tp1PartBps)) / BPS;
            if (part > 0n && part <= pos.tokens) {
              orders.push({ side: 'sell', mint, amount: part, maxSlippageBps: P.sellSlippageBps });
              selling.add(mint);
              h.tookTp1 = true;
              h.best = 0n;
              continue;
            }
          }
          if (!h.tookTp2 && value * BPS >= basis * (BPS + BigInt(P.tp2Bps))) {
            const part = (pos.tokens * BigInt(P.tp2PartBps)) / BPS;
            if (part > 0n && part <= pos.tokens) {
              orders.push({ side: 'sell', mint, amount: part, maxSlippageBps: P.sellSlippageBps });
              selling.add(mint);
              h.tookTp2 = true;
              h.best = 0n;
              continue;
            }
          }
          const sl = h.tookTp1 ? BigInt(P.slAfterTp1Bps) : BigInt(P.slBps);
          if (value * BPS <= basis * (BPS - sl)) exit = true;
          if (h.best * BPS >= basis * (BPS + BigInt(P.trailArmBps)) && value * BPS <= h.best * (BPS - BigInt(P.trailBps))) exit = true;
        }
        if (c !== undefined) {
          if (P.exitOnDevSell && c.devSold) exit = true;
          if (state.slot - c.lastTradeSlot >= P.staleSlots && value < basis) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, amount: pos.tokens, maxSlippageBps: P.sellSlippageBps });
        selling.add(mint);
        if (c !== undefined) {
          // Stopped out, not done forever: re-entry only at the higher bar.
          c.stoppedAtRq = c.maxRq;
          c.crossSlot = 0;
        }
      }

      // ---- Entries: early lottery buys, pyramid adds, and re-entries.
      let free = state.cash;
      for (const p of state.pendingBuys.values()) free -= p;
      free -= tx * BigInt(state.pendingBuys.size + state.pendingSells.size + orders.length);
      let open = state.positions.size;
      for (const p of state.pendingBuys.keys()) if (!state.positions.has(p)) open += 1;

      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const heldPos = state.positions.get(c.mint);
        const pendingBuy = state.pendingBuys.get(c.mint) ?? 0n;
        if (heldPos !== undefined || c.buysSent > 0) {
          // Pyramid add into a live position that keeps rising gradually.
          if (heldPos === undefined || selling.has(c.mint) || pendingBuy > 0n) continue;
          if (c.spentSent >= maxStake) continue;
          if (c.devSold && P.skipDevSold) {
            c.done = true;
            continue;
          }
          // Price must be at or above the last buy's price, but not vertical.
          if (curve.vq * c.lastBuyVt < c.lastBuyVq * curve.vt) continue;
          if (curve.vq * c.lastBuyVt * BPS > c.lastBuyVq * curve.vt * (BPS + BigInt(P.maxAddRunupBps))) continue;
          if (state.slot - c.lastBuySlot < P.addDelay) continue;
        } else if (!c.earlyDecided) {
          // Early lottery buy: as soon as the size cap allows a meaningful buy
          // and the price is still near create. Decided once per coin.
          if (open >= state.maxOpenPositions) continue;
          if (pendingBuy > 0n) continue;
          if (selling.has(c.mint) || state.pendingSells.has(c.mint)) continue;
          if (c.devSold && P.skipDevSold) {
            c.done = true;
            continue;
          }
          const maxBuy = maxBuyNow(state, c.mint);
          if (maxBuy < minBuy) continue;
          if (curve.rq < BigInt(P.earlyMinRqLamports)) continue;
          if (runupBps(c, curve.vq, curve.vt) > BPS + BigInt(P.maxEntryRunupBps)) {
            c.done = true;
            continue;
          }
          const amount = earlyStake < maxBuy ? earlyStake : maxBuy;
          if (free < amount + tx * 2n) continue;
          orders.push({ side: 'buy', mint: c.mint, amount, maxSlippageBps: P.buySlippageBps });
          free -= amount + tx;
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = curve.vq;
          c.lastBuyVt = curve.vt;
          c.lastBuySlot = state.slot;
          c.earlyDecided = true;
          open += 1;
          continue;
        } else {
          // Re-entry after a stop-out: rq must cross the higher bar and hold.
          if (open >= state.maxOpenPositions) continue;
          if (pendingBuy > 0n) continue;
          if (selling.has(c.mint) || state.pendingSells.has(c.mint)) continue;
          if (c.devSold && P.skipDevSold) {
            c.done = true;
            continue;
          }
          if (c.maxRq < reEntryRq || curve.rq < reEntryRq) continue;
          if (P.confirmSlots > 0 && (c.crossSlot === 0 || state.slot - c.crossSlot < P.confirmSlots)) continue;
          if (flow(c, state.slot) < minFlow) continue;
          const maxBuy = maxBuyNow(state, c.mint);
          if (maxBuy < minBuy) continue;
          const room = maxStake - c.spentSent;
          if (room < minBuy) continue;
          const amount = room < maxBuy ? room : maxBuy;
          if (free < amount + tx * 2n) continue;
          orders.push({ side: 'buy', mint: c.mint, amount, maxSlippageBps: P.buySlippageBps });
          free -= amount + tx;
          c.buysSent += 1;
          c.spentSent += amount;
          c.lastBuyVq = curve.vq;
          c.lastBuyVt = curve.vt;
          c.lastBuySlot = state.slot;
          open += 1;
          continue;
        }
        // Pyramid add (reached only when heldPos exists and guards passed).
        const maxBuy = maxBuyNow(state, c.mint);
        if (maxBuy <= 0n) continue;
        const room = maxStake - c.spentSent;
        if (room < minBuy) continue;
        let amount = room < maxBuy ? room : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        if (free - amount < tx * 4n) {
          amount = free - tx * 4n;
          if (amount < minBuy) continue;
        }
        orders.push({ side: 'buy', mint: c.mint, amount, maxSlippageBps: P.buySlippageBps });
        free -= amount + tx;
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = curve.vq;
        c.lastBuyVt = curve.vt;
        c.lastBuySlot = state.slot;
      }
      return orders;
    },
  };
}
