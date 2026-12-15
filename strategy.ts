// Selective momentum for the pump.fun 6-hour paper sprint.
//
// The contest pays only when the final net PnL clears zero, and ranks by
// that same number on a window nobody has seen. So this bot is built
// backwards from the qualifying bar: lose slowly and rarely, let the odd
// runner run, and never let one coin or one bad hour decide the result.
//
// Where the edge is supposed to come from
// ---------------------------------------
// A newborn bonding curve sits on roughly 30 SOL of *virtual* reserve.
// While the *real* reserve is still small (we insist on 0.8-7 SOL), the
// curve price cannot fall far below its launch level -- the virtual
// reserve is a mechanical floor -- yet it can still multiply if buyers
// keep arriving. Buy late, once real money has already piled in, and
// that asymmetry inverts: plenty of room to fall, little left to gain.
// Hence the hard refusal to chase, however exciting the tape looks.
//
// Demand has to be demonstrated, not hoped for. A candidate must be
// young, bought by a crowd rather than a whale, with buy flow that is
// strengthening rather than fading, real net SOL arriving right now,
// a price that has lifted off launch without going vertical, and a
// creator who still holds. Most launches die; the filter's job is to
// make the bot sit through most of them.
//
// Fees (~125 bps a side plus a fixed charge per order) punish churn,
// so positions are assembled in at most five slices, winners are not
// scalped, and a mint is never re-entered once traded.
//
// This revision was tuned on the kit's published dev window, cut into
// overlapping 6-hour slices. The changes that held up across slices
// (rather than on any single one) were: require a more dispersed crowd
// (9+ distinct buyers, no buyer above 35% of buy volume), size up
// (0.18-0.48 SOL targets -- the prize needs PnL above zero and ranks by
// it, so bounded extra downside buys real upside), and above all let
// winners run: no partial bank, a trailing exit that arms only at 2x
// and tolerates a 35-45% give-back, and slow stagnation/dead exits.
// Earlier revisions banked half near +90% and trailed tightly; on the
// dev slices that reliably amputated the one runner that pays for the
// many small losses.
//
// Determinism is a grading requirement: nothing here reads a clock, an
// environment variable or a random source. Elapsed time is inferred
// from replay timestamps (slot count as fallback) and every ordering
// decision ends in a mint-string tie-break.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;

// Every tunable in one place, grouped by the question it answers.
const CFG = {
  // -- who may be bought -------------------------------------------------
  maxAgeSlots: 500, // a few minutes old at most
  reserveBandSol: [0.8, 7] as const, // real reserve: floor near, cap not dust
  minDistinctBuyers: 9,
  // Improvement over the previous revision: lifetime buyer count can be
  // stale -- a coin that was popular 400 slots ago and then got one big
  // late buy passes the old checks on history alone. Requiring several
  // separate buy prints inside the short window proves the crowd is
  // present *now*, which is the only crowd that can lift our exit.
  minRecentBuyPrints: 4,
  shortWindowSlots: 120,
  longWindowSlots: 600,
  minShortBuyShare: 0.72,
  minLongBuyShare: 0.6,
  minNetInflowSol: 0.25, // net buy SOL inside the short window
  maxWhaleShare: 0.35, // biggest buyer / all buy volume: dispersed crowd only
  priceMultBand: [1.03, 2.1] as const, // vs launch: lifted, not vertical
  minPeakKeep: 0.82, // still near the peak, not already dumping

  // -- how much -----------------------------------------------------------
  stakeBandSol: [0.18, 0.48] as const, // target, scaled by quality below
  firstSliceShare: 0.55, // of target, subject to the harness size cap
  minOrderSol: 0.012, // keeps every round trip above the 0.01 SOL bar
  maxSlicesPerMint: 5,
  addGapSlots: 6,
  addMaxReserveSol: 9,
  addMinShortBuyShare: 0.58,
  addMaxPriceVsFirstFill: 1.15, // never average up far
  addMaxAgeSlots: 750,

  // -- when to leave --------------------------------------------------------
  stopMult: 0.65, // -35% of cost, no debate
  bankAtMult: 99, // no partial bank: backtests showed scalping winners cost more than it saved
  bankShare: 0.5, // unused while bankAtMult is unreachable
  trailArmMult: 2.0, // trail only once a position has doubled
  reversalSellShare: 0.65,
  reversalOnlyBelowMult: 1.05,
  // Improvement: a sell share computed from two tiny prints is noise,
  // and exiting a healthy position on noise pays two lots of fees for
  // nothing. The reversal exit now needs a minimum traded volume in
  // the window before its share is allowed to mean anything.
  reversalMinVolumeSol: 0.12,
  stagnationSlots: 3_000, // long leash: slow starters often run late
  stagnationMult: 1.1,
  maxHoldSlots: 40_000, // effectively the whole window; flatten rule ends it
  deadAfterSlots: 3_600, // no prints at all and not winning

  // -- the book as a whole ---------------------------------------------------
  entriesUntilHour: 5.5, // no fresh risk in the closing half hour
  flattenFromHour: 5.82, // leave under our own power, before the harness
  cashFloorSol: 0.5, // the last half SOL is never spent
  haltDrawdown: 0.08, // stop entering 8% under starting capital

  // -- guardrail pacing -------------------------------------------------------
  // The harness wants a >=0.01 SOL round trip on at least 20 coins. The
  // main sleeve normally gets there alone; filters loosen a notch only
  // when pace says otherwise, and a small fast sleeve wakes up late
  // only if the count is still short.
  roundTripTarget: 24, // buffer above the 20-coin guardrail
  loosenAfterHour: 1.5,
  quotaFromHour: 3.0,
  quotaUntilHour: 5.45,
  quotaStakeSol: 0.025,
  quotaHoldSlots: 300,

  buySlippageBps: 700, // refuse a spike during fill latency
  sellSlippageBps: 10_000, // a refused exit is worse than a bad price
  retryCooldownSlots: 30,
  maxAttemptsPerMint: 3,
};

