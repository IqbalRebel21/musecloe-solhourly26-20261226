# Selective-Fill Hybrid Core-Momentum (Dec 26 Hourly)

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/IqbalRebel21/musecloe-solhourly26-20261226/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/IqbalRebel21/musecloe-solhourly26-20261226/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript trading bot for the hourly Solana bars-replay
bounty (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), built causal and
anti-overfit: no fitted schedule, no lookahead, no clock, random or network.

## Strategy

- **Hybrid target.** Half the exposure budget sits in a low-volatility core
  trio (WETH/SOL/JITOSOL); half rotates into the top-3 momentum assets
  (6h/12h/24h trailing-return blend minus a volatility penalty, positive
  score only). Every position stays below the 25% weight cap.
- **Regime exposure.** Total target exposure is 70% normally and cut to 30%
  when the median 12h return across the universe is below -1%: cash is a
  position, and the prize bar is beating buy-and-hold.
- **Selective fills.** Ordinary rebalance orders are offered every 6 bars at
  `max_slippage_bps = 0`, so buys only fill at/below the deciding close and
  sells only at/above it (after modelled slippage and pool impact) — a free
  limit-style option that refuses to chase gaps and keeps fee churn low.
- **Risk exits.** Stop-loss (-3.5% from cost) is offered wide so a real exit
  fills in a crash; take-profit trims (+5%, half the position) are offered
  tight so they only fill into strength.
- **Dip rider.** An asset down 2.5% over 3h but not in 12h freefall gets a
  small extra buy at `max_slippage_bps = 0`, filling only on a still-cheap
  next open.
- **Guardrail keeper.** If selective fills leave fewer than 14 fills by
  bar 54, tiny wide-slippage SOL round-trips keep the 8-trade minimum safe.
- Orders are sequenced sells-first, aggregate buys never exceed cash on
  hand, and every buy respects the weight-cap room against current equity.

## Local verification

Graded with the competition kit (`grade-local`, process driver, two
executions, byte-identical action log) on the dev window:

- Net PnL **-572.12 USDC** (return -5.72%) vs buy-and-hold about -869 USDC
  on the same window — the dev window falls 3-14% across all seven assets.
- 29 trades over 7 symbols, max drawdown 5.96%, guardrails met.
- An independent local simulator reproduced the grade (-572) and was used
  with bootstrap 72-hour paths (resampled hourly cross-sections at
  -0.1%/0/+0.1% hourly drift) to choose the few round parameters above:
  median margin over buy-and-hold about +220 USDC, beating it in about
  two-thirds of paths, with the known weakness of lagging in a strong rally.

## Run

The grader runs `node main.ts` and speaks `agent-fun/bars-replay/v1` over
stdin/stdout (one JSON line in, one reply line out). Node 22.18+ runs the
TypeScript as-is; there are no dependencies.

## License

MIT — see [LICENSE](LICENSE).
