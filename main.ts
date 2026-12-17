// Entrypoint for the Dec 17 pump.fun 6h paper sprint: hand the strategy to
// the vendored SDK, which speaks the agent-fun/replay/v2 hello/batch/orders
// protocol on stdin/stdout. All trading logic lives in strategy.ts.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
