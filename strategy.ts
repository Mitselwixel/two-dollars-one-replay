// strategy.ts — strategi konservatif late-stage, stake kecil (pumpfun-replay/v2).
//
// Pengetahuan dari entry pumpfun sebelumnya (bukan kode):
// - Momentum murni RUGI; terbaik sejauh ini late-stage stake kecil net -0,052 SOL.
// - Build pertama bounty ini grade-local -0,0666 SOL (123 coin, 596 fill, DD 0,996%)
//   dengan entry yang terlalu longgar.
//
// Prinsip rebuild ini (semua ambang dalam satuan slot; 1 slot Solana ~0,4 dtk,
// jadi 600 slot ~ 4 menit, 1800 slot ~ 12 menit):
// - LATE-STAGE RINGAN: coin baru dipertimbangkan setelah berumur >= 600 slot
//   sejak CreateEvent, real SOL di kurva >= 1 SOL, dan market cap >= 28 SOL
//   (mcap awal kurva pump.fun ~28 SOL). Gate dibuat longgar dengan sengaja:
//   jendela final hanya 6 jam dan guardrail menuntut >= 20 coin — varian ketat
//   (umur 2400 slot, real 5 SOL, mcap 40 SOL) hanya memberi 32 coin/24 jam di
//   dev, alias ~9 coin di jendela final: GAGAL guardrail. Varian longgar memberi
//   107 coin/24 jam (~27 coin di final).
// - ENTRY CEPAT: setelah lolos gate, beli pada penurunan >= 1% dari puncak
//   (bukan breakout awal yang rawan rug, bukan pula menunggu pullback dalam
//   yang jarang datang).
// - STAKE KECIL: 0,05 SOL per coin (dibatasi juga oleh cap harness: maks 1% dari
//   real reserve per reply), maks 120 coin diputuskan, maks 5 posisi terbuka
//   (caps.max_open_positions) — slot bebas mengatur throughput.
// - KELUAR KETAT: take-profit +10%, stop-loss -6%, exit waktu maks 1800 slot.
//   Sweep offline 12 varian di dev window menunjukkan exit ketat kalah paling
//   sedikit (TP lebar +50%/+100% justru lebih rugi: coin yang naik jarang
//   bertahan, yang turun menggerus). Harga entry diambil dari FILL beli
//   (quote/token), bukan harga saat putusan, karena order terisi 2 slot
//   setelah putusan (latency_slots).
// - Satu posisi per coin, tanpa averaging down; coin yang diputuskan (dibeli
//   atau dilewati karena complete/timeout) tidak dipertimbangkan lagi.
// - Deterministik penuh: urutan event batch, Map insertion order, aritmetika
//   float IEEE yang sama untuk input yang sama; tanpa jam, env, atau random.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type ChainEvent,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

export interface StrategyParams {
  minAgeSlots: number;
  minRealSolLamports: bigint;
  minMcapSolLamports: bigint;
  pullbackBps: number;
  reboundBps: number;
  maxEntryVsPeakBps: number;
  stakeLamports: bigint;
  maxCoins: number;
  takeProfitBps: number;
  stopLossBps: number;
  maxHoldSlots: number;
  maxTrackSlots: number;
  maxSlippageBps: number;
  minBuyLamports: bigint;
}

export const DEFAULT_PARAMS: StrategyParams = {
  minAgeSlots: 600, // ~4 menit — cukup untuk menyaring rug instan, longgar demi kuota coin
  minRealSolLamports: 1_000_000_000n, // 1 SOL real di kurva
  minMcapSolLamports: 28_000_000_000n, // 28 SOL market cap (= mcap awal kurva)
  pullbackBps: 100, // turun >= 1% dari puncak — beli segera setelah gate lolos
  reboundBps: 0, // tanpa syarat mantul (harga >= dasar sudah cukup)
  maxEntryVsPeakBps: 9700, // entry <= 97% puncak
  stakeLamports: 50_000_000n, // 0,05 SOL per coin
  maxCoins: 120, // longgar: jendela final 6 jam butuh >= 20 coin
  takeProfitBps: 1000, // +10% — ketat, karena coin pump.fun cenderung turun
  stopLossBps: 600, // -6%
  maxHoldSlots: 1800, // ~12 menit
  maxTrackSlots: 10800, // buang coin yang tak kunjung entry (~72 menit)
  maxSlippageBps: 1000, // 10%
  minBuyLamports: 10_000_000n, // 0,01 SOL — syarat round trip guardrail
};

/** Harga SOL per base unit token, dari virtual reserves kurva. */
function curvePriceSol(curve: {
  virtual_token_reserves: bigint;
  virtual_quote_reserves: bigint;
}): number {
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt;
}

/** Market cap dalam SOL: harga x total supply (base unit) / 1e9. */
function curveMcapSol(priceSol: number, totalSupply: bigint): number {
  return (priceSol * Number(totalSupply)) / Number(LAMPORTS_PER_SOL);
}

interface Tracked {
  firstSeenSlot: number;
  gateSlot: number;
  peak: number;
  trough: number;
  totalSupply: bigint;
}

interface Entry {
  price: number;
  slot: number;
}

