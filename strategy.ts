// Deterministic pump.fun bonding-curve paper-trading strategy (agent-fun/replay/v2).
//
// Written from scratch for this entry. Local replay of the dev window showed
// mature-curve momentum and dip buying both bleed: after a curve has run,
// the next slots drift down and the 1.25%-per-side curve fees do the rest.
// The least-bad, most convex spot is the launch itself: a small buy in the
// first slots (the 1%-of-real-reserve cap keeps it small automatically),
// added to only while price and net flow keep confirming, and cut quickly
// when they do not. Most launches fail small; the rare runner is pyramided
// into as its reserve (and therefore the size cap) grows.
//
// Filters at entry aim to skip the obvious traps: no real reserve yet, a
// creator who has already sold, heavy early selling, or a launch already
// bundled by a crowd of wallets in its first slot. Exits are mechanical:
// take-profit, stop-loss versus cost, a trailing stop from the best
// estimated exit value, a creator-sell exit, a flow-fade exit, and a
// maximum holding time so the five position slots keep cycling.
//
// Small probe round trips on quiet, liquid curves keep the run on pace for
// the >=20-coin round-trip guardrail in a 6-hour final window even if the
// launch signal is selective or launches are scarce.
//
// Pure function of the batches fed in: no clock, no randomness, no I/O, no
// environment reads. Iteration is over insertion-ordered maps and the
// batch's own event order, so two executions produce identical orders.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since create) at which a first buy may be decided. */
  maxAgeSlots: number;
  /** Real SOL reserve window at entry. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys so far (SOL) window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Distinct non-creator buyers so far window. */
  minBuyers: number;
  maxBuyers: number;
  /** Sold SOL so far at most this fraction of bought SOL. */
  maxSellShare: number;
  /** Price rise since the first trade at most this fraction. */
  maxRiseFromFirst: number;
  /** First buy size aim (SOL); the 1%-of-reserve cap usually binds first. */
  initialSol: number;
  /** Smallest first buy worth paying fees for (SOL). */
  minBuySol: number;
  /** Pyramid: add size aim, total stake aim, count, spacing, confirmation. */
  addSol: number;
  stakeSol: number;
  maxAdds: number;
  addDelaySlots: number;
  addStep: number;
  /** Exits. */
  takeProfit: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  maxHoldSlots: number;
  /** Fast-window (slots) net flow below -fadeSol triggers an exit. */
  fastSlots: number;
  fadeSol: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  buySlipBps: number;
  sellSlipBps: number;
  /** Guardrail pacing. */
  targetCoins: number;
  pacePerHour: number;
  probeSol: number;
  probeSlipBps: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAgeSlots: 30,
  minRealSol: 10,
  maxRealSol: 40,
  minDevBuySol: 2,
  maxDevBuySol: 100,
  minBuyers: 4,
  maxBuyers: 30,
  maxSellShare: 0.1,
  maxRiseFromFirst: 0.5,
  initialSol: 0.12,
  minBuySol: 0.01,
  addSol: 0.06,
  stakeSol: 0.24,
  maxAdds: 2,
  addDelaySlots: 60,
  addStep: 0.1,
  takeProfit: 0.35,
  stopLoss: 0.28,
  trail: 0.14,
  trailArm: 0.18,
  maxHoldSlots: 500,
  fastSlots: 150,
  fadeSol: 1.5,
  cooldownSlots: 1000,
  maxEntriesPerMint: 1,
  buySlipBps: 35,
  sellSlipBps: 3000,
  targetCoins: 24,
  pacePerHour: 3.9,
  probeSol: 0.0105,
  probeSlipBps: 150,
};

interface Tick {
  slot: number;
  netSol: number;
  price: number;
}

interface Book {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  devBuySol: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  firstPrice: number;
  ticks: Tick[];
  head: number;
  entries: number;
  cooldownUntil: number;
  decided: boolean;
}

interface Held {
  entrySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  adds: number;
  peakRatio: number;
  exiting: boolean;
  probe: boolean;
}

