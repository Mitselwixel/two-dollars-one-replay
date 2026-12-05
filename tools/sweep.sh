#!/bin/bash
# Sweep strategy params through tools/sim.ts and print a one-line summary each.
cd ~/workspace/make-fun/entries/two-dollars-one-replay
run() {
  local label="$1"; shift
  local out
  out=$(node tools/sim.ts --params "$1" 2>&1 | tail -1)
  printf '%-42s %s\n' "$label" "$out"
}
run "baseline" '{}'
run "confirm10" '{"confirmSlots":10}'
run "confirm30" '{"confirmSlots":30}'
run "confirm100" '{"confirmSlots":100}'
run "runup20" '{"maxRunupBps":2000}'
run "runup50" '{"maxRunupBps":5000}'
run "runup100" '{"maxRunupBps":10000}'
run "confirm10+runup50" '{"confirmSlots":10,"maxRunupBps":5000}'
run "confirm30+runup50" '{"confirmSlots":30,"maxRunupBps":5000}'
run "confirm10+runup20" '{"confirmSlots":10,"maxRunupBps":2000}'
run "stake0.5+confirm10" '{"stakeLamports":500000000,"confirmSlots":10}'
run "stake0.3+confirm10+runup50" '{"stakeLamports":300000000,"confirmSlots":10,"maxRunupBps":5000}'
run "entry20+confirm10" '{"entryRqLamports":20000000000,"confirmSlots":10}'
run "entry30+confirm10" '{"entryRqLamports":30000000000,"confirmSlots":10}'
run "addDelay10+confirm10" '{"addDelay":10,"confirmSlots":10}'
run "sl15+confirm10" '{"slBps":1500,"confirmSlots":10}'
run "sl5+confirm10" '{"slBps":500,"confirmSlots":10}'
run "sl20+confirm10+runup50" '{"slBps":2000,"confirmSlots":10,"maxRunupBps":5000}'
