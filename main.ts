// Entrypoint for the pump.fun 6h paper-trading replay.
//
// The vendored shim owns the wire protocol (hello, then one reply per batch
// of slot events, then done); this file only wires it to the strategy. The
// bot is deterministic: decisions depend solely on the replayed events, the
// account state the harness reports, and mint-string tie-breaks.

import { runBot } from './vendor/makefun-bot.ts';
import { MomentumBot } from './strategy.ts';

const bot = new MomentumBot();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
  onDone(state) {
    // stderr only: stdout is the order wire. A one-line cash summary makes
    // local replays easy to eyeball without touching the reply stream.
    console.error(`done: cash_lamports=${state.cash.toString()}`);
  },
});
