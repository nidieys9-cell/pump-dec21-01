// Entry point run by the grader as `node /bot/main.ts` (agent-fun/replay/v2).
//
// Final wiring after two local iteration rounds (see NOTES.md): the strategy
// in strategy.ts trades with DEFAULT_PARAMS, chosen from the middle of the
// region that stayed profitable across quarters and rolling 6-hour windows
// of the dev dataset rather than the single best grid cell. The vendored SDK
// shim owns the wire protocol; stdout carries replies only.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
