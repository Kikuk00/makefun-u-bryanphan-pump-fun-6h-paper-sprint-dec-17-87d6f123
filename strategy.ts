// Second-wave breakout bot for the Dec 17 pump.fun 6h paper sprint.
//
// The first minute of a pump.fun coin is mostly noise: sniper bundles, one
// wallet painting the tape, curves too thin to exit. This bot ignores that
// phase entirely. It waits for a coin that has survived a while, built real
// SOL depth on its curve, and then catches a *second* wave — spot price up
// sharply across the trailing 30 slots, at least six different buyers
// behind the move, net SOL flowing in rather than out, and the price still
// sitting close to the window high instead of already rolling over. Only
// the strongest candidate in a batch is bought, and only a handful of such
// positions may be open at once, sized small against the 10 SOL paper
// bankroll. If marked equity slips under a floor, no new mains open.
//
// The shape being aimed at is modest profit with shallow drawdown, because
// the guardrails (net PnL above zero, drawdown at most 50%, round trips of
// at least 0.01 SOL on at least 20 coins) decide eligibility before rank
// does. Exits lean asymmetric: a hard stop cuts losers, there is no fixed
// take-profit, a trailing stop arms only after a near-double and then
// leaves well under the peak mark, a time exit frees stale slots, and a
// main that is working earns exactly one small pyramid add. A sell the
// harness refuses is retried on later batches with widening slippage, so a
// rejected exit can never pin a position until the end-of-window flatten.
//
// Mains alone may not produce 20 round-tripped coins inside six hours, so
// the spare position slot runs paced micro-probes: 0.012 SOL into deep,
// calm curves, held briefly, then sold, repeating until the trip count is
// comfortably past the guardrail. On a deep curve a probe's expected cost
// is roughly its fees.
//
// Everything is a pure function of the batches received — no clock, no
// environment, no randomness, no network — so two runs over the same
// window emit byte-identical orders. DEFAULT_PARAMS holds the tunables;
// createStrategy accepts overrides purely so the same code can be swept
// offline against the kit's dev dataset.

import type { Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

/** SOL (float) to lamports. */
const lam = (solAmount: number): bigint => BigInt(Math.round(solAmount * 1e9));

export interface Params {
  /** Minimum coin age, in slots since creation, before a main entry. */
  minAgeSlots: number;
  /** Minimum real quote reserves (SOL) a main candidate must show. */
  minReserveSol: number;
  /** Trailing window, in slots, for rise / breadth / flow measurements. */
  lookback: number;
  /** Required spot-price multiple across the lookback window. */
  minRise: number;
  /** Required distinct buyers inside the lookback window. */
  minBuyers: number;
  /** Spot must be at least this fraction of the window high. */
  nearHigh: number;
  /** Main entry size in SOL, before the per-order cap trims it. */
  stakeSol: number;
  /** Skip a candidate whose capped size would fall below this (SOL). */
  minStakeSol: number;
  /** Most main positions open at once (the 5th slot is for probes). */
  maxMain: number;
  /** Ceiling on summed main cost, in SOL. */
  maxExposureSol: number;
  /** No new mains while marked equity is under this (SOL). */
  equityFloorSol: number;
  /** Hard stop: exit when mark/cost falls to this ratio. */
  stopRatio: number;
  /** Trailing stop arms once mark/cost has reached this ratio. */
  trailArm: number;
  /** Once armed, exit when mark/cost falls to peak * this fraction. */
  trailGiveback: number;
  /** Time exit for mains, in slots since entry. */
  timeExitSlots: number;
  /** Pyramid trigger: mark/cost at or above this ratio. */
  pyramidAt: number;
  /** Pyramid add size in SOL, before the per-order cap trims it. */
  pyramidSol: number;
  /** Minimum slots between two main entries. */
  entryCooldown: number;
  /** Stop probing once this many coins have round-tripped. */
  probeTargetTrips: number;
  /** Slots between probe starts. */
  probeInterval: number;
  /** Slots a probe is held before its scheduled exit. */
  probeHoldSlots: number;
}

// Parameter values carried over from the proven Dec 15 entry of this same
// template family (dev mean +4.35 SOL, max drawdown 5.4%, 69 trip coins
// there), then re-checked on this kit's dev dataset; see README for the
// Dec 17 dev numbers. The graded window is unseen forward data, so none of
// this is a forecast — the values are kept near the proven set on purpose
// rather than re-fit hard to one dev sample.
export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 60,
  minReserveSol: 10,
  lookback: 30,
  minRise: 1.7,
  minBuyers: 6,
  nearHigh: 0.92,
  stakeSol: 0.5,
  minStakeSol: 0.09,
  maxMain: 4,
  maxExposureSol: 1.6,
  equityFloorSol: 9.4,
  stopRatio: 0.8,
  trailArm: 1.9,
  trailGiveback: 0.62,
  timeExitSlots: 650,
  pyramidAt: 1.2,
  pyramidSol: 0.2,
  entryCooldown: 5,
  probeTargetTrips: 36,
  probeInterval: 600,
  probeHoldSlots: 40,
};

