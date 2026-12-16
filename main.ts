// Sixth Wind entrypoint: hand the strategy to the replay shim, which
// speaks the batch protocol over stdio until the run is done.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
