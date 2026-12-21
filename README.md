# Pump.fun 6H Paper Sprint bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/nidieys9-cell/pump-dec21-01/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/nidieys9-cell/pump-dec21-01/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for the
[make.fun Pump.fun 6H Paper Sprint (Dec 21)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
competition (`pumpfun-replay` / `pumpfun-forward-6h`, ranked by `net_pnl`).
Paper money only; no real funds are traded.

## Strategy

Local replay of the dev window showed mature-curve momentum and dip buying
both bleed after the 1.25%-per-side curve fees. The bot therefore trades
only strong launches, small and early:

- **Entry** (within 30 slots of creation): real SOL reserve at least 10 SOL,
  creator's own buys at least 2 SOL, at least 4 distinct non-creator buyers,
  sold SOL at most 10% of bought SOL, price up at most 50% from the first
  trade, creator has not sold. Buy about 0.12 SOL with a tight 35 bps
  slippage cap, so a buy that would fill after the price already jumped in
  the 2-slot latency is rejected for free instead of chasing.
- **Adds**: only into confirmed strength (price up at least 10% since the
  last buy, recent net flow positive), up to about 0.24 SOL per coin.
- **Exits**: +35% take-profit, -28% stop versus cost, a 14% trailing stop
  once up 18%, creator-sell exit, flow-fade exit, 500-slot maximum hold.
- **Guardrail pacing**: small probe round trips (about 0.0105 SOL) on
  quiet, liquid curves keep the run on pace for the at-least-20-coin
  round-trip guardrail in a 6-hour window.

The bot is a pure function of the batches it is fed: no clock, no
randomness, no network, no environment reads, so the two graded executions
produce identical action logs.

## Layout

- `main.ts` — entry point run by the grader as `node /bot/main.ts`.
- `strategy.ts` — the strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `tools/sim.ts`, `tools/sweep.ts` — offline replay simulator and parameter
  comparison runner used during development (never imported by the bot).
- `NOTES.md` — local iteration log with the comparison numbers.

## Local results (dev window, own simulator)

Full 24h dev window: net PnL +0.380 SOL, 94 fills, 47 round-trip coins,
max drawdown 0.8%. Per 6-hour quarter: +0.014 / +0.006 / +0.310 / +0.030
SOL with 23 round-trip coins each. Official `grade-local` (process driver)
on the same window: +0.391 SOL, guardrails met. See `NOTES.md` for the iteration
history and caveats; the dev window is one sample and the final window is
a different 6 hours.
