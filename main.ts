// Two Dollars, One Replay — Paper Bots, Thirty Minutes
// pumpfun-replay/v2 — paper trading bot, modal 10 SOL, replay 6 jam data pump.fun.
//
// Dijalankan grader sebagai `node /bot/main.ts`; bot bicara protokol
// agent-fun/replay/v2 lewat stdin/stdout melalui SDK shim vendor/makefun-bot.ts
// (salinan byte-identik dari sdk/ts/makefun-bot.ts di kit). Strategi di strategy.ts;
// simulator replay offline di tools/sim.ts.
//
// Deterministik: tidak ada Date.now()/Math.random()/pembacaan env yang mempengaruhi
// output; satu-satunya sumber acak yang diizinkan adalah state.hello.seed (tidak
// dipakai strategi ini — semua keputusan murni fungsi dari batch yang masuk).

import { runBot } from "./vendor/makefun-bot.ts";
import { createStrategy, DEFAULT_PARAMS } from "./strategy.ts";

const onBatch = createStrategy(DEFAULT_PARAMS);

await runBot({ onBatch });
