// Selective momentum on young pump.fun curves, for the 6h paper replay.
//
// Idea in one line: only buy a newborn coin after a broad crowd has already
// pushed real SOL into it, keep the position small enough that one rug is a
// bruise rather than a funeral, let genuine runners run behind a trailing
// exit, and cut everything else quickly. A pacing sleeve loosens the entry
// filters late in the window if the 20-coin round-trip guardrail is at risk.
//
// Everything here is a pure function of the replay stream: elapsed time comes
// from event timestamps (with a slot-based fallback), ties break on the mint
// string, and nothing reads a clock, the environment, or a random source.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const WINDOW_SECONDS = 6 * 3600;
const STARTING_SOL = 10;

// Portfolio-level guardrails.
const MAX_POSITIONS = 5;
const CASH_FLOOR_SOL = 0.5; // never spend the last half SOL
const HALT_DRAWDOWN = 0.08; // stop opening new risk 8% under starting capital
const NO_FRESH_AFTER = WINDOW_SECONDS - 30 * 60;
const FLATTEN_AFTER = WINDOW_SECONDS - 9 * 60;
const ROUND_TRIP_TARGET = 24; // guardrail is 20; aim a little past it

// Entry shape (the strict, early-window version; pacing may loosen these).
const MAX_COIN_AGE_SLOTS = 500;
const MIN_RESERVE_SOL = 0.8;
const MAX_RESERVE_SOL = 7;
const MIN_BUYERS = 9;
const MIN_RECENT_BUY_PRINTS = 4;
const RECENT_SLOTS = 120;
const LONG_SLOTS = 500;
const MAX_WHALE_SHARE = 0.35;
const MIN_RECENT_INFLOW_SOL = 0.25;
const MAX_LAUNCH_MULTIPLE = 2.1;
const MAX_PEAK_GIVEBACK_AT_ENTRY = 0.18;

// Sizing: a quality-scaled target, accumulated in at most five clips because
// the harness caps each batch's buys at 1% of the coin's real reserve.
const MIN_TARGET_SOL = 0.18;
const MAX_TARGET_SOL = 0.48;
const MAX_CLIPS = 5;
const MAX_ADD_PREMIUM = 0.15; // only add within +15% of the first fill

// Exits.
const HARD_STOP_MULTIPLE = 0.65; // -35% and out, no debate
const FLOW_EXIT_MAX_MULTIPLE = 1.05;
const FLOW_EXIT_MIN_VOLUME_SOL = 0.12;
const STAGNATION_SLOTS = 3000;
const DEAD_COIN_SLOTS = 3600;
const TRAIL_ARM_MULTIPLE = 2;

interface Print {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  creator: string | null;
  createdSlot: number | null;
  launchPrice: number; // SOL per token at creation, 0 when unknown
  peakPrice: number;
  lastPrice: number;
  reserveSol: number;
  lastTradeSlot: number;
  creatorSold: boolean;
  prints: Print[];
  buyerVolume: Map<string, number>;
  totalBuySol: number;
}

interface Holding {
  targetSol: number;
  spentSol: number; // filled buys only
  clips: number; // filled buys only
  firstFillPrice: number;
  firstFillSlot: number;
  peakMultiple: number;
  quota: boolean;
}

interface Candidate {
  coin: Coin;
  score: number;
  targetSol: number;
  quota: boolean;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export class MomentumBot {
  private coins = new Map<string, Coin>();
  private holdings = new Map<string, Holding>();
  private completedRoundTrips = new Set<string>();
  private boughtEnough = new Set<string>();
  private firstTimestamp: number | null = null;
  private latestTimestamp: number | null = null;
  private firstSlot: number | null = null;
  private batchesSeen = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.batchesSeen += 1;
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    const touched = this.absorb(state, batch);
    const elapsed = this.elapsedSeconds(batch.slot);
    const orders: OrderInput[] = [];

    // Exits first: freeing a slot (and cash) matters more than a new entry,
    // and a creator dump should never wait behind a buy decision.
    for (const mint of [...state.positions.keys()].sort()) {
      const sell = this.exitOrder(state, mint, batch.slot, elapsed);
      if (sell) orders.push(sell);
    }

    if (elapsed < NO_FRESH_AFTER && orders.length < 12) {
      orders.push(...this.entryOrders(state, batch.slot, elapsed, touched, orders));
    }
    if (this.batchesSeen % 2000 === 0) this.prune(batch.slot, state);
    return orders.slice(0, 16);
  }

  // ---- stream bookkeeping -------------------------------------------------

