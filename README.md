# Pump.fun 6H Paper Trading Sprint — Selective Momentum Bot

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![make.fun rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/ciqqqs-stack/makefun-dec16-pump6h/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![make.fun reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/ciqqqs-stack/makefun-dec16-pump6h/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
template: 10 SOL of paper money, a 6-hour pump.fun bonding-curve
replay recorded after the entry deadline, ranked by net PnL after
fees, with a prize only for net PnL above 0 and guardrails of a
≥0.01 SOL round trip on at least 20 coins and ≤50% max drawdown.
Paper money only — no real funds are traded.

## Strategy

Selective momentum, tuned on the kit's published dev window cut into
overlapping 6-hour slices. A fresh bonding curve carries ~30 SOL of
virtual reserve, so a coin entered while its real reserve is still
small has a mechanical price floor near its launch price and a
multiple of upside if buyers keep arriving; entering after the reserve
has already run up flips that asymmetry. The bot therefore:

- **Enters only young coins with a dispersed crowd**: created within
  ~500 slots, real reserve 0.8–7 SOL, at least 9 distinct buyers and
  at least 4 separate buy prints in the last ~120 slots (so the crowd
  is present now, not just in the coin's history), no single buyer
  above 35% of buy volume, buy-dominated flow that is strengthening
  (short-window buy share ≥ long-window), at least 0.25 SOL of net
  inflow in the last ~120 slots, price lifted off launch but under
  2.1× it and still within 18% of its peak, and a creator who has not
  sold.
- **Sizes by quality, builds in few slices**: 0.18–0.48 SOL targets
  scaled by an entry-quality score (flow share and buyer breadth
  weighted most, then reserve depth, net-inflow strength, whale
  cleanliness and price extension) and shrunk as equity drawdown
  grows. Positions accumulate in at most 5 buys, each capped by the
  harness at 1% of real reserve, and only while price stays within
  +15% of the first fill. A mint is never re-entered once traded.
- **Lets winners run**: there is no partial take-profit. Exits are a
  creator-sell dump, a −35% hard stop, a flow-reversal exit (only
  while barely ahead and only once the recent window has traded at
  least 0.12 SOL, so dust prints cannot trigger it), slow
  stagnation/dead-coin exits, and a trailing exit that arms only once
  a position has doubled and then tolerates a 35–45% give-back from
  the peak. On the dev slices, banking half near +90% and trailing
  tightly reliably amputated the one runner that pays for the many
  small losses, so this revision deliberately does neither.
- **Portfolio guardrails**: at most 5 concurrent positions, entries
  halt 8% under starting capital, the last 0.5 SOL is never spent, no
  fresh risk in the final half hour, and the bot flattens itself
  before the window ends. A pacing sleeve loosens filters and adds
  small fast round trips late only if the 20-coin minimum is at risk
  (it aims for 24 to keep a buffer).

On the kit's dev window (24 h of sampled pump.fun events cut into
seven overlapping 6-hour slices, local port of the harness engine),
this configuration finished positive on 2 of 7 slices — the two with
a genuine runner, at roughly +1.9 and +2.3 SOL — and lost between
about 0.1 and 0.5 SOL on the rest, with 24–34 distinct coins and max
drawdown under 8% on every slice. That is the honest shape of the
bet: most windows bleed a little, and the result depends on catching
and holding a runner. Past dev-window behaviour does not guarantee
anything on the unseen final window.

The bot is fully deterministic — no clock, no environment, no
randomness; elapsed time comes from replay timestamps and all
ordering has a mint-string tie-break — so its two grading executions
produce identical action logs.

## Layout

- `main.ts` — entry point the grader runs (`node main.ts`, Node 22
  type-stripping, no build step, no external dependencies).
- `strategy.ts` — all trading logic.
- `vendor/makefun-bot.ts` — the kit's vendored protocol shim for
  `agent-fun/replay/v2`, copied byte for byte from the kit SDK.
- `.makefun/owner.json` — payout wallet declaration.

## License

MIT — see [LICENSE](LICENSE).