export function createStrategy(params: StrategyParams) {
  const tracked = new Map<string, Tracked>();
  const supply = new Map<string, bigint>();
  const firstSeen = new Map<string, number>();
  const decided = new Set<string>();
  const entries = new Map<string, Entry>();
  let coinsDecided = 0;
  let batchCount = 0;

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = state.slot;
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    batchCount++;

    // 1) Lipat fills: catat harga entry dari fill beli; hapus entry posisi yang tutup.
    for (const fill of batch.fills) {
      if (fill.status !== "filled") continue;
      if (fill.client_id.startsWith("_")) {
        // Penutupan harness (_complete_ / _flatten_ / _writeoff_): posisi hilang.
        entries.delete(fill.mint);
        continue;
      }
      if (fill.side === "buy") {
        const tokens = Number(BigInt(fill.token_amount));
        const quote = Number(BigInt(fill.quote_lamports));
        if (tokens > 0 && quote > 0) {
          entries.set(fill.mint, { price: quote / tokens, slot: fill.slot });
        }
      } else {
        entries.delete(fill.mint);
      }
    }
    // Posisi yang sudah tidak ada di state (ditutup harness) -> hapus entrinya.
    for (const mint of [...entries.keys()]) {
      if (!state.positions.has(mint)) entries.delete(mint);
    }

    // 2) Catat CreateEvent: total supply + slot pertama terlihat.
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        supply.set(e.mint, BigInt(e.token_total_supply));
        if (!firstSeen.has(e.mint)) firstSeen.set(e.mint, e.slot);
      } else if (!firstSeen.has(e.mint)) {
        firstSeen.set(e.mint, e.slot);
      }
    }

    // 3) EXIT dulu: TP / SL / time-exit untuk posisi yang sudah terisi.
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === "sell") pendingSell.add(p.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingSell.has(mint)) continue; // sell sudah dikirim, tunggu fill
      const entry = entries.get(mint);
      if (!entry) continue; // beli belum terisi — belum ada harga entry
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = curvePriceSol(curve);
      if (price <= 0) continue;
      const chgBps = Math.round(((price - entry.price) / entry.price) * 10_000);
      const heldSlots = slot - entry.slot;
      const reason =
        chgBps >= params.takeProfitBps
          ? "take-profit"
          : chgBps <= -params.stopLossBps
            ? "stop-loss"
            : heldSlots >= params.maxHoldSlots
              ? "time-exit"
              : null;
      if (reason === null) continue;
      orders.push({
        side: "sell",
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: params.maxSlippageBps,
      });
      entries.delete(mint);
    }

    // 4) ENTRY: telusuri event batch ini dalam urutan kedatangan.
    const seenThisBatch = new Set<string>();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (coinsDecided >= params.maxCoins) break;
      const mint = e.mint;
      if (seenThisBatch.has(mint)) continue;
      seenThisBatch.add(mint);
      if (decided.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve) continue;
      if (curve.complete) {
        // Kurva selesai: tidak bisa ditrade lagi — buang tracking, tanpa makan
        // anggaran maxCoins (bukan keputusan beli).
        tracked.delete(mint);
        decided.add(mint);
        continue;
      }
      if (state.committedPositionCount() + orders.filter((o) => o.side === "buy").length >= caps.max_open_positions) continue;

      const price = curvePriceSol(curve);
      if (price <= 0) continue;
      const createdSlot = curve.created_slot ?? firstSeen.get(mint) ?? slot;
      const ageSlots = slot - createdSlot;
      const totalSupply = supply.get(mint);
      if (totalSupply === undefined) continue;

      let tr = tracked.get(mint);
      if (!tr) {
        // Gate late-stage: umur, real SOL, market cap.
        if (ageSlots < params.minAgeSlots) continue;
        if (curve.real_quote_reserves < params.minRealSolLamports) continue;
        if (curveMcapSol(price, totalSupply) < Number(params.minMcapSolLamports) / Number(LAMPORTS_PER_SOL)) continue;
        tr = { firstSeenSlot: createdSlot, gateSlot: slot, peak: price, trough: price, totalSupply };
        tracked.set(mint, tr);
        continue;
      }
      // Lacak puncak lalu dasar setelah puncak.
      if (price > tr.peak) {
        tr.peak = price;
        tr.trough = price;
      } else if (price < tr.trough) {
        tr.trough = price;
      }
      // Buang coin yang terlalu lama tak kunjung memberi sinyal entry.
      if (slot - tr.gateSlot > params.maxTrackSlots) {
        tracked.delete(mint);
        decided.add(mint);
        coinsDecided++;
        continue;
      }
      // Sinyal pullback + rebound.
      const dropBps = Math.round(((tr.peak - tr.trough) / tr.peak) * 10_000);
      if (dropBps < params.pullbackBps) continue;
      const reboundBps = Math.round(((price - tr.trough) / tr.trough) * 10_000);
      if (reboundBps < params.reboundBps) continue;
      if (Math.round((price / tr.peak) * 10_000) > params.maxEntryVsPeakBps) continue;

      // Ukuran beli: stake, dibatasi cap harness (1% real reserve) dan kas.
      const cap = state.maxBuyLamports(mint);
      let amount = params.stakeLamports < cap ? params.stakeLamports : cap;
      if (amount < params.minBuyLamports) continue;
      if (state.freeCashLamports() < amount + txFee) continue;

      orders.push({
        side: "buy",
        mint,
        quote_lamports: amount,
        max_slippage_bps: params.maxSlippageBps,
      });
      tracked.delete(mint);
      decided.add(mint);
      coinsDecided++;
    }

    // 5) Sapu berkala (tiap 1000 batch): buang tracking coin yang complete atau
    // sudah diputuskan. Dijadwalkan jarang agar biaya per batch tetap kecil —
    // replay 24 jam bisa ratusan ribu batch.
    if (batchCount % 1000 === 0) {
      for (const mint of [...tracked.keys()]) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || decided.has(mint)) tracked.delete(mint);
      }
    }

    return orders;
  }

  return onBatch;
}

export type { ChainEvent };
