# Two Dollars, One Replay: Paper Bots, Thirty Minutes

[![Bounty](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Mitselwixel/two-dollars-one-replay/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Mitselwixel/two-dollars-one-replay/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

Paper trading bot untuk harness `pumpfun-replay/v2`: modal 10 SOL, replay 6 jam data
pump.fun. Hadiah bila net PnL > 0, minimal 20 coin @ minimal 0,01 SOL round trip,
max drawdown ≤ 50%, output deterministik byte-identik.

## Strategi

Konservatif, late-stage, stake kecil — dirancang setelah pelajaran entry pumpfun
sebelumnya (momentum murni rugi; terbaik sejauh ini late-stage stake kecil):

- **Late-stage ringan**: hanya coin berumur ≥ 600 slot (~4 menit) sejak CreateEvent,
  real SOL di kurva ≥ 1 SOL, market cap ≥ 28 SOL (mcap awal kurva ~28 SOL).
  Gate longgar dengan sengaja: jendela final 6 jam menuntut ≥ 20 coin; varian
  ketat hanya memberi 32 coin/24 jam di dev (~9 di final — gagal guardrail),
  varian ini 107 coin/24 jam (~27 di final).
- **Entry cepat setelah pullback kecil**: harga turun ≥ 1% dari puncak lokal —
  bukan breakout awal yang rawan rug, bukan menunggu pullback dalam yang jarang datang.
- **Stake kecil**: 0,05 SOL per coin (juga dibatasi cap harness 1% real reserve),
  maks 120 coin diputuskan, maks 5 posisi terbuka (caps.max_open_positions).
- **TP +10% / SL −6% / exit waktu maks 1800 slot (~12 menit)** per posisi.
  Sweep offline 12 varian: exit ketat kalah paling sedikit; TP lebar justru lebih rugi.
  Harga entry dari fill beli (latency 2 slot).
- Satu posisi per coin, tanpa averaging down.

## Cara kerja

Grader menjalankan `node /bot/main.ts`; bot bicara protokol `agent-fun/replay/v2`
lewat stdin/stdout melalui SDK shim `vendor/makefun-bot.ts` (salinan byte-identik
dari `sdk/ts/makefun-bot.ts` di kit). Tiap batch (satu slot) strategi memutuskan
order beli/jual; order terisi 2 slot kemudian (latency_slots). Tidak ada file
output — skor dihitung harness dari action log bot.

## File

- `main.ts` — entry point: `runBot({ onBatch })` dari strategi.
- `strategy.ts` — seleksi coin + sinyal entry/exit (pullback + rebound, filter late-stage, TP/SL/time-exit).
- `tools/sim.ts` — simulator replay offline (perkiraan; slippage + failed_tx diabaikan).
- `vendor/makefun-bot.ts` — SDK shim kit (byte-identik, di luar hitungan authorship).
- `BUILD_LOG` — log build + hasil kit check + grade-local.
- `.makefun/owner.json` — wallet pemilik entry.

## Cek lokal

```sh
# Simulator offline di dataset dev kit (cepat, perkiraan)
node tools/sim.ts --dataset <kit>/dataset

# Grader resmi di sandbox process (otoritatif untuk dev window)
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

## Bounty

- Bounty: [Two Dollars, One Replay: Paper Bots, Thirty Minutes](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
- Hadiah: $2, 1 tempat, gratis
- Tutup: 6 Des 2026 05:06 WIB
