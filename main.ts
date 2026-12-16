// Sixth Wind entrypoint: wire the strategy to the replay shim.
// The harness speaks agent-fun/replay/v2: a hello line, one batch per slot,
// and a done line at the end. runBot owns that wire; the strategy only
// decides orders per batch.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
