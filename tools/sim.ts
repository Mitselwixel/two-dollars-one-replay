// tools/sim.ts — simulator replay OFFLINE untuk strategi ini (bukan grader).
//
// Menjalankan createStrategy() dari strategy.ts di atas dataset dev kit dengan
// BotState asli dari vendor/makefun-bot.ts, meniru harness pumpfun-replay/v2
// secara sederhana:
// - batch per slot (termasuk slot kosong, agar time-exit bekerja),
// - order terisi 2 slot setelah putusan (latency_slots) pada harga terakhir
//   yang diketahui sebelum slot pengisian,
// - fee kurva 95 + 30 bps per trade + tx fee 105.000 lamports per order,
// - slippage dan failed_tx (2%) DIABAIKAN — hasil ini perkiraan, bukan skor
//   resmi; skor resmi dari `node cli/makefun.mjs grade-local`.
//
// Cara jalan (dari root repo):
//   node tools/sim.ts --dataset <dir dataset kit> [--max-slots N] [--out result.json]
//
// Deterministik: tanpa jam/random; urutan event diurutkan (slot, urutan file).

import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import {
  BotState,
  LAMPORTS_PER_SOL,
  type Batch,
  type ChainEvent,
  type Fill,
  type Hello,
  type Order,
} from "../vendor/makefun-bot.ts";
import { createStrategy, DEFAULT_PARAMS } from "../strategy.ts";

const CURVE_FEE_BPS = 125; // protocol 95 + creator 30
const TX_FEE_LAMPORTS = 105_000n; // base 5.000 + priority 100.000

function parseArgs(argv: string[]): {
  dataset: string;
  maxSlots: number;
  out: string;
  overrides: Partial<Record<string, number>>;
} {
  let dataset = "";
  let maxSlots = Number.POSITIVE_INFINITY;
  let out = "";
  const overrides: Partial<Record<string, number>> = {};
  const numFlags: Record<string, string> = {
    "--min-age": "minAgeSlots",
    "--min-real": "minRealSolLamports",
    "--min-mcap": "minMcapSolLamports",
    "--pullback": "pullbackBps",
    "--rebound": "reboundBps",
    "--stake": "stakeLamports",
    "--max-coins": "maxCoins",
    "--tp": "takeProfitBps",
    "--sl": "stopLossBps",
    "--max-hold": "maxHoldSlots",
    "--max-track": "maxTrackSlots",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dataset" && argv[i + 1]) dataset = argv[++i];
    else if (a === "--max-slots" && argv[i + 1]) maxSlots = Number(argv[++i]);
    else if (a === "--out" && argv[i + 1]) out = argv[++i];
    else if (numFlags[a] && argv[i + 1]) overrides[numFlags[a] as string] = Number(argv[++i]);
  }
  if (!dataset) {
    throw new Error("pakai --dataset <dir dataset kit>");
  }
  return { dataset, maxSlots, out, overrides };
}

function readEvents(datasetDir: string): ChainEvent[] {
  const eventsDir = path.join(datasetDir, "events");
  const files = fs.readdirSync(eventsDir).filter((f) => f.endsWith(".ndjson.gz")).sort();
  const events: ChainEvent[] = [];
  for (const f of files) {
    const raw = zlib.gunzipSync(fs.readFileSync(path.join(eventsDir, f))).toString("utf8");
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      events.push(JSON.parse(t) as ChainEvent);
    }
  }
  // Urutan deterministik: slot naik, lalu urutan asal (stable sort).
  events.sort((a, b) => a.slot - b.slot);
  return events;
}

function priceOf(e: ChainEvent): number {
  if (e.event === "TradeEvent" || e.event === "CreateEvent") {
    const vt = Number(BigInt(e.virtual_token_reserves));
    const vq = Number(BigInt(e.virtual_quote_reserves));
    if (vt > 0 && vq > 0) return vq / vt;
  }
  return 0;
}

interface Pending {
  order: Order;
  decidedSlot: number;
  decisionPrice: number;
}

