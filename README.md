# Young-Coin Momentum, With a Leash

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![make.fun rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/ciqqqs-stack/makefun-dec16-pump6h/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![make.fun reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/ciqqqs-stack/makefun-dec16-pump6h/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic bot for the 6-hour pump.fun bonding-curve paper replay:
10 SOL of paper capital, at most five positions at once, ranked by net PnL,
with a guardrail of a 0.01 SOL round trip on at least 20 distinct coins and
maximum drawdown held to 50%.

## The idea

Most newborn pump.fun coins die within minutes. The ones worth touching show
a specific fingerprint early: a broad crowd (not one whale) pushing real SOL
in, buy flow that is still accelerating, and a price that has lifted off the
launch level without already going vertical. This bot waits for that
fingerprint instead of sniping launches blind.

## Entries

A coin qualifies only while it is young (created within roughly 500 slots),
its real reserve sits between 0.8 and 7 SOL, at least nine distinct buyers
have shown up, at least four separate buy prints landed in the last ~120
slots, no single buyer accounts for more than 35% of buy volume, the recent
window is buy-dominated and at least as buy-heavy as the longer window, net
inflow over the recent window is at least 0.25 SOL, price is above launch but
under 2.1x launch and within 18% of its peak, and the creator has not sold.

## Sizing

Each qualifying coin gets a target of 0.18–0.48 SOL, scaled by an entry
quality score (flow share, buyer breadth, reserve depth, inflow strength,
whale cleanliness, and how extended the price already is) and shrunk as
equity slips below the starting stake. Because the harness caps one batch's
buys at 1% of a coin's real reserve, the target is accumulated in at most
five clips, and only while price stays within +15% of the first fill.

## Exits

- Creator sells: out immediately.
- Down 35% from cost: hard stop.
- Flow reverses on real volume while the position is under 1.05x: out.
- No progress after ~3000 slots, or a dead coin after ~3600: out.
- Runners are not trimmed on the way up. Once a position's peak reaches 2x,
  a trailing exit arms and tolerates a 45% give-back, tightening to 35% as
  the peak grows toward 6x.

## Portfolio and pacing

At most five concurrent positions; new entries halt when equity is 8% under
starting capital; the last 0.5 SOL is never spent; no fresh risk in the
final 30 minutes; everything is flattened before the window ends. The bot
aims for 24 round-tripped coins so the 20-coin guardrail has margin: if the
pace falls behind after the first 1.5 hours the entry filters loosen in
steps, and a smaller-sized quota sleeve runs between 3.0h and 5.45h to
finish the coin count when needed.

## Determinism

Elapsed time comes from replay event timestamps (slot spacing as a
fallback), candidate ties break on the mint string, and nothing reads the
clock, the environment, or a random source — both verification runs produce
identical orders.

## Running it

The grader runs `node main.ts` (Node 22.18+ strips the types; no build, no
install, no network). The bot speaks the replay protocol on stdin/stdout and
writes nothing to stdout except order replies.

## Layout

- `main.ts` — entrypoint; wires the vendored protocol shim to the strategy.
- `strategy.ts` — the strategy itself.
- `vendor/makefun-bot.ts` — the kit's protocol shim, unmodified.