  private elapsedSeconds(slot: number): number {
    if (this.firstTimestamp !== null && this.latestTimestamp !== null) {
      return Math.max(0, this.latestTimestamp - this.firstTimestamp);
    }
    // No usable timestamps yet: Solana slots run roughly 0.4s apart.
    return Math.max(0, (slot - (this.firstSlot ?? slot)) * 0.4);
  }

  private noteTimestamp(raw: string): void {
    const ts = Number(raw);
    if (!Number.isFinite(ts) || ts <= 0) return;
    if (this.firstTimestamp === null) this.firstTimestamp = ts;
    if (this.latestTimestamp === null || ts > this.latestTimestamp) {
      this.latestTimestamp = ts;
    }
  }

  private coinFor(mint: string): Coin {
    let coin = this.coins.get(mint);
    if (!coin) {
      coin = {
        mint,
        creator: null,
        createdSlot: null,
        launchPrice: 0,
        peakPrice: 0,
        lastPrice: 0,
        reserveSol: 0,
        lastTradeSlot: -1,
        creatorSold: false,
        prints: [],
        buyerVolume: new Map(),
        totalBuySol: 0,
      };
      this.coins.set(mint, coin);
    }
    return coin;
  }

  /** Fold one batch into coin/holding records; returns mints that traded. */
  private absorb(state: BotState, batch: Batch): string[] {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const sol = Number(fill.quote_lamports) / LAMPORTS;
      if (fill.side === 'buy') {
        const held = this.holdings.get(fill.mint) ?? {
          targetSol: sol,
          spentSol: 0,
          clips: 0,
          firstFillPrice: 0,
          firstFillSlot: fill.slot,
          peakMultiple: 1,
          quota: false,
        };
        held.spentSol += sol;
        held.clips += 1;
        if (held.firstFillPrice === 0 && Number(fill.token_amount) > 0) {
          held.firstFillPrice = Number(fill.quote_lamports) / Number(fill.token_amount);
          held.firstFillSlot = fill.slot;
        }
        this.holdings.set(fill.mint, held);
        if (held.spentSol >= 0.01) this.boughtEnough.add(fill.mint);
      } else if (this.boughtEnough.has(fill.mint)) {
        this.completedRoundTrips.add(fill.mint);
      }
    }
    // A holding the account no longer reports is closed, however it closed.
    for (const mint of [...this.holdings.keys()]) {
      if (!state.positions.has(mint) && !this.hasPendingBuy(state, mint)) {
        this.holdings.delete(mint);
      }
    }

