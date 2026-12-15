[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Hagai17/pumpfun-6h-dec15/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Hagai17/pumpfun-6h-dec15/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

# Graduation-Zone Pyramid

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper money, at most 5 open positions,
orders capped at 1% of a curve's real SOL reserve per reply, 2-slot latency,
and curve fees of about 1.25% per side. Ranked by net PnL on a forward
6-hour window; the guardrail is a round trip of at least 0.01 SOL on at
least 20 coins with maximum drawdown of at most 50%.

## What the dev data showed

On the kit's 24-hour dev window (1,222 coins, 126,801 trades), unconditional
forward returns after fees are negative almost everywhere: fresh launches
bleed, dips far below a coin's peak keep falling, and reserves above ~70 SOL
(near the ~85 SOL completion point) mean-revert hard. The one broad region
with positive expectancy was the graduation approach zone — real SOL reserve
roughly 52–66 while price is still near its peak and recent buying is broad.
A first version trading a wider 48–66 SOL zone with slow pyramiding lost
money in three of the four 6-hour quarters; narrowing to 52–66 and
pyramiding faster into strength was the revision that fixed it. Parameters
sit in the middle of the region that stayed positive in all four quarters,
not at its single best cell.

## Strategy

- **Main book**: buy only the graduation zone (real reserve 52–66 SOL, price
  within 20% of its observed peak, at least 40 slots old with 25+ trades,
  non-collapsing 75-slot net flow from at least 4 distinct buyers, 25-slot
  momentum between −15% and +35%). First tranche 0.5 SOL, pyramid adds of
  0.42 SOL at least 15 slots apart while price holds at or above the first
  entry, at most 1.7 SOL per coin and 4 main positions.
- **Exits**: whole position on +16% take-profit, −12% stop-loss, a 14%
  trailing stop once up 12%, real reserve collapsing below 36 SOL, strongly
  negative flow while underwater, or 450 slots held. Sells use wide slippage
  so exits are not refused; buys allow 5%.
- **Guardrail probes**: a 6-hour window may not offer 20 graduation-zone
  coins, so on a time pace (target reached by 75% of the window) the bot
  buys 0.012 SOL of a liquid coin (reserve 6–40 SOL) and sells as soon as
  the buy lands. Each probe costs roughly the round-trip fees on 0.012 SOL;
  one position slot is always reserved for a probe.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`); the whole
  strategy, a pure function of the batch stream (no clock, no randomness),
  so both graded executions agree byte for byte.
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied byte for byte.