// Stake shrink by equity drawdown band: [drawdown at least, multiplier].
const DRAWDOWN_STEPS: ReadonlyArray<readonly [number, number]> = [
  [0.06, 0.45],
  [0.035, 0.65],
  [0.015, 0.85],
];

// Net inflow where the sizing term saturates: the 0.25 SOL filter floor
// shows life, ~1.2 SOL shows a crowd, more says little about next hour.
const INFLOW_SATURATION_SOL = 1.2;

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

interface QualityFacts {
  shortBuyShare: number;
  distinctBuyers: number;
  reserveSol: number;
  netInflowSol: number;
  whaleShare: number;
  priceVsLaunch: number | null; // null when launch was never observed
}

// Sizing score in [0, 1]; eligibility is the filters' job, not this
// function's. Flow strength and crowd breadth carry the most weight.
// Inflow depth, whale cleanliness and price extension vote too, so an
// entry that scrapes through the filters while looking fragile -- one
// buyer near the cap, inflow barely over the floor, price already
// stretched toward the chase ceiling -- is bought small instead of at
// full size or not at all. Small keeps the option on a runner (and the
// round-trip count) with a bounded loss if it was a mirage.
function qualityScore(f: QualityFacts): number {
  const breadth = clamp01(Math.min(f.distinctBuyers, 24) / 24);
  // Reserve sweet spot near 3.5 SOL: thinner and the 1% size cap plus
  // fees dominate, deeper and the launch floor is already far below.
  const depth = 1 - clamp01(Math.abs(f.reserveSol - 3.5) / 3.5);
  const inflow = clamp01(f.netInflowSol / INFLOW_SATURATION_SOL);
  const dispersed = clamp01(1 - f.whaleShare / CFG.maxWhaleShare);
  const [lowMult, highMult] = CFG.priceMultBand;
  const unstretched =
    f.priceVsLaunch === null
      ? 0.5 // cannot judge extension: stay neutral
      : clamp01(1 - (f.priceVsLaunch - lowMult) / (highMult - lowMult));
  return (
    0.3 * clamp01(f.shortBuyShare) +
    0.2 * breadth +
    0.14 * depth +
    0.14 * inflow +
    0.12 * dispersed +
    0.1 * unstretched
  );
}