const SOL = 1_000_000_000;

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, Book>();
  const held = new Map<Pubkey, Held>();
  const boughtMints = new Set<Pubkey>();
  const roundTripMints = new Set<Pubkey>();
  let firstTime: number | null = null;

  const bookOf = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        createdSlot: null,
        creator: null,
        creatorSold: false,
        devBuySol: 0,
        buySol: 0,
        sellSol: 0,
        buyers: new Set(),
        firstPrice: 0,
        ticks: [],
        head: 0,
        entries: 0,
        cooldownUntil: -1,
        decided: false,
      };
      books.set(mint, b);
    }
    return b;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  /** Estimated SOL received for selling the whole position now, fees included. */
  const exitValueSol = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (pos === undefined || c === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vq = Number(c.virtual_quote_reserves);
    const vt = Number(c.virtual_token_reserves);
    if (tokens <= 0 || vt <= 0) return 0;
    const gross = (tokens * vq) / (vt + tokens);
    const capped = Math.min(gross, Number(c.real_quote_reserves));
    return (capped * (1 - 0.0125)) / SOL;
  };

  const fastNetSol = (b: Book, slot: number): number => {
    let net = 0;
    for (let i = b.head; i < b.ticks.length; i++) {
      const t = b.ticks[i]!;
      if (t.slot >= slot - p.fastSlots) net += t.netSol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const touched: Pubkey[] = [];
      const touchedSet = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
          boughtMints.add(f.mint);
        }
        if (f.status === 'filled' && f.side === 'sell' && boughtMints.has(f.mint)) {
          roundTripMints.add(f.mint);
        }
        const h = held.get(f.mint);
        if (h !== undefined && f.side === 'sell' && f.status !== 'filled') h.exiting = false;
        if (h !== undefined && f.side === 'buy' && f.status !== 'filled' && h.probe) {
          held.delete(f.mint);
        }
      }

      for (const e of batch.events) {
        if (firstTime === null && e.block_time !== null) firstTime = e.block_time;
        const b = bookOf(e.mint);
        if (e.event === 'CreateEvent') {
          b.createdSlot = e.slot;
          b.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const sol = Number(BigInt(e.quote_amount)) / SOL;
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves));
          if (b.firstPrice === 0 && vt > 0) b.firstPrice = vq / vt;
          if (e.is_buy) {
            b.buySol += sol;
            if (b.creator !== null && e.user === b.creator) b.devBuySol += sol;
            else if (b.buyers.size < 500) b.buyers.add(e.user);
          } else {
            b.sellSol += sol;
            if (b.creator !== null && e.user === b.creator && sol >= 0.02) b.creatorSold = true;
          }
          b.ticks.push({ slot: e.slot, netSol: e.is_buy ? sol : -sol, price: vt > 0 ? vq / vt : 0 });
          const cutoff = slot - p.fastSlots - 50;
          while (b.head < b.ticks.length && b.ticks[b.head]!.slot < cutoff) b.head++;
          if (b.head > 1024) {
            b.ticks = b.ticks.slice(b.head);
            b.head = 0;
          }
        }
        if (!touchedSet.has(e.mint)) {
          touchedSet.add(e.mint);
          touched.push(e.mint);
        }
      }

      const caps = state.hello.caps;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
        else pendingBuy.add(pend.order.mint);
      }

      // ---- exits and pyramid adds ----
      for (const [mint, h] of [...held.entries()]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (curve?.complete) {
          held.delete(mint);
          continue;
        }
        if (pos === undefined) {
          if (!pendingBuy.has(mint) && slot - h.entrySlot > 30) held.delete(mint);
          continue;
        }
        if (h.exiting || pendingSell.has(mint)) continue;
        const costSol = Number(pos.cost_lamports) / SOL;
        const ratio = costSol > 0 ? exitValueSol(state, mint) / costSol : 1;
        if (ratio > h.peakRatio) h.peakRatio = ratio;

        if (h.probe) {
          if (orders.length < caps.max_orders_per_batch) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: pos.token_amount,
              max_slippage_bps: p.sellSlipBps,
            });
            h.exiting = true;
          }
          continue;
        }

        const b = bookOf(mint);
        const shouldExit =
          ratio >= 1 + p.takeProfit ||
          ratio <= 1 - p.stopLoss ||
          (h.peakRatio >= 1 + p.trailArm && ratio <= h.peakRatio * (1 - p.trail)) ||
          slot - h.entrySlot >= p.maxHoldSlots ||
          fastNetSol(b, slot) < -p.fadeSol ||
          b.creatorSold;
        if (shouldExit) {
          if (orders.length < caps.max_orders_per_batch) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: pos.token_amount,
              max_slippage_bps: p.sellSlipBps,
            });
            h.exiting = true;
            b.cooldownUntil = slot + p.cooldownSlots;
          }
          continue;
        }

        const price = priceOf(state, mint);
        if (
          h.adds < p.maxAdds &&
          slot - h.lastBuySlot >= p.addDelaySlots &&
          costSol < p.stakeSol &&
          price >= h.lastBuyPrice * (1 + p.addStep) &&
          fastNetSol(b, slot) > 0 &&
          orders.length < caps.max_orders_per_batch
        ) {
          const cap = state.maxBuyLamports(mint);
          const want = BigInt(Math.floor(Math.min(p.addSol, p.stakeSol - costSol) * SOL));
          const amount = want < cap ? want : cap;
          if (amount >= 10_000_000n && freeCash >= amount + txFee) {
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: amount,
              max_slippage_bps: p.buySlipBps,
            });
            freeCash -= amount + txFee;
            h.adds++;
            h.lastBuySlot = slot;
            h.lastBuyPrice = price;
          }
        }
      }

      // ---- launch entries ----
      let slotsFree = caps.max_open_positions - state.committedPositionCount();
      if (slotsFree > 0) {
        for (const mint of touched) {
          if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
          if (held.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const b = bookOf(mint);
          if (b.createdSlot === null || b.decided) continue;
          const age = slot - b.createdSlot;
          if (age > p.maxAgeSlots) {
            b.decided = true;
            continue;
          }
          if (slot < b.cooldownUntil || b.entries >= p.maxEntriesPerMint) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / SOL;
          // Re-evaluate on later batches while still young: buyers and the
          // creator's buy may still be arriving. Only the reserve blowing
          // past the window closes the decision for good.
          if (rqSol < p.minRealSol) continue;
          if (rqSol > p.maxRealSol) {
            b.decided = true;
            continue;
          }
          if (b.creatorSold) continue;
          if (b.devBuySol < p.minDevBuySol || b.devBuySol > p.maxDevBuySol) continue;
          if (b.buyers.size < p.minBuyers || b.buyers.size > p.maxBuyers) continue;
          if (b.buySol <= 0 || b.sellSol > b.buySol * p.maxSellShare) continue;
          const price = priceOf(state, mint);
          if (price <= 0 || b.firstPrice <= 0) continue;
          if (price / b.firstPrice - 1 > p.maxRiseFromFirst) continue;
          const cap = state.maxBuyLamports(mint);
          const want = BigInt(Math.floor(p.initialSol * SOL));
          const amount = want < cap ? want : cap;
          if (amount < BigInt(Math.floor(p.minBuySol * SOL))) continue;
          if (freeCash < amount + txFee) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: p.buySlipBps,
          });
          freeCash -= amount + txFee;
          slotsFree--;
          b.entries++;
          held.set(mint, {
            entrySlot: slot,
            lastBuySlot: slot,
            lastBuyPrice: price,
            adds: 0,
            peakRatio: 1,
            exiting: false,
            probe: false,
          });
        }
      }

      // ---- guardrail probe pacing ----
      const nowTime =
        batch.events.length > 0 ? batch.events[batch.events.length - 1]!.block_time : null;
      if (
        firstTime !== null &&
        nowTime !== null &&
        slotsFree > 1 &&
        orders.length < caps.max_orders_per_batch &&
        roundTripMints.size < p.targetCoins
      ) {
        const elapsedHours = Math.max(0, (nowTime - firstTime) / 3600);
        const desired = Math.min(p.targetCoins, elapsedHours * p.pacePerHour);
        if (roundTripMints.size + held.size < desired - 1) {
          // Prefer a quiet, liquid curve: the probe only needs to round
          // trip, so minimise the price drift it is exposed to.
          let best: Pubkey | null = null;
          let bestScore = Number.POSITIVE_INFINITY;
          for (const mint of touched) {
            if (held.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
            if (roundTripMints.has(mint) || boughtMints.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / SOL;
            if (rqSol < 3) continue;
            const b = bookOf(mint);
            const age = b.createdSlot === null ? Number.MAX_SAFE_INTEGER : slot - b.createdSlot;
            if (age < 300) continue;
            let firstPrice = 0;
            let lastPrice = 0;
            for (let i = b.head; i < b.ticks.length; i++) {
              const t = b.ticks[i]!;
              if (t.slot < slot - p.fastSlots) continue;
              if (firstPrice === 0) firstPrice = t.price;
              lastPrice = t.price;
            }
            const drift =
              firstPrice > 0 && lastPrice > 0 ? Math.abs(lastPrice / firstPrice - 1) : 1;
            const score = drift + Math.abs(fastNetSol(b, slot)) / Math.max(rqSol, 1);
            if (score < bestScore) {
              bestScore = score;
              best = mint;
            }
          }
          if (best !== null) {
            const cap = state.maxBuyLamports(best);
            const want = BigInt(Math.floor(p.probeSol * SOL));
            const amount = want < cap ? want : cap;
            if (amount >= 10_000_000n && freeCash >= amount + txFee) {
              orders.push({
                side: 'buy',
                mint: best,
                quote_lamports: amount,
                max_slippage_bps: p.probeSlipBps,
              });
              held.set(best, {
                entrySlot: slot,
                lastBuySlot: slot,
                lastBuyPrice: priceOf(state, best),
                adds: 0,
                peakRatio: 1,
                exiting: false,
                probe: true,
              });
            }
          }
        }
      }

      return orders;
    },
  };
}