    const touched = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        this.noteTimestamp(event.timestamp);
        const coin = this.coinFor(event.mint);
        coin.creator = event.creator;
        coin.createdSlot = event.slot;
        coin.launchPrice = priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        coin.lastPrice = coin.launchPrice;
        coin.peakPrice = coin.launchPrice;
      } else if (event.event === 'TradeEvent') {
        this.noteTimestamp(event.timestamp);
        const coin = this.coinFor(event.mint);
        const sol = Number(event.quote_amount) / LAMPORTS;
        coin.reserveSol = Number(event.real_quote_reserves) / LAMPORTS;
        coin.lastTradeSlot = event.slot;
        coin.lastPrice = priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        if (coin.lastPrice > coin.peakPrice) coin.peakPrice = coin.lastPrice;
        if (!event.is_buy && coin.creator !== null && event.user === coin.creator) {
          coin.creatorSold = true;
        }
        if (event.is_buy) {
          coin.totalBuySol += sol;
          coin.buyerVolume.set(event.user, (coin.buyerVolume.get(event.user) ?? 0) + sol);
        }
        coin.prints.push({ slot: event.slot, buy: event.is_buy, sol, user: event.user });
        // Window flow only ever looks back LONG_SLOTS; drop older prints so a
        // hot coin's tape cannot make every later batch scan its whole life.
        if (coin.prints.length > 512) {
          coin.prints = coin.prints.filter((p) => p.slot > event.slot - LONG_SLOTS);
        }
        touched.add(event.mint);
      }
    }
    // Marks keep held coins priced between their own trades.
    for (const mark of batch.marks) {
      const coin = this.coins.get(mark.mint);
      if (!coin) continue;
      coin.reserveSol = Number(mark.real_quote_reserves) / LAMPORTS;
      const marked = priceOf(BigInt(mark.virtual_quote_reserves), BigInt(mark.virtual_token_reserves));
      if (marked > 0) {
        coin.lastPrice = marked;
        if (marked > coin.peakPrice) coin.peakPrice = marked;
      }
    }
    return [...touched].sort();
  }

  private hasPendingBuy(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && pending.order.mint === mint) return true;
    }
    return false;
  }

  private hasPendingSell(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell' && pending.order.mint === mint) return true;
    }
    return false;
  }

  private prune(slot: number, state: BotState): void {
    for (const [mint, coin] of this.coins) {
      const stale = slot - coin.lastTradeSlot > 4000 && coin.createdSlot !== null
        && slot - coin.createdSlot > 4000;
      if (stale && !state.positions.has(mint) && !this.holdings.has(mint)) {
        this.coins.delete(mint);
      }
    }
  }

  // ---- valuation ----------------------------------------------------------

  private positionValueSol(state: BotState, mint: string): number {
    const position = state.positions.get(mint);
    const coin = this.coins.get(mint);
    if (!position || !coin || coin.lastPrice <= 0) return 0;
    return (Number(position.token_amount) * coin.lastPrice) / LAMPORTS;
  }

  private equitySol(state: BotState): number {
    let equity = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equity += this.positionValueSol(state, mint);
    return equity;
  }

  private multiple(state: BotState, mint: string): number {
    const position = state.positions.get(mint);
    if (!position || position.cost_lamports <= 0n) return 1;
    const cost = Number(position.cost_lamports) / LAMPORTS;
    return cost > 0 ? this.positionValueSol(state, mint) / cost : 1;
  }

  // ---- exits --------------------------------------------------------------

  private windowFlow(coin: Coin, slot: number, span: number) {
    let buySol = 0;
    let sellSol = 0;
    let buyPrints = 0;
    for (const print of coin.prints) {
      if (print.slot <= slot - span) continue;
      if (print.buy) {
        buySol += print.sol;
        buyPrints += 1;
      } else {
        sellSol += print.sol;
      }
    }
    return { buySol, sellSol, buyPrints, total: buySol + sellSol };
  }

  private exitOrder(
    state: BotState,
    mint: string,
    slot: number,
    elapsed: number,
  ): OrderInput | null {
    const position = state.positions.get(mint);
    const coin = this.coins.get(mint);
    const held = this.holdings.get(mint);
    if (!position || position.token_amount <= 0n) return null;
    if (this.hasPendingSell(state, mint)) return null;
    if (state.curves.get(mint)?.complete) return null; // harness closes these

    const now = this.multiple(state, mint);
    if (held && now > held.peakMultiple) held.peakMultiple = now;
    const peak = held?.peakMultiple ?? now;
    const heldSlots = held ? slot - held.firstFillSlot : 0;

    let urgent = false;
    let reason: string | null = null;
    if (elapsed >= FLATTEN_AFTER) {
      reason = 'window ending';
      urgent = true;
    } else if (coin?.creatorSold) {
      reason = 'creator sold';
      urgent = true;
    } else if (now <= HARD_STOP_MULTIPLE) {
      reason = 'hard stop';
      urgent = true;
    } else if (peak >= TRAIL_ARM_MULTIPLE && now <= peak * (1 - this.trailTolerance(peak))) {
      // No partial bank on the way up: a runner keeps its full size until it
      // gives back a graduated slice of its peak multiple.
      reason = 'trailing exit';
    } else if (coin && now < FLOW_EXIT_MAX_MULTIPLE && heldSlots >= 300) {
      // A short, decisively sell-heavy tape after a minimum hold: the entry
      // burst itself often pauses for a few dozen slots, and exiting into
      // that pause just pays fees to leave a coin that has not reversed.
      const recent = this.windowFlow(coin, slot, 60);
      const buyShare = recent.total > 0 ? recent.buySol / recent.total : 1;
      if (recent.total >= FLOW_EXIT_MIN_VOLUME_SOL && buyShare < 0.3) {
        reason = 'flow reversed';
      }
    }
    if (reason === null && heldSlots >= DEAD_COIN_SLOTS && now < 1.5) {
      reason = 'dead coin';
    } else if (reason === null && heldSlots >= STAGNATION_SLOTS && now <= 1.1) {
      reason = 'stagnation';
    }
    if (reason === null) return null;
    return {
      side: 'sell',
      mint,
      token_amount: position.token_amount,
      max_slippage_bps: urgent ? 5000 : 2000,
    };
  }

  /** Give-back tolerated once armed: 45% at a 2x peak, tightening to 35% by 6x. */
  private trailTolerance(peakMultiple: number): number {
    const progress = clamp01((peakMultiple - TRAIL_ARM_MULTIPLE) / 4);
    return 0.45 - 0.1 * progress;
  }

  // ---- pacing -------------------------------------------------------------

  /**
   * How far the entry filters should bend. 0 = strict. The bend only starts
   * 1.5h in and only while completed-plus-held round trips trail the pace
   * needed to clear the guardrail with room to spare.
   */
  private looseness(elapsed: number, state: BotState): number {
    if (elapsed < 1.5 * 3600) return 0;
    const inFlight = new Set([...this.completedRoundTrips, ...state.positions.keys()]);
    const usable = WINDOW_SECONDS - 30 * 60;
    const expected = (ROUND_TRIP_TARGET * elapsed) / usable;
    const behind = expected - inFlight.size;
    if (behind <= 0) return 0;
    if (elapsed >= 3 * 3600 && behind >= 4) return 2;
    return behind >= 2 ? 1 : 0;
  }

  /** The late quota sleeve: smaller trades whose job is the coin count. */
  private quotaActive(elapsed: number, state: BotState): boolean {
    if (elapsed < 3 * 3600 || elapsed > 5.45 * 3600) return false;
    const counted = new Set([...this.completedRoundTrips, ...state.positions.keys()]);
    const remainingHours = (WINDOW_SECONDS - elapsed) / 3600;
    // Needed if finishing the count from here requires better than ~6/hour.
    return ROUND_TRIP_TARGET - counted.size > remainingHours * 6;
  }

  // ---- entries ------------------------------------------------------------

  private scoreCandidate(
    coin: Coin,
    slot: number,
    bend: number,
    quota: boolean,
    equity: number,
  ): Candidate | null {
    if (coin.createdSlot === null || coin.creatorSold) return null;
    if (coin.launchPrice <= 0 || coin.lastPrice <= 0 || coin.peakPrice <= 0) return null;

    const maxAge = [MAX_COIN_AGE_SLOTS, 900, 1400][bend];
    const minReserve = [MIN_RESERVE_SOL, 0.5, 0.35][bend];
    const maxReserve = [MAX_RESERVE_SOL, 9, 12][bend];
    const minBuyers = [MIN_BUYERS, 7, 5][bend];
    const minPrints = [MIN_RECENT_BUY_PRINTS, 3, 2][bend];
    const whaleCap = [MAX_WHALE_SHARE, 0.45, 0.55][bend];
    const minInflow = [MIN_RECENT_INFLOW_SOL, 0.15, 0.08][bend];
    const maxMultiple = [MAX_LAUNCH_MULTIPLE, 2.6, 3.2][bend];
    const peakTolerance = [MAX_PEAK_GIVEBACK_AT_ENTRY, 0.25, 0.35][bend];

    if (slot - coin.createdSlot > maxAge) return null;
    if (coin.reserveSol < minReserve || coin.reserveSol > maxReserve) return null;
    if (coin.buyerVolume.size < minBuyers) return null;

    let biggestBuyer = 0;
    for (const volume of coin.buyerVolume.values()) {
      if (volume > biggestBuyer) biggestBuyer = volume;
    }
    const whaleShare = coin.totalBuySol > 0 ? biggestBuyer / coin.totalBuySol : 1;
    if (whaleShare > whaleCap) return null;

    const recent = this.windowFlow(coin, slot, RECENT_SLOTS);
    const longer = this.windowFlow(coin, slot, LONG_SLOTS);
    if (recent.buyPrints < minPrints) return null;
    const recentShare = recent.total > 0 ? recent.buySol / recent.total : 0;
    const longerShare = longer.total > 0 ? longer.buySol / longer.total : 0;
    // Buy-dominated, and accelerating: the short window must be at least as
    // buy-heavy as the longer one. A fading tape is somebody else's exit.
    if (recentShare < 0.65 || recentShare < longerShare) return null;
    const inflow = recent.buySol - recent.sellSol;
    if (inflow < minInflow) return null;

    const launchMultiple = coin.lastPrice / coin.launchPrice;
    if (launchMultiple <= 1 || launchMultiple >= maxMultiple) return null;
    if (coin.lastPrice < coin.peakPrice * (1 - peakTolerance)) return null;

    // Quality score: each term is 0..1, weighted toward flow and breadth.
    const flowTerm = clamp01((recentShare - 0.5) * 2);
    const breadthTerm = clamp01(coin.buyerVolume.size / 20);
    const depthTerm = clamp01(coin.reserveSol / 5);
    const inflowTerm = clamp01(inflow / 1.5);
    const cleanTerm = clamp01(1 - whaleShare / MAX_WHALE_SHARE);
    const extensionTerm = clamp01(
      1 - (launchMultiple - 1) / (MAX_LAUNCH_MULTIPLE - 1),
    );
    const score =
      0.25 * flowTerm +
      0.2 * breadthTerm +
      0.15 * depthTerm +
      0.15 * inflowTerm +
      0.15 * cleanTerm +
      0.1 * extensionTerm;

    // Size by quality, then shrink as equity slips under the starting stake.
    const drawdown = clamp01((STARTING_SOL - equity) / STARTING_SOL);
    const equityFactor = Math.max(0.5, 1 - 3 * drawdown);
    let target = (MIN_TARGET_SOL + (MAX_TARGET_SOL - MIN_TARGET_SOL) * score) * equityFactor;
    if (quota) target = Math.min(target, 0.08 + 0.08 * score);
    return { coin, score, targetSol: target, quota };
  }

  private entryOrders(
    state: BotState,
    slot: number,
    elapsed: number,
    touched: string[],
    alreadyQueued: OrderInput[],
  ): OrderInput[] {
    const equity = this.equitySol(state);
    if (equity <= STARTING_SOL * (1 - HALT_DRAWDOWN)) return [];
    const bend = this.looseness(elapsed, state);
    const quota = this.quotaActive(elapsed, state);
    const orders: OrderInput[] = [];
    let spendable = Number(state.freeCashLamports()) / LAMPORTS - CASH_FLOOR_SOL;
    for (const order of alreadyQueued) {
      if (order.side === 'buy') spendable -= Number(order.quote_lamports) / LAMPORTS;
    }
    let openSlots = MAX_POSITIONS - state.committedPositionCount();
    const exiting = new Set(
      alreadyQueued.filter((o) => o.side === 'sell').map((o) => o.mint),
    );

    // Top-ups for positions already held come before fresh names: finishing a
    // planned accumulation beats starting a sixth idea we cannot hold anyway.
    for (const mint of [...state.positions.keys()].sort()) {
      if (exiting.has(mint)) continue;
      const clip = this.topUpClip(state, mint, spendable);
      if (clip) {
        orders.push(clip.order);
        spendable -= clip.sol;
      }
    }

    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || exiting.has(mint)) continue;
      if (this.hasPendingBuy(state, mint)) continue;
      const coin = this.coins.get(mint);
      if (!coin) continue;
      const candidate = this.scoreCandidate(coin, slot, bend, quota, equity);
      if (candidate) candidates.push(candidate);
    }
    candidates.sort(
      (a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1),
    );

    for (const candidate of candidates) {
      if (openSlots <= 0 || orders.length >= 12) break;
      const capSol = Number(state.maxBuyLamports(candidate.coin.mint)) / LAMPORTS;
      const clipSol = Math.min(candidate.targetSol, capSol, spendable);
      if (clipSol < 0.004) continue;
      orders.push({
        side: 'buy',
        mint: candidate.coin.mint,
        quote_lamports: BigInt(Math.floor(clipSol * LAMPORTS)),
        max_slippage_bps: 1000,
      });
      spendable -= clipSol;
      openSlots -= 1;
      // Remember the plan now; fills will confirm spent/clips as they land.
      this.holdings.set(candidate.coin.mint, {
        targetSol: candidate.targetSol,
        spentSol: 0,
        clips: 0,
        firstFillPrice: 0,
        firstFillSlot: slot,
        peakMultiple: 1,
        quota: candidate.quota,
      });
    }
    return orders;
  }

  private topUpClip(
    state: BotState,
    mint: string,
    spendable: number,
  ): { order: OrderInput; sol: number } | null {
    const held = this.holdings.get(mint);
    const coin = this.coins.get(mint);
    if (!held || !coin) return null;
    if (held.clips >= MAX_CLIPS || held.spentSol >= held.targetSol) return null;
    if (this.hasPendingBuy(state, mint) || this.hasPendingSell(state, mint)) return null;
    if (coin.creatorSold || state.curves.get(mint)?.complete) return null;
    // Chasing our own entry higher than +15% turns a plan into FOMO.
    if (held.firstFillPrice > 0 && coin.lastPrice > held.firstFillPrice * (1 + MAX_ADD_PREMIUM)) {
      return null;
    }
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const clipSol = Math.min(held.targetSol - held.spentSol, capSol, spendable);
    if (clipSol < 0.004) return null;
    return {
      sol: clipSol,
      order: {
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(clipSol * LAMPORTS)),
        max_slippage_bps: 1000,
      },
    };
  }
}