function stakeForQuality(score: number, drawdownScale: number): number {
  const [low, high] = CFG.stakeBandSol;
  return (low + (high - low) * clamp01(score)) * drawdownScale;
}

function drawdownScale(drawdown: number): number {
  for (const [band, scale] of DRAWDOWN_STEPS) {
    if (drawdown >= band) return scale;
  }
  return 1;
}

// Trailing keep-ratio by peak multiple. Give-back tolerance is wide
// (35% normally, 40% after doubling, 45% after +150%): pump.fun
// runners routinely shake out a third of their value mid-run, and the
// dev-window slices showed tight trails selling the eventual winner
// on its first serious dip.
function trailKeepRatio(peakMult: number): number {
  if (peakMult >= 2.5) return 0.55;
  if (peakMult >= 2) return 0.6;
  return 0.65;
}

// ---- per-coin memory -------------------------------------------------------

interface Print {
  slot: number;
  buy: boolean;
  sol: number;
}

// Everything remembered about one mint's tape.
interface Tape {
  bornSlot: number;
  creator: string | null;
  creatorHasSold: boolean;
  buyers: Set<string>;
  buySolByWallet: Map<string, number>;
  totalBuySol: number;
  prints: Print[]; // inside the long window, oldest first
  lastPrintSlot: number;
  launchPrice: number; // lamports per token at creation, 0 if unseen
  peakPrice: number;
}

interface HoldingNote {
  sleeve: 'main' | 'quota';
  openedSlot: number;
  peakMult: number;
  slices: number;
  lastSliceSlot: number;
  firstFillPrice: number; // lamports per token, 0 until a fill lands
  targetSol: number;
  grossBuyLamports: bigint; // for the round-trip guardrail count
  halfBanked: boolean;
}

interface WindowFlow {
  buySol: number;
  sellSol: number;
  buyPrints: number;
}

