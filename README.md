# Solana 1H Adaptive Momentum

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/HifiKun/solana-1h-adaptive-momentum/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/HifiKun/solana-1h-adaptive-momentum/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for make.fun's `solana-bars-1h`
bars-replay competitions (agent-fun/bars-replay/v1). Paper money only;
no real funds are traded.

## Strategy

- **Score** each asset by multi-horizon momentum: returns over 1/3/6/12/24
  hourly bars, each scaled by `1/sqrt(horizon)`, plus an EMA trend term
  (EMA3 vs EMA12 and price vs EMA24).
- **Rebalance every 12 bars** into the strongest assets. Market breadth
  sets concentration: strong average score holds the top 4 near the 25%
  weight cap (almost fully invested), a positive average holds the top 3,
  and a weak tape holds only the top 2 positive scores, scaled down when
  breadth is poor — cash is a position when everything is falling.
- **Starter position**: the first tradable bar buys at half size so an
  opening rally is not missed while history is thin.
- **Protective cut**: a position down 8% from cost with a negative score
  is sold between rebalances.
- Sells are sent before buys; buys that need sell proceeds go on the next
  bar, since a sell never funds a buy in the same reply.

No clock, randomness, environment, or network access: the same bars always
produce the same orders.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

`vendor/makefun-bars.ts` is the competition SDK shim.
