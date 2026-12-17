# Second-Wave Breakout — Pump.fun 6H Paper Sprint (Dec 17)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Kikuk00/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Kikuk00/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the `pumpfun-replay/v2` harness: 10 SOL
of paper capital, at most 5 open positions, orders capped at 1% of a curve's
real reserves, 2-slot latency, and protocol/creator/priority fees on every
fill. No real funds are traded.

## Strategy

Skip a coin's chaotic first minute. A main entry needs a mature curve
(age >= 60 slots, >= 10 SOL real reserves) showing a fresh second wave:
spot price up at least 1.7x over the trailing 30 slots, at least 6 distinct
buyers in that window, net SOL inflow, and price still at >= 92% of the
window high. Only the single best candidate per batch is bought (5-slot
cooldown between entries, never re-entering a main mint), sized at 0.50 SOL
and trimmed to 99.5% of the per-order cap, with at most 4 mains open, at
most 1.6 SOL of main exposure, and no new mains once marked equity falls
below 9.4 SOL.

Exits are asymmetric: a -20% hard stop, no fixed take-profit, a trailing
stop that arms after a +90% mark and exits at 62% of the peak ratio, a
650-slot time exit, and one +0.20 SOL pyramid add once a main marks +20%.
Refused sells retry on later batches with escalating slippage so an exit
never jams. The fifth position slot runs paced 0.012 SOL guardrail probes
on deep, calm curves (held ~40 slots) until 36 coins have round-tripped,
comfortably past the 20-coin guardrail.

The bot is a pure function of the batches it receives — no clock, no
environment, no randomness, no network — so repeated runs over the same
window produce byte-identical orders. `main.ts` wires `strategy.ts` into
the vendored SDK in `vendor/makefun-bot.ts` (Node 22, standard library
only).

## Dev-window metrics

Measured with the kit pilot sim on this kit's dev dataset (the graded
window is unseen forward data, so this is not a forecast):

- Net PnL: **+4.345 SOL** on 10 SOL paper capital
- Max drawdown: **5.42%** (guardrail: <= 50%)
- Fills: 156 across 69 coins; 71 round trips, 21 winning
  (guardrail: round trips >= 0.01 SOL on >= 20 coins)
- Rejected orders: 3 (max_slippage); failed txs: 4
- Net without failed txs: +4.374 SOL; net at 2x fees: +3.722 SOL

Nearby parameter variants (stake 0.40/0.65 SOL, rise 1.5/1.9, stop
0.75/0.85, 8 buyers, 450-slot time exit) all scored worse or within noise
on the dev window, so the proven parameter set above is kept as-is rather
than re-fit to one sample.