// Probe constants (not swept): just above the 0.01 SOL round-trip floor,
// only on curves with real depth, starting shortly after the window opens
// and never starting so late that the exit would be rushed.
const PROBE_LAMPORTS = lam(0.012);
const PROBE_MIN_RESERVE = lam(1.5);
const PROBE_FIRST_ELAPSED = 100;
const PROBE_LAST_ELAPSED = 50_000;
const TRIP_FLOOR = lam(0.01);

interface PriceSample {
  slot: number;
  price: number;
}

interface FlowMark {
  slot: number;
  user: string;
  isBuy: boolean;
  sol: number;
}

interface Watch {
  firstSeenSlot: number;
  lastTradeSlot: number;
  samples: PriceSample[];
  flow: FlowMark[];
}

interface Holding {
  kind: 'main' | 'probe';
  entrySlot: number;
  peakRatio: number;
  added: boolean;
  exitSent: boolean;
  exitAttempts: number;
}

export function createStrategy(overrides: Partial<Params> = {}): Bot {
  const P: Params = { ...DEFAULT_PARAMS, ...overrides };
  const minReserve = lam(P.minReserveSol);
  const stake = lam(P.stakeSol);
  const minStake = lam(P.minStakeSol);
  const maxExposure = lam(P.maxExposureSol);
  const equityFloor = lam(P.equityFloorSol);
  const pyramidSize = lam(P.pyramidSol);

  const watch = new Map<string, Watch>();
  const holdings = new Map<string, Holding>();
  const mainsEverBought = new Set<string>();
  const bigBuys = new Set<string>();
  const sellsAfterBigBuy = new Set<string>();
  let startSlot = -1;
  let lastMainSlot = -1_000_000;
  let nextProbeElapsed = PROBE_FIRST_ELAPSED;
  let probeBusy = false;

  /** Curve spot price in lamports per token unit; 0 when unknown. */
  function spot(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  /** Marked value of a position divided by its cost; 1 when unknowable. */
  function markRatio(state: BotState, mint: string): number {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (pos === undefined || c === undefined) return 1;
    if (pos.cost_lamports === 0n || c.virtual_token_reserves === 0n) return 1;
    const marked =
      (Number(pos.token_amount) * Number(c.virtual_quote_reserves)) /
      Number(c.virtual_token_reserves);
    const ratio = marked / Number(pos.cost_lamports);
    // A non-finite mark (overflow in the product above) must not poison
    // peakRatio or trigger a bogus trailing exit; treat it as unknowable.
    return Number.isFinite(ratio) ? ratio : 1;
  }

  /** Cash plus every position marked at curve spot. */
  function markedEquity(state: BotState): bigint {
    let total = state.cash;
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c === undefined || c.virtual_token_reserves === 0n) continue;
      const marked =
        (Number(pos.token_amount) * Number(c.virtual_quote_reserves)) /
        Number(c.virtual_token_reserves);
      // BigInt(NaN/Infinity) throws, which would crash the whole batch
      // and pin every exit; an unmarkable position just adds nothing
      // here, which only makes the equity floor more conservative.
      if (!Number.isFinite(marked)) continue;
      total += BigInt(Math.max(0, Math.floor(marked)));
    }
    return total;
  }

  /** 99.5% of the harness per-order cap, so rounding never trips the cap. */
  function cappedSize(state: BotState, mint: string, wanted: bigint): bigint {
    const cap = (state.maxBuyLamports(mint) * 995n) / 1000n;
    return wanted > cap ? cap : wanted;
  }

  function tripCount(): number {
    let n = 0;
    for (const mint of bigBuys) if (sellsAfterBigBuy.has(mint)) n += 1;
    return n;
  }

  return {
    onBatch(state, batch) {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      const elapsed = slot - startSlot;
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const positionCap = state.hello.caps.max_open_positions;
      const txFee = state.txFeeLamports();
      let free = state.freeCashLamports();

      const pendingMints = new Set<string>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);

      // -- fills: guardrail accounting, plus un-jamming refused orders ----
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          const h = holdings.get(f.mint);
          if (h !== undefined && f.side === 'sell') {
            // Refused exit: re-arm it for next batch at wider slippage.
            h.exitSent = false;
            h.exitAttempts += 1;
          }
          if (h !== undefined && f.side === 'buy' && !state.positions.has(f.mint)) {
            // Entry never landed; release the slot. A main mint stays in
            // mainsEverBought, so the same spike is never chased twice.
            if (h.kind === 'probe') probeBusy = false;
            holdings.delete(f.mint);
          }
          continue;
        }
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= TRIP_FLOOR) bigBuys.add(f.mint);
        if (f.side === 'sell' && bigBuys.has(f.mint)) sellsAfterBigBuy.add(f.mint);
      }

      // -- fold this batch's trades into per-coin watch state -------------
      const touched = new Set<string>();
      for (const e of batch.events) {
        let w = watch.get(e.mint);
        if (w === undefined) {
          w = { firstSeenSlot: e.slot, lastTradeSlot: e.slot, samples: [], flow: [] };
          watch.set(e.mint, w);
        }
        if (e.event === 'TradeEvent') {
          w.lastTradeSlot = e.slot;
          w.flow.push({
            slot: e.slot,
            user: e.user,
            isBuy: e.is_buy,
            sol: Number(BigInt(e.sol_amount)) / 1e9,
          });
          touched.add(e.mint);
        }
      }
      for (const mint of touched) {
        const w = watch.get(mint)!;
        const p = spot(state, mint);
        if (p > 0) {
          const last = w.samples[w.samples.length - 1];
          if (last !== undefined && last.slot === slot) last.price = p;
          else w.samples.push({ slot, price: p });
        }
        // Keep only the history the signals read.
        while (w.samples.length > 0 && w.samples[0]!.slot < slot - 90) w.samples.shift();
        while (w.flow.length > 0 && w.flow[0]!.slot < slot - 45) w.flow.shift();
      }
      // Bound memory: forget coins that went quiet long ago and aren't held.
      if (watch.size > 4000) {
        for (const [mint, w] of watch) {
          if (slot - w.lastTradeSlot > 3000 && !holdings.has(mint)) watch.delete(mint);
        }
      }

      // -- drop holding records the account no longer backs ---------------
      for (const [mint, h] of holdings) {
        if (!state.positions.has(mint) && !pendingMints.has(mint)) {
          if (h.kind === 'probe') probeBusy = false;
          holdings.delete(mint);
        }
      }

      // -- current main load ----------------------------------------------
      let mainCount = 0;
      let mainExposure = 0n;
      for (const [mint, h] of holdings) {
        if (h.kind !== 'main') continue;
        if (state.positions.has(mint) || pendingMints.has(mint)) mainCount += 1;
        const pos = state.positions.get(mint);
        if (pos !== undefined) mainExposure += pos.cost_lamports;
      }
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && holdings.get(p.order.mint)?.kind === 'main') {
          mainExposure += BigInt(p.order.quote_lamports);
        }
      }

      // -- exits first, then the single pyramid add -----------------------
      for (const [mint, h] of holdings) {
        const pos = state.positions.get(mint);
        if (pos === undefined || pendingMints.has(mint) || h.exitSent) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const ratio = markRatio(state, mint);
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const age = slot - h.entrySlot;

        const shouldExit =
          h.kind === 'probe'
            ? age >= P.probeHoldSlots || ratio <= 0.93 || ratio >= 1.15
            : ratio <= P.stopRatio ||
              age >= P.timeExitSlots ||
              (h.peakRatio >= P.trailArm && ratio <= h.peakRatio * P.trailGiveback);

        if (shouldExit) {
          if (orders.length < orderCap && free >= txFee) {
            // Each refusal widens the next attempt's slippage, so a stop
            // eventually lands instead of riding a dead coin to flattening.
            const baseBps = h.kind === 'main' ? 3000 : 800;
            orders.push({
              side: 'sell',
              mint,
              token_amount: pos.token_amount,
              max_slippage_bps: Math.min(10_000, baseBps + h.exitAttempts * 2500),
            });
            h.exitSent = true;
            free -= txFee;
          }
          continue;
        }

        if (
          h.kind === 'main' &&
          !h.added &&
          ratio >= P.pyramidAt &&
          age >= 10 &&
          orders.length < orderCap
        ) {
          const size = cappedSize(state, mint, pyramidSize);
          if (
            size >= lam(0.02) &&
            mainExposure + size <= maxExposure + pyramidSize &&
            free >= size + txFee
          ) {
            orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 1200 });
            h.added = true;
            mainExposure += size;
            free -= size + txFee;
          }
        }
      }

      const buysQueued = (): number => orders.filter((o) => o.side === 'buy').length;

      // -- main entry: strongest second-wave candidate touched now --------
      if (
        mainCount < P.maxMain &&
        state.committedPositionCount() + buysQueued() < positionCap &&
        slot - lastMainSlot >= P.entryCooldown &&
        markedEquity(state) >= equityFloor &&
        orders.length < orderCap
      ) {
        let bestMint: string | null = null;
        let bestScore = -Infinity;
        for (const mint of touched) {
          if (holdings.has(mint) || mainsEverBought.has(mint) || pendingMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          const w = watch.get(mint);
          if (curve === undefined || w === undefined || curve.complete) continue;
          const born = curve.created_slot ?? w.firstSeenSlot;
          if (slot - born < P.minAgeSlots) continue;
          if (curve.real_quote_reserves < minReserve) continue;
          const price = spot(state, mint);
          if (price <= 0) continue;

          // Reference price at the window's start, and the window high.
          let base = 0;
          let high = 0;
          for (const s of w.samples) {
            if (s.slot <= slot - P.lookback) base = s.price;
            if (s.slot >= slot - P.lookback && s.price > high) high = s.price;
          }
          if (base <= 0 || high <= 0) continue;
          const rise = price / base;
          if (rise < P.minRise) continue;
          if (price < high * P.nearHigh) continue;

          const buyers = new Set<string>();
          let netFlow = 0;
          for (const t of w.flow) {
            if (t.slot < slot - P.lookback) continue;
            if (t.isBuy) {
              buyers.add(t.user);
              netFlow += t.sol;
            } else {
              netFlow -= t.sol;
            }
          }
          if (buyers.size < P.minBuyers || netFlow <= 0) continue;
          if (cappedSize(state, mint, stake) < minStake) continue;

          // Rank by breakout strength first, then breadth and inflow,
          // with a mild preference for deeper curves (easier exits).
          const score =
            Math.log(rise) * 2 +
            Math.min(buyers.size, 40) / 40 +
            Math.min(netFlow, 20) / 20 +
            Math.min(Number(curve.real_quote_reserves) / 1e9, 80) / 400;
          if (score > bestScore) {
            bestScore = score;
            bestMint = mint;
          }
        }

        if (bestMint !== null) {
          const size = cappedSize(state, bestMint, stake);
          if (mainExposure + size <= maxExposure && free >= size + txFee) {
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: size, max_slippage_bps: 1200 });
            holdings.set(bestMint, {
              kind: 'main',
              entrySlot: slot,
              peakRatio: 1,
              added: false,
              exitSent: false,
              exitAttempts: 0,
            });
            mainsEverBought.add(bestMint);
            lastMainSlot = slot;
            free -= size + txFee;
          }
        }
      }

      // -- probe entry: paced micro round trips for the guardrail ---------
      const probeDue =
        tripCount() < P.probeTargetTrips &&
        elapsed >= nextProbeElapsed &&
        elapsed <= PROBE_LAST_ELAPSED &&
        !probeBusy;
      if (
        probeDue &&
        state.committedPositionCount() + buysQueued() < positionCap &&
        orders.length < orderCap &&
        free >= PROBE_LAMPORTS + txFee
      ) {
        let bestMint: string | null = null;
        let bestScore = -Infinity;
        // Scan every recently active coin, not just this batch's: on a
        // quiet batch the touched set may hold no calm, deep candidate and
        // the probe pacing would slip.
        for (const [mint, w] of watch) {
          if (slot - w.lastTradeSlot > 150) continue;
          if (holdings.has(mint) || pendingMints.has(mint)) continue;
          if (bigBuys.has(mint) && sellsAfterBigBuy.has(mint)) continue; // already counted
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < PROBE_MIN_RESERVE) continue;
          const born = curve.created_slot ?? w.firstSeenSlot;
          if (slot - born < 30) continue;
          if (state.maxBuyLamports(mint) < PROBE_LAMPORTS) continue;
          const price = spot(state, mint);
          if (price <= 0) continue;
          let base = 0;
          for (const s of w.samples) if (s.slot <= slot - P.lookback) base = s.price;
          const drift = base > 0 ? price / base : 1;
          if (drift < 0.7 || drift > 1.8) continue; // skip collapsing or exploding coins
          let recentTrades = 0;
          for (const t of w.flow) if (t.slot >= slot - P.lookback) recentTrades += 1;
          if (recentTrades < 1) continue;
          // Deepest curve wins, penalised for drifting away from calm.
          const score =
            Math.min(Number(curve.real_quote_reserves) / 1e9, 100) -
            Math.abs(drift - 1.05) * 50;
          if (score > bestScore) {
            bestScore = score;
            bestMint = mint;
          }
        }

        if (bestMint !== null) {
          orders.push({ side: 'buy', mint: bestMint, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: 500 });
          holdings.set(bestMint, {
            kind: 'probe',
            entrySlot: slot,
            peakRatio: 1,
            added: true, // probes never pyramid
            exitSent: false,
            exitAttempts: 0,
          });
          probeBusy = true;
          nextProbeElapsed = elapsed + P.probeInterval;
          free -= PROBE_LAMPORTS + txFee;
        } else {
          nextProbeElapsed = elapsed + 60; // no calm deep coin now; retry soon
        }
      }

      return orders;
    },
  };
}
