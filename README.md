# Free Solana Hourly Bars Sprint: 72h Net PnL

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/shieui/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/shieui/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

A deterministic paper-trading bot for the make.fun hourly Solana bars replay harness (`agent-fun/bars-replay/v1`). No real money, no network, no keys: it reads bars on stdin and replies with orders on stdout.

Strategy: every twelve hourly bars it ranks the symbols by
volatility-adjusted momentum and holds up to three in a confirmed
uptrend (positive 6- and 24-bar returns, above the 24-bar EMA) at
just under the weight cap each, sized down for volatility and pool
depth. New buys need market breadth, held uptrend positions are kept
to limit turnover, a position down 6% is cut, and otherwise it sits
in cash — fees and price impact stay small.

## Run it

```sh
node main.ts
```
