# Pump.fun 6h Paper Sprint — whale-first-move + stop-when-ahead bot

![competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/keyi898/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/keyi898/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)

Entry for the [make.fun competition](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
"Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins" (`agent-fun/replay/v2`,
10 SOL paper portfolio, 2-slot latency, max 5 positions, orders capped at
1% of a curve's real SOL reserve per batch).

## What the data said

A chain-ordered event study on the dev window (entries priced 2 slots after
the signal, exits 2 slots after the decision, ~2.5% round-trip curve fees
deducted) found every obvious signal family negative-expectancy: generic
momentum, early sniping, graduation chasing and contrarian big-sell entries
all lose, because bonding curves dump within minutes and a latency-bound
bot buys after the pump. The least-bad entries were:

- **Whale-first-move** — a fresh ≥1.5 SOL buy while the coin has not yet
  pumped hard (rise over the trailing 375 slots < 40%), with buy dominance.
- **Dip-whale** — a fresh ≥1 SOL buy while price sits 30–65% below its
  1500-slot peak (capitulation bounce).

## Strategy

Variance management rather than edge harvesting:

- Trade only the two signals above; tight 100 bps buy slippage so the bot
  refuses to chase a coin that pumped during the latency window.
- Fast exits: −4% stop-loss, trailing stop (arms at +5%, 2% giveback),
  600-slot hard time stop, +60% take-profit.
- At most 3 concurrent positions; order size ≤0.45 SOL and under the
  per-batch reserve cap.
- **Stop-when-ahead**: once 22+ distinct-coin round trips are complete and
  equity is above the 10 SOL start, flatten everything and stop trading,
  locking a positive finish. While behind, keep trading — stopping would
  guarantee a non-positive PnL, and prizes require PnL > 0.
- Guardrail insurance: if the distinct-round-trip pace falls behind what
  the 20-coin minimum needs, entries relax in stages (medium whale signal,
  then plain liquid coins late in the window).

Fully deterministic: decisions depend only on `hello`/`batch` contents and
slot numbers — no clock, no randomness, no network — so the two grading
executions produce byte-identical action logs.

## Layout

- `main.ts` — the bot (Node 22, zero dependencies)
- `vendor/makefun-bot.ts` — the sanctioned `agent-fun/replay/v2` SDK shim
  from the competition kit, copied verbatim
- `LICENSE` — MIT