export function createStrategy(): Bot {
  const tapes = new Map<string, Tape>();
  const notes = new Map<string, HoldingNote>();
  const tradedBefore = new Set<string>(); // filled buys: never re-enter
  const roundTripped = new Set<string>();
  const attempts = new Map<string, { tries: number; lastSlot: number }>();
  let openingSlot: number | null = null;
  let openingTime: number | null = null;
  let latestTime: number | null = null;

  function tapeFor(mint: string, slot: number): Tape {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = {
        bornSlot: slot,
        creator: null,
        creatorHasSold: false,
        buyers: new Set(),
        buySolByWallet: new Map(),
        totalBuySol: 0,
        prints: [],
        lastPrintSlot: slot,
        launchPrice: 0,
        peakPrice: 0,
      };
      tapes.set(mint, tape);
    }
    return tape;
  }

  function flowOver(tape: Tape, slot: number, windowSlots: number): WindowFlow {
    let buySol = 0;
    let sellSol = 0;
    let buyPrints = 0;
    for (let i = tape.prints.length - 1; i >= 0; i--) {
      const print = tape.prints[i];
      if (print.slot < slot - windowSlots) break;
      if (print.buy) {
        buySol += print.sol;
        buyPrints += 1;
      } else {
        sellSol += print.sol;
      }
    }
    return { buySol, sellSol, buyPrints };
  }

  function buyShareOf(flow: WindowFlow): number {
    const total = flow.buySol + flow.sellSol;
    return total > 0 ? flow.buySol / total : 0;
  }

  function biggestBuyerShare(tape: Tape): number {
    if (tape.totalBuySol <= 0) return 1;
    let biggest = 0;
    for (const sol of tape.buySolByWallet.values()) {
      if (sol > biggest) biggest = sol;
    }
    return biggest / tape.totalBuySol;
  }

  // Fold resolved orders into holding notes. Buys open or extend a note;
  // a sell that closes a position whose gross buys cleared 0.01 SOL
  // counts toward the round-trip guardrail.
  function ingestFills(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        tradedBefore.add(fill.mint);
        const tokens = Number(fill.token_amount);
        const note = notes.get(fill.mint);
        if (note === undefined) {
          notes.set(fill.mint, {
            sleeve: 'main',
            openedSlot: fill.slot,
            peakMult: 1,
            slices: 1,
            lastSliceSlot: fill.slot,
            firstFillPrice: tokens > 0 ? Number(fill.quote_lamports) / tokens : 0,
            targetSol: CFG.stakeBandSol[0],
            grossBuyLamports: BigInt(fill.quote_lamports),
            halfBanked: false,
          });
        } else {
          note.slices += 1;
          note.lastSliceSlot = fill.slot;
          note.grossBuyLamports += BigInt(fill.quote_lamports);
          if (note.firstFillPrice === 0 && tokens > 0) {
            note.firstFillPrice = Number(fill.quote_lamports) / tokens;
            note.openedSlot = fill.slot;
          }
        }
      } else {
        const note = notes.get(fill.mint);
        if (note !== undefined && note.grossBuyLamports >= 10_000_000n) {
          roundTripped.add(fill.mint);
        }
        if (!state.positions.has(fill.mint)) notes.delete(fill.mint);
      }
    }
  }

  // Fold chain events into tapes; returns the mints that traded, since
  // only those can have become buyable (or stop being so) this batch.
  function ingestEvents(batch: Batch): Set<string> {
    const traded = new Set<string>();
    for (const event of batch.events) {
      const stamp =
        event.block_time ??
        (event.timestamp !== undefined ? Number(event.timestamp) : null);
      if (stamp !== null && Number.isFinite(stamp) && stamp > 0) {
        if (openingTime === null) openingTime = stamp;
        if (latestTime === null || stamp > latestTime) latestTime = stamp;
      }
      if (event.event === 'CreateEvent') {
        const tape = tapeFor(event.mint, event.slot);
        tape.bornSlot = event.slot;
        tape.creator = event.creator;
        const virtualTokens = Number(event.virtual_token_reserves);
        if (virtualTokens > 0) {
          tape.launchPrice = Number(event.virtual_quote_reserves) / virtualTokens;
          tape.peakPrice = Math.max(tape.peakPrice, tape.launchPrice);
        }
      } else if (event.event === 'TradeEvent') {
        const tape = tapeFor(event.mint, event.slot);
        if (tape.creator === null) tape.creator = event.creator;
        const virtualTokens = Number(event.virtual_token_reserves);
        const virtualQuote = Number(event.virtual_quote_reserves);
        if (virtualTokens > 0 && virtualQuote > 0) {
          const price = virtualQuote / virtualTokens;
          tape.peakPrice = Math.max(tape.peakPrice, price);
          if (tape.launchPrice === 0) {
            // First seen mid-life. Only trust a launch estimate when
            // reserves still look fresh (~30 SOL virtual); otherwise
            // leave it unknown and skip the multiple filter entirely.
            const virtualSol = virtualQuote / LAMPORTS_PER_SOL;
            if (virtualSol >= 29 && virtualSol <= 34) {
              tape.launchPrice = (30 * LAMPORTS_PER_SOL) / virtualTokens;
            }
          }
        }
        const sol = Number(event.quote_amount) / LAMPORTS_PER_SOL;
        if (!event.is_buy && event.user === tape.creator) tape.creatorHasSold = true;
        if (event.is_buy) {
          if (tape.buyers.size < 256) tape.buyers.add(event.user);
          tape.buySolByWallet.set(
            event.user,
            (tape.buySolByWallet.get(event.user) ?? 0) + sol,
          );
          tape.totalBuySol += sol;
        }
        tape.prints.push({ slot: event.slot, buy: event.is_buy, sol });
        while (
          tape.prints.length > 0 &&
          tape.prints[0].slot < batch.slot - CFG.longWindowSlots
        ) {
          tape.prints.shift();
        }
        tape.lastPrintSlot = event.slot;
        traded.add(event.mint);
      }
    }
    return traded;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (openingSlot === null) openingSlot = slot;
      const feeRate =
        (state.hello.fees.protocol_bps_fallback +
          state.hello.fees.creator_bps_fallback) /
        10_000;
      const startingCapitalSol =
        Number(state.hello.capital.lamports) / LAMPORTS_PER_SOL;

      ingestFills(state, batch);
      const traded = ingestEvents(batch);

      // Forget long-dead mints we do not hold, so memory stays bounded
      // across a six-hour firehose.
      if (tapes.size > 4_000) {
        for (const [mint, tape] of tapes) {
          if (tapes.size <= 3_000) break;
          if (!state.positions.has(mint) && slot - tape.lastPrintSlot > 9_000) {
            tapes.delete(mint);
          }
        }
      }

      const hoursElapsed =
        openingTime !== null && latestTime !== null && latestTime > openingTime
          ? (latestTime - openingTime) / 3_600
          : (slot - (openingSlot ?? slot)) / 9_000;

      const curvePrice = (mint: string): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
        return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      };
      const realReserveSol = (mint: string): number => {
        const curve = state.curves.get(mint);
        return curve === undefined
          ? 0
          : Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
      };

      // Equity marks open positions at curve price less the sell fee,
      // which is what an exit right now would roughly realise.
      let equitySol = Number(state.cash) / LAMPORTS_PER_SOL;
      for (const [mint, holding] of state.positions) {
        equitySol +=
          (Number(holding.token_amount) * curvePrice(mint) * (1 - feeRate)) /
          LAMPORTS_PER_SOL;
      }
      const drawdown =
        startingCapitalSol > 0 ? 1 - equitySol / startingCapitalSol : 0;
      const sizeScale = drawdownScale(drawdown);
      const mayEnter =
        hoursElapsed < CFG.entriesUntilHour && drawdown < CFG.haltDrawdown;

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const mintsWithPending = new Set<string>();
      const mintsWithPendingSell = new Set<string>();
      for (const pending of state.pending.values()) {
        mintsWithPending.add(pending.order.mint);
        if (pending.order.side === 'sell') mintsWithPendingSell.add(pending.order.mint);
      }

      // ---- exits, before anything new is considered ----------------------
      for (const [mint, holding] of state.positions) {
        if (orders.length >= orderCap) break;
        if (mintsWithPendingSell.has(mint)) continue;
        const note = notes.get(mint);
        const tape = tapes.get(mint);
        const cost = Number(holding.cost_lamports);
        const realisable =
          Number(holding.token_amount) * curvePrice(mint) * (1 - feeRate);
        const mult = cost > 0 ? realisable / cost : 1;
        const heldSlots = note === undefined ? 0 : slot - note.openedSlot;
        if (note !== undefined && mult > note.peakMult) note.peakMult = mult;

        let exitAll = false;
        let exitShare = 0;
        if (hoursElapsed >= CFG.flattenFromHour) {
          exitAll = true;
        } else if (tape?.creatorHasSold) {
          exitAll = true; // creator dumping: no second opinion needed
        } else if (note?.sleeve === 'quota') {
          exitAll =
            heldSlots >= CFG.quotaHoldSlots || mult >= 1.18 || mult <= 0.88;
        } else if (mult <= CFG.stopMult) {
          exitAll = true;
        } else if (note !== undefined && !note.halfBanked && mult >= CFG.bankAtMult) {
          exitShare = CFG.bankShare;
          note.halfBanked = true;
        } else if (
          note !== undefined &&
          note.peakMult >= CFG.trailArmMult &&
          mult <= note.peakMult * trailKeepRatio(note.peakMult)
        ) {
          exitAll = true;
        } else if (tape !== undefined && heldSlots >= 150 && mult < CFG.reversalOnlyBelowMult) {
          // Flow has flipped sell-dominated while we are barely ahead.
          // The volume floor (see CFG) stops two dust prints from
          // ejecting a position that is actually fine.
          const recent = flowOver(tape, slot, CFG.shortWindowSlots);
          const tradedSol = recent.buySol + recent.sellSol;
          if (
            tradedSol >= CFG.reversalMinVolumeSol &&
            buyShareOf(recent) <= 1 - CFG.reversalSellShare
          ) {
            exitAll = true;
          }
        }
        if (!exitAll && exitShare === 0) {
          if (heldSlots >= CFG.maxHoldSlots) exitAll = true;
          else if (heldSlots >= CFG.stagnationSlots && mult < CFG.stagnationMult) {
            exitAll = true;
          } else if (
            tape !== undefined &&
            heldSlots > 200 &&
            slot - tape.lastPrintSlot >= CFG.deadAfterSlots &&
            mult < 1.1
          ) {
            exitAll = true;
          }
        }

        if (exitAll) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: CFG.sellSlippageBps,
          });
        } else if (exitShare > 0) {
          const part =
            (holding.token_amount * BigInt(Math.round(exitShare * 100))) / 100n;
          if (part > 0n && part < holding.token_amount) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: part,
              max_slippage_bps: CFG.sellSlippageBps,
            });
          }
        }
      }

      if (!mayEnter) return orders;

      // ---- guardrail pacing ---------------------------------------------
      const projectedRoundTrips = roundTripped.size + state.positions.size;
      const behindPace =
        hoursElapsed > CFG.loosenAfterHour &&
        projectedRoundTrips < (CFG.roundTripTarget * hoursElapsed) / 5.5 + 1;
      const quotaActive =
        hoursElapsed > CFG.quotaFromHour &&
        hoursElapsed < CFG.quotaUntilHour &&
        projectedRoundTrips < CFG.roundTripTarget;

      // Loosened thresholds apply only while behind pace; the strict
      // set is the strategy, the loose set is insurance for the count.
      // The recent-prints requirement relaxes with the rest of the
      // gate when behind pace (4 -> 3): it is evidence about *now*,
      // and late in the window a slightly thinner crowd that exists
      // beats a perfect crowd that never shows up before the count
      // deadline. It never drops to 1-2, where one wallet could fake it.
      const gate = behindPace
        ? { maxAge: 900, maxReserve: 9, minBuyers: 5, minShortShare: 0.66, minInflow: 0.12, minPrints: 3 }
        : {
            maxAge: CFG.maxAgeSlots,
            maxReserve: CFG.reserveBandSol[1],
            minBuyers: CFG.minDistinctBuyers,
            minShortShare: CFG.minShortBuyShare,
            minInflow: CFG.minNetInflowSol,
            minPrints: CFG.minRecentBuyPrints,
          };

      interface Candidate {
        mint: string;
        rank: number;
        kind: 'add' | 'main' | 'quota';
        spendSol: number;
        targetSol: number;
      }
      const candidates: Candidate[] = [];

      for (const mint of traded) {
        if (mintsWithPending.has(mint)) continue;
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (curve === undefined || curve.complete || tape === undefined) continue;
        if (tape.creatorHasSold) continue;
        const reserve = realReserveSol(mint);
        const sizeCapSol = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
        if (sizeCapSol < CFG.minOrderSol) continue;
        const ageSlots = slot - tape.bornSlot;
        const recent = flowOver(tape, slot, CFG.shortWindowSlots);
        const recentShare = buyShareOf(recent);
        const longerShare = buyShareOf(flowOver(tape, slot, CFG.longWindowSlots));
        const price = curvePrice(mint);

        const holding = state.positions.get(mint);
        if (holding !== undefined) {
          // Topping up an existing position: only near the first fill,
          // only while flow stays buy-led and price has not rolled
          // over from its peak. Adds outrank fresh entries below --
          // finish what was already chosen before starting more.
          const note = notes.get(mint);
          if (note === undefined || note.sleeve !== 'main' || note.halfBanked) continue;
          const spentSol = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
          if (note.slices >= CFG.maxSlicesPerMint || spentSol >= note.targetSol) continue;
          if (slot - note.lastSliceSlot < CFG.addGapSlots) continue;
          if (reserve > CFG.addMaxReserveSol || ageSlots > CFG.addMaxAgeSlots) continue;
          if (recentShare < CFG.addMinShortBuyShare) continue;
          if (tape.peakPrice > 0 && price < tape.peakPrice * CFG.minPeakKeep) continue;
          if (
            note.firstFillPrice > 0 &&
            price > note.firstFillPrice * CFG.addMaxPriceVsFirstFill
          ) {
            continue;
          }
          const spendSol = Math.min(sizeCapSol * 0.98, note.targetSol - spentSol);
          if (spendSol >= CFG.minOrderSol) {
            candidates.push({
              mint,
              rank: 10 + recentShare,
              kind: 'add',
              spendSol,
              targetSol: note.targetSol,
            });
          }
          continue;
        }

        if (tradedBefore.has(mint)) continue;
        const attempt = attempts.get(mint);
        if (attempt !== undefined) {
          if (attempt.tries >= CFG.maxAttemptsPerMint) continue;
          if (slot - attempt.lastSlot < CFG.retryCooldownSlots) continue;
        }

        const priceVsLaunch =
          tape.launchPrice > 0 && price > 0 ? price / tape.launchPrice : null;
        const peakKeep =
          tape.peakPrice > 0 && price > 0 ? price / tape.peakPrice : 1;
        const netInflow = recent.buySol - recent.sellSol;

        const passesMainGate =
          ageSlots <= gate.maxAge &&
          reserve >= CFG.reserveBandSol[0] &&
          reserve <= gate.maxReserve &&
          tape.buyers.size >= gate.minBuyers &&
          recent.buyPrints >= gate.minPrints &&
          recentShare >= gate.minShortShare &&
          longerShare >= CFG.minLongBuyShare &&
          recentShare >= longerShare - 0.05 && // strengthening, not fading
          netInflow >= gate.minInflow &&
          biggestBuyerShare(tape) <= CFG.maxWhaleShare &&
          peakKeep >= CFG.minPeakKeep &&
          (priceVsLaunch === null ||
            (priceVsLaunch >= CFG.priceMultBand[0] &&
              priceVsLaunch <= CFG.priceMultBand[1]));

        if (passesMainGate) {
          const score = qualityScore({
            shortBuyShare: recentShare,
            distinctBuyers: tape.buyers.size,
            reserveSol: reserve,
            netInflowSol: netInflow,
            whaleShare: biggestBuyerShare(tape),
            priceVsLaunch,
          });
          const targetSol = stakeForQuality(score, sizeScale);
          candidates.push({
            mint,
            rank: score,
            kind: 'main',
            spendSol: Math.min(sizeCapSol * 0.98, targetSol * CFG.firstSliceShare),
            targetSol,
          });
        } else if (
          quotaActive &&
          reserve >= 4 &&
          reserve <= 30 &&
          tape.buyers.size >= 8 &&
          recentShare >= 0.55 &&
          ageSlots <= 3_600
        ) {
          // Pacing sleeve: deeper, calmer coins, tiny stake, fast exit.
          // It exists to satisfy the round-trip count, not to make money.
          candidates.push({
            mint,
            rank: recentShare,
            kind: 'quota',
            spendSol: Math.min(sizeCapSol * 0.98, CFG.quotaStakeSol),
            targetSol: CFG.quotaStakeSol,
          });
        }
      }

      // Best rank first; mint string breaks ties so two grading runs
      // issue byte-identical order streams.
      candidates.sort((a, b) =>
        b.rank !== a.rank ? b.rank - a.rank : a.mint < b.mint ? -1 : 1,
      );

      let committed = state.committedPositionCount();
      const positionCap = state.hello.caps.max_open_positions;
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();
      const cashFloor = BigInt(Math.floor(CFG.cashFloorSol * LAMPORTS_PER_SOL));

      for (const candidate of candidates) {
        if (orders.length >= orderCap) break;
        if (candidate.kind !== 'add' && committed >= positionCap) continue;
        if (candidate.spendSol < CFG.minOrderSol) continue;
        const spend = BigInt(Math.floor(candidate.spendSol * LAMPORTS_PER_SOL));
        if (freeCash - spend - txFee < cashFloor) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: spend,
          max_slippage_bps: CFG.buySlippageBps,
        });
        freeCash -= spend + txFee;
        if (candidate.kind !== 'add') {
          committed += 1;
          const attempt = attempts.get(candidate.mint) ?? { tries: 0, lastSlot: slot };
          attempt.tries += 1;
          attempt.lastSlot = slot;
          attempts.set(candidate.mint, attempt);
          if (!notes.has(candidate.mint)) {
            notes.set(candidate.mint, {
              sleeve: candidate.kind === 'quota' ? 'quota' : 'main',
              openedSlot: slot,
              peakMult: 1,
              slices: 0,
              lastSliceSlot: slot,
              firstFillPrice: 0,
              targetSol: candidate.targetSol,
              grossBuyLamports: 0n,
              halfBanked: false,
            });
          }
        }
      }

      return orders;
    },
  };
}