function main(): void {
  const { dataset, maxSlots, out, overrides } = parseArgs(process.argv);
  const events = readEvents(dataset);
  if (events.length === 0) throw new Error("dataset kosong");

  const params = {
    ...DEFAULT_PARAMS,
    ...Object.fromEntries(
      Object.entries(overrides).map(([k, v]) => [
        k,
        k === "minRealSolLamports" || k === "minMcapSolLamports" || k === "stakeLamports" ? BigInt(Math.round(v * 1e9)) : v,
      ]),
    ),
  };

  const hello: Hello = {
    type: "hello",
    protocol: "agent-fun/replay/v2",
    seed: "1",
    universe: {
      program: "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
      quote: "SOL",
      mayhem: "excluded",
      exclude_cashback: true,
      sample: { hash: "sha256", modulus: 16, residue: 15 },
    },
    capital: { lamports: "10000000000" },
    caps: {
      max_open_positions: 5,
      max_order_bps_of_real_reserve: 100,
      max_orders_per_batch: 16,
      shorts: false,
      leverage: false,
    },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: "5000",
      priority_fee_lamports: "100000",
      failed_tx_bps: 200,
    },
  };

  const state = new BotState(hello);
  const onBatch = createStrategy(params);

  // Kelompokkan event per slot.
  const bySlot = new Map<number, ChainEvent[]>();
  let minSlot = Number.POSITIVE_INFINITY;
  let maxSlot = 0;
  for (const e of events) {
    let arr = bySlot.get(e.slot);
    if (!arr) {
      arr = [];
      bySlot.set(e.slot, arr);
    }
    arr.push(e);
    if (e.slot < minSlot) minSlot = e.slot;
    if (e.slot > maxSlot) maxSlot = e.slot;
  }
  const lastSlot = Math.min(maxSlot, minSlot + maxSlots - 1);

  // Ledger simulasi.
  let cash = 10_000_000_000n;
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  const latestPrice = new Map<string, number>();
  const pending: Pending[] = [];
  let peakEquity = 10_000_000_000n;
  let maxDdBps = 0;
  let fills = 0;
  let buys = 0;
  let sells = 0;
  let rejected = 0;
  const coins = new Set<string>();
  let seq = 0;

  const accountSnapshot = () => ({
    cash_lamports: cash.toString(),
    positions: [...positions.entries()]
      .filter(([, p]) => p.tokens > 0n)
      .map(([mint, p]) => ({ mint, token_amount: p.tokens.toString(), cost_lamports: p.cost.toString() })),
  });

  for (let slot = minSlot; slot <= lastSlot; slot++) {
    const slotEvents = bySlot.get(slot) ?? [];

    // (a) Selesaikan order yang jatuh tempo (diputuskan 2 slot lalu).
    const dueFills: Fill[] = [];
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (p.decidedSlot + 2 !== slot) continue;
      pending.splice(i, 1);
      const price = latestPrice.get(p.order.mint) ?? p.decisionPrice;
      if (price <= 0) {
        rejected++;
        dueFills.push({
          client_id: p.order.client_id, mint: p.order.mint, side: p.order.side,
          status: "rejected", reason: "zero_amount", decided_slot: p.decidedSlot, slot,
          quote_lamports: "0", token_amount: "0", fee_lamports: "0",
          tx_fee_lamports: TX_FEE_LAMPORTS.toString(), fee_fallback: false,
        });
        continue;
      }
      if (p.order.side === "buy") {
        const quote = BigInt(p.order.quote_lamports);
        const net = (quote * BigInt(10_000 - CURVE_FEE_BPS)) / 10_000n;
        const tokens = BigInt(Math.floor(Number(net) / price));
        if (tokens <= 0n || cash < quote + TX_FEE_LAMPORTS) {
          rejected++;
          dueFills.push({
            client_id: p.order.client_id, mint: p.order.mint, side: "buy",
            status: "rejected", reason: "insufficient_cash", decided_slot: p.decidedSlot, slot,
            quote_lamports: "0", token_amount: "0", fee_lamports: "0",
            tx_fee_lamports: TX_FEE_LAMPORTS.toString(), fee_fallback: false,
          });
          continue;
        }
        cash -= quote + TX_FEE_LAMPORTS;
        const pos = positions.get(p.order.mint) ?? { tokens: 0n, cost: 0n };
        pos.tokens += tokens;
        pos.cost += quote + TX_FEE_LAMPORTS;
        positions.set(p.order.mint, pos);
        coins.add(p.order.mint);
        buys++;
        fills++;
        dueFills.push({
          client_id: p.order.client_id, mint: p.order.mint, side: "buy",
          status: "filled", reason: null, decided_slot: p.decidedSlot, slot,
          quote_lamports: quote.toString(), token_amount: tokens.toString(),
          fee_lamports: (quote - net).toString(), tx_fee_lamports: TX_FEE_LAMPORTS.toString(),
          fee_fallback: false,
        });
      } else {
        const held = positions.get(p.order.mint);
        const want = BigInt(p.order.token_amount);
        const sellTokens = held && held.tokens >= want ? want : held?.tokens ?? 0n;
        if (sellTokens <= 0n) {
          rejected++;
          dueFills.push({
            client_id: p.order.client_id, mint: p.order.mint, side: "sell",
            status: "rejected", reason: "insufficient_tokens", decided_slot: p.decidedSlot, slot,
            quote_lamports: "0", token_amount: "0", fee_lamports: "0",
            tx_fee_lamports: TX_FEE_LAMPORTS.toString(), fee_fallback: false,
          });
          continue;
        }
        const gross = BigInt(Math.floor(Number(sellTokens) * price));
        const net = (gross * BigInt(10_000 - CURVE_FEE_BPS)) / 10_000n;
        cash += net - TX_FEE_LAMPORTS;
        if (held) {
          held.tokens -= sellTokens;
          if (held.tokens === 0n) positions.delete(p.order.mint);
        }
        sells++;
        fills++;
        dueFills.push({
          client_id: p.order.client_id, mint: p.order.mint, side: "sell",
          status: "filled", reason: null, decided_slot: p.decidedSlot, slot,
          quote_lamports: net.toString(), token_amount: sellTokens.toString(),
          fee_lamports: (gross - net).toString(), tx_fee_lamports: TX_FEE_LAMPORTS.toString(),
          fee_fallback: false,
        });
      }
    }

    // (b) Bangun batch slot ini dan jalankan strategi.
    const batch: Batch = {
      type: "batch",
      seq: seq++,
      slot,
      events: slotEvents,
      marks: [],
      fills: dueFills,
      account: accountSnapshot(),
    };
    state.applyBatch(batch);
    let rawOrders;
    try {
      rawOrders = onBatch(state, batch);
    } catch (err) {
      console.error(`strategi gagal di slot ${slot}:`, err);
      process.exitCode = 1;
      return;
    }
    let validated: Order[];
    try {
      validated = state.toOrders(rawOrders);
    } catch (err) {
      console.error(`order tidak valid di slot ${slot}:`, err);
      process.exitCode = 1;
      return;
    }
    state.recordOrders(validated);
    for (const o of validated) {
      pending.push({ order: o, decidedSlot: slot, decisionPrice: latestPrice.get(o.mint) ?? 0 });
    }

    // (c) Perbarui harga terakhir dari event slot ini.
    for (const e of slotEvents) {
      const px = priceOf(e);
      if (px > 0) latestPrice.set(e.mint, px);
    }

    // (d) Ekuitas + drawdown (mark-to-market).
    let equity = cash;
    for (const [mint, pos] of positions) {
      const px = latestPrice.get(mint);
      if (px !== undefined) equity += BigInt(Math.floor(Number(pos.tokens) * px));
    }
    if (equity > peakEquity) peakEquity = equity;
    if (peakEquity > 0n) {
      const ddBps = Number(((peakEquity - equity) * 10_000n) / peakEquity);
      if (ddBps > maxDdBps) maxDdBps = ddBps;
    }
  }

  // Flatten sisa posisi pada harga terakhir.
  for (const [mint, pos] of [...positions.entries()]) {
    const px = latestPrice.get(mint);
    if (px !== undefined && pos.tokens > 0n) {
      const gross = BigInt(Math.floor(Number(pos.tokens) * px));
      const net = (gross * BigInt(10_000 - CURVE_FEE_BPS)) / 10_000n;
      cash += net - TX_FEE_LAMPORTS;
      sells++;
      fills++;
    }
    positions.delete(mint);
  }

  const netPnlLamports = cash - 10_000_000_000n;
  const summary = {
    params: Object.fromEntries(
      Object.entries(params).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) / 1e9 : v]),
    ),
    slots: lastSlot - minSlot + 1,
    events: events.length,
    coins: coins.size,
    buys,
    sells,
    fills,
    rejected,
    netPnlSol: Number(netPnlLamports) / Number(LAMPORTS_PER_SOL),
    endingCashSol: Number(cash) / Number(LAMPORTS_PER_SOL),
    maxDrawdownPct: maxDdBps / 100,
    meetsMinCoins: coins.size >= 20,
    meetsDrawdown: maxDdBps / 100 <= 50,
    profitable: netPnlLamports > 0n,
    note: "Perkiraan offline: slippage dan failed_tx 2% diabaikan; skor resmi dari grade-local.",
  };
  console.log(JSON.stringify(summary, null, 2));
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(summary, null, 2) + "\n", { mode: 0o644 });
  }
}

main();
