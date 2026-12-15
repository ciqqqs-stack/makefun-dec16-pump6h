// Entry point for the pump.fun 6-hour paper sprint bot.
//
// The grader executes `node main.ts` directly (Node 22 strips the
// types, there is no build step). Wire protocol -- hello, batches,
// order replies, slot timing -- belongs to the vendored shim under
// vendor/; every trading decision belongs to strategy.ts, which the
// README explains in plain language.

import { createStrategy } from './strategy.ts';
import { runBot } from './vendor/makefun-bot.ts';

// One strategy object for the entire replay. It accumulates per-coin
// flow history, peak prices and holding notes between batches, so
// rebuilding it per batch would throw away exactly the signal the
// entries and exits are based on.
const bot = createStrategy();

await runBot({
  onBatch: (state, batch) => bot.onBatch(state, batch),
  onDone(state, done) {
    // Diagnostics go to stderr only: stdout is the protocol channel.
    // Cash is shown in SOL alongside lamports so a local grading run
    // can be eyeballed without doing arithmetic.
    const sol = (Number(state.cash) / 1_000_000_000).toFixed(4);
    console.error(
      `done (${done.reason}) after ${state.seq} batches: ` +
        `${sol} SOL cash (${state.cash} lamports), ` +
        `${state.positions.size} position(s) left open`,
    );
  },
});
