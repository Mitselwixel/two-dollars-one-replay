# BUILD_LOG — two-dollars-one-replay

Bounty: `u-quick-wren-74-4139-two-dollars-one-replay-4c63010b` — "Two Dollars,
One Replay: Paper Bots, Thirty Minutes" ($2, 1 place, free, pumpfun-replay/v2).
Entries close 2026-12-05T22:06:00Z (05:06 WIB 6 Dec 2026); final window is 6h
of pump.fun data recorded after close. Built 5 Dec 2026, ~22:36–23:30 WIB.

## What the dev data showed (kit's 24h window, 1,222 universe coins)

- 35 coins complete (2.9%). 28 complete in 0–1 slots of creation: a bundled
  pump from 0 to 85 SOL of real reserves inside a single slot. A reactive bot
  cannot buy those — by the time it sees the CreateEvent the curve is already
  complete and a buy decided on that batch fills after completion (rejected).
- Only 7 completers take >=3 slots (345–2,205 slots). The edge is a lottery.
- The 2-slot fill latency kills pump-chasing: an rq-crossing entry with a 10%
  stop measures +0.23 SOL/trade at zero latency and −0.12 at 2 slots (the
  entry buys the pump top, the stop sells the dump bottom).
- What survives latency is slowness: 75 coins rise from rq 5 to rq 20 over
  >=20 slots, median peak 4.1x create. On a gradual coin a TP/SL decided now
  fills at nearly the decision price.
- Buying at rq >= 5 (price ~1.36x) is bad: median price 2,000 slots later is
  0.64–0.76x the fill price. Buying at rq >= 0.5 (price ~1.03x) is far better:
  median 0.93–0.96x after 2,000 slots, 15% reach +50%, 7% reach +100%.

## Design iterations (all measured with tools/sim.ts, my own re-implementation
## of the documented market model; grade-local is the ground truth)

1. Completion-ride (buy at first rq crossing 10/20/30 SOL, hold to completion,
   SL 10%): −9.9 SOL, DD 99%. Entries buy vertical pump tops; the stop cannot
   save a position that gaps −80% in 2 slots.
2. Wide SL (30–90%) on the same entries: −1.6 to −9.9 SOL. Positions live for
   hours, block all 5 slots, and still gap through. Slot starvation is as
   costly as the losses.
3. Early lottery (buy 0.05 SOL as soon as the 1% cap allows, no adds):
   −2.72 SOL over 459 coins. Better, but adds (pyramiding into rises) were
   still diluting the winners: with adds to 0.20 SOL the same setup is −8.54.
4. Quiet-launch filter (skip a coin whose price already ran >7% over create
   when its reserve first reaches 0.5 SOL): −0.22 SOL over 157 coins, DD 3.4%.
   The filter selects gradual arrivals over one-trade pumps.
5. Fixed a real bug found by unit test: take-profit branches compared
   `part < pos.token_amount`, but PositionInfo has no `token_amount` field
   (it is `pos.tokens`), so TPs never fired in any run before this fix.
6. With working TPs, swept TP levels/fractions, stale windows, SL, adds:
   TP +10% (sell 2/3) / +50% (sell 1/2 of rest), stale 100 slots, SL −25%,
   runup filter 7% is the best: −0.057 SOL over 123 coins, DD 1.0%.

## Final parameters (strategy.ts DEFAULT_PARAMS)

- early stake 0.05 SOL/coin, max stake 0.05 SOL (adds only top the position up
  to the cap-limited target in pieces), min buy 0.005 SOL
- entry: reserve first reaches 0.5 SOL and price within +7% of create;
  skip if the creator already sold; exit if the creator sells while held
- TP1 +10% sells 2/3, TP2 +50% sells 1/2 of the rest; after TP1 the rest
  stops out at cost; SL −25%; stale exit (underwater + no trade for 100 slots)
- re-entry after a stop-out only at rq >= 30 SOL
- trailing stop effectively off (arm +10000%)

## Local results (tools/sim.ts on the kit dev window)

- net −0.057 SOL, halves −0.064 / +0.007, 602 fills, 123 mints, 123 trips,
  15 failed tx, max drawdown 0.99%, no rejections.
- Guardrails: 123 distinct coins with >=0.01 SOL round trips (needs >=20),
  DD 1% (limit 50%). In a 6h final window ~31 coins are expected to pass the
  filter, above the 20-coin bar.
- Best single coin +0.121 SOL; worst −0.013 SOL. The result is a small loss
  on dev; no variant ever turned positive on dev. The final window is a fresh
  6h sample: the value of this entry is its upside tail (slow completers pay
  ~10x a 0.05 stake, runners pay 3–7x) at a capped downside.

## Files

- `main.ts` — entrypoint; my own NDJSON client for agent-fun/replay/v2.
- `strategy.ts` — all trading decisions (parameterized, deterministic).
- `tools/sim.ts` — local research simulator (market model per the kit docs);
  `tools/sweep*.sh` — parameter sweeps (results in /tmp, not shipped).
- `README.md`, `BUILD_LOG.md` (this file), `LICENSE` (MIT).

## Verification (grade-local, process driver, worktree @b7d30a3c93aa)

Run twice, 5 Dec 2026 ~23:20 WIB; both runs identical:

- net PnL **−0.066632 SOL** (return −0.67%, 90% interval −0.173 .. +0.055)
- 596 fills over 123 coins, 123 round trips, win rate 10.6%, max drawdown 0.996%
- fees 0.101 SOL curve + 0.064 SOL tx (at 2x fees: −0.110 SOL)
- top coins: 3 coins made 64% of the gains; without them net PnL is −0.16 SOL
- guardrails MET: 106 coins hold a round trip >= 0.01 SOL (needs >=20),
  drawdown ok; 0 rejected orders, 16 failed tx
- determinism: **action_log_sha256 84607f351755f767a5317cb63d3061e29a87610ca95ebc3068f1acccd23bb4f8
  identical in both runs**; L1 regrade reproduced byte for byte
- result_sha256 db54a23e28a5780d48f9933617ff6d631ac4468c12a2b869d0fdf7f2a84493ec
  (differs from the server's by construction: local node v24 vs the server
  grader's v26; the entry itself runs in the pinned node22 image)

Stress test (--stress 20, block surrogates of the dev window): median −0.13,
p10 −0.21, p90 −0.11 SOL; 20 of 20 copies lost money; the dev score is above
19 of 20 copies. Honest read: the dev window was a slightly lucky draw; the
typical final-window outcome is a small loss (~−0.13 SOL), and a positive
result needs a slow completer or a 3–7x runner in the 6h window. The entry
is still worth submitting: downside is capped, the guardrails are met with a
wide margin, and the tail is the only way anyone wins this bounty.
