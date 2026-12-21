# Iteration log

Competition: `u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a`
(pumpfun-replay / pumpfun-forward-6h, ranked by net_pnl, free entry,
top 10 beating hold-cash share $2, deadline 2026-12-21T16:15:00Z).

Key kit rules used: 10 SOL paper capital, at most 5 open positions, buys in
one reply capped at 1% of the curve's real SOL reserve, 16 orders per
batch, 2-slot fill latency, 95+30 bps curve fees, 0.000105 SOL tx fee per
order, 2% failed transactions, guardrail of a round trip of at least
0.01 SOL on at least 20 coins with max drawdown at most 50%, prize only
for net PnL above 0. The dev dataset is a frozen 24h window (128,058
events, 1,222 creates, 35 completes); the final is a future 6h window, so
parameters were compared per 6-hour quarter and on rolling 6-hour windows,
not only on the full dev window. `tools/sim.ts` is an own re-implementation
of the documented market model for fast sweeps; it was validated against
the official grader (kit pilot sniper: sim -0.493 SOL vs grade-local
-0.497 SOL; this bot at 0.10 SOL initial size: sim +0.313 vs grade-local +0.323 SOL).

## Round 1: mature momentum (rejected)

First version bought mature, liquid curves (age >= 400 slots, real reserve
>= 4 SOL) showing accelerating net buying near the window high, pyramided
to 0.9 SOL, trailing/stop exits. Local sim, per 6h quarter:
-1.73 / -1.40 / -1.65 / -1.01 SOL (full window -5.82 SOL). Bucket analysis
of forward returns explained why: for mature curves every feature bucket
(rise, net flow, buyers, drawdown) had negative mean forward returns; the
recorded flow already contains faster bots, and 1.25%-per-side fees do the
rest. The kit's pilot baselines also lose on this window in the same sim
(momentum -9.99, reversion -4.00, sniper -0.49 SOL over 24h), and
equal-weight buy-and-hold grades at -0.019 SOL with guardrails unmet.

## Round 2: launch sniper, broad (rejected as too broad)

Rewrote as a launch sniper: buy within 12 slots of creation when the
reserve reached 1 SOL, size 0.05 SOL, pyramid to 0.45 SOL, TP +60% /
SL -25% / trail exits. Per 6h quarter: -0.73 / -0.77 / -1.09 / -0.83 SOL.
Coordinate sweeps showed consistent directions: smaller size, no or rare
adds, higher minimum reserve, more distinct buyers, a real creator buy,
limited rise since the first trade, tight buy slippage (rejection is a
free option against chasing a jump during the 2-slot latency), faster
take-profit, shorter holds.

## Round 3: selective strong launches + guardrail probes (shipped)

Random search over the promising region (220 configurations, scored on
the four 6h quarters with a penalty for round-trip coins below 22), then
chose central parameters rather than the single best cell, and checked
neighbouring values and rolling 6h windows (9 windows, 2h step):

- Shipped parameters: mean +0.101 SOL per rolling 6h window, sd 0.128,
  worst -0.056, positive in 7/9 windows, at least 22 round-trip coins in
  every window. Probe-only reference (no launch trades): mean -0.013 SOL,
  positive in 0/9 — that is the guardrail probe cost the launch sleeve has
  to beat.
- Neighbours: initial size 0.05 -> mean +0.046 (6/9 positive);
  0.15 -> +0.134 (8/9) but worst -0.062; min reserve 8 -> +0.052 (5/9);
  12 -> +0.101 (6/9); min buyers 6 -> +0.081 (8/9, sd 0.062);
  take-profit 0.20 -> +0.099 (7/9); 0.70 -> +0.082 (8/9). Adds never
  triggered on the dev window; they are kept small and confirmation-gated
  for a final-window runner. Retrying slippage-rejected buys was tried and
  rejected (rolling mean +0.101 -> +0.057): the rejection filter is doing
  real work.
- Launch sleeve alone (probes off), full 24h: +0.324 SOL over 26 coins,
  11 winners, best coin +0.171 SOL; first half +0.027 (9 coins), second
  half +0.298 (17 coins). Concentration is real: the official grade-local
  run reports the top 3 coins made 57% of the gains.

## Official local grade

`grade-local --driver process --worktree` on the dev kit at the shipped
0.12 SOL initial size: net PnL +0.391 SOL, 90 fills over 45 coins, 45
round trips, max drawdown 0.72%, 28 rejected, 2 failed, guardrails met,
two executions reproduced byte for byte. Own sim at the same size: full
window +0.380 SOL; quarters +0.014 / +0.006 / +0.310 / +0.030 SOL.
(Docker is unavailable on this machine, so the process driver was used;
the score itself is the server's model, only result_sha256 differs by
node version.)

`grade-local --stress 10` (run at 0.10 SOL initial size): rebuilt copies
of the dev window gave median -0.09 SOL, p10 -0.21, p90 +0.02, with 7 of
10 copies losing money and the dev score above all 10. The surrogates
resample blocks of trades, which scrambles launch sequences the signal
reads, but the warning stands: the dev score leans on this window's
particular coins. Size was kept at 0.12 SOL anyway because the prize
needs a positive tail (top 10 and above hold-cash), the downside at this
size is bounded by small stakes, and halving size roughly halves both
the rolling-window mean and its spread.

## Caveats

The dev window is one 24h sample from a different day; the final 6h can
be a different regime (launch counts per hour varied 26-85 in dev). The
strategy trades only about 6-7 launch coins per 6h at about 0.12 SOL each,
so the result is high-variance by design: expected loss is bounded by
small stakes and probe cost (~0.013 SOL per 6h), while a single runner
can put the run above hold-cash. Nothing here guarantees a positive
final PnL.
