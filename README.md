# Pump.fun Paper Sprint: dip-and-bounce scalper

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/akbarrrputraa/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/akbarrrputraa/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the [make.fun bounty](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
"Pump.fun Paper Sprint: Sharpest 6h Trader Wins" (pumpfun-replay/v2 harness, 10 SOL paper
capital, no real money anywhere).

Local grading showed chasing momentum buys the top and curve fees eat the move, so this bot
does the opposite: it buys bonding-curve coins that dipped over the last ~120 slots and are
bouncing over the last ~40, with real SOL liquidity and broad buy pressure (several distinct
buyers, buy volume dominating sell volume, no single whale as the whole bid). Positions are
scalped with a +25% take-profit, a trailing stop, a -10% stop-loss and a time exit.

Guardrail-aware: stakes start near the 0.02 SOL minimum on fresh coins until 22 distinct
coins have round-tripped (the guardrail asks 20 coins at 0.01 SOL or more), then only
exceptional setups are taken, larger. An equity-peak tracker shrinks stakes as drawdown
grows, far ahead of the 50% max-drawdown guardrail. Fully deterministic: no clock, no
randomness, no network calls.

## Run

```sh
node main.ts
```

It speaks the replay protocol on stdin/stdout (hello / batch / orders per slot) via the
vendored SDK shim in `vendor/makefun-bot.ts`. Node 22.18 or later, zero dependencies.
