// Local replay simulator for offline parameter comparison only; the bot
// never imports this file. It re-implements the documented market model:
// batches grouped by slot, orders decided on slot s fill at s + latency
// against the curve reserves then known, constant-product pricing with
// protocol+creator fees, a per-order tx fee, a 1%-of-real-reserve buy cap,
// at most 5 open positions, force-close on completion and at end of data,
// and the bot's own fills shifting the reserves it later trades against.
// Failed-tx draws are omitted (2% of orders paying only the tx fee); the
// official `grade-local` run is the ground truth checked before shipping.

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import {
  BotState,
  type Batch,
  type Fill,
  type Hello,
  type Order,
} from '../vendor/makefun-bot.ts';

export interface Dataset {
  batches: { slot: number; events: any[] }[];
  endSlot: number;
  events: number;
}

export function loadDataset(kitDir: string): Dataset {
  const manifest = JSON.parse(readFileSync(`${kitDir}/dataset/manifest.json`, 'utf8'));
  const paths: string[] = (manifest.files as any[]).map((f) => String(f.path));
  const excluded = new Set<string>(
    (manifest.excluded_mints ?? []).map((x: any) => (typeof x === 'string' ? x : x.mint)),
  );
  const batches: { slot: number; events: any[] }[] = [];
  let events = 0;
  for (const rel of paths) {
    const text = gunzipSync(readFileSync(`${kitDir}/dataset/${rel}`)).toString('utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      const e = JSON.parse(line);
      if (excluded.has(e.mint)) continue;
      events++;
      const tail = batches[batches.length - 1];
      if (tail && tail.slot === e.slot) tail.events.push(e);
      else batches.push({ slot: e.slot, events: [e] });
    }
  }
  return { batches, endSlot: manifest.window?.end_slot ?? batches[batches.length - 1]!.slot, events };
}

/** Sub-window of a dataset by block_time, for train/validation splits. */
export function sliceDataset(ds: Dataset, fromTime: number, toTime: number): Dataset {
  const batches = ds.batches.filter((b) => {
    const t = b.events[0]?.block_time;
    return typeof t === 'number' && t >= fromTime && t < toTime;
  });
  return {
    batches,
    endSlot: batches.length ? batches[batches.length - 1]!.slot : 0,
    events: batches.reduce((n, b) => n + b.events.length, 0),
  };
}

export function makeHello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '1',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: {
      max_open_positions: 5,
      max_order_bps_of_real_reserve: 100,
      max_orders_per_batch: 16,
      shorts: false,
      leverage: false,
    },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

interface Reserves {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}

const BPS = 10_000n;
const feeOf = (amount: bigint, bps: bigint) => (amount * bps + BPS - 1n) / BPS;

function quoteBuy(spend: bigint, s: Reserves, protoBps: bigint, creatorBps: bigint) {
  const net = (spend * BPS) / (BPS + protoBps + creatorBps);
  const paid = net + feeOf(net, protoBps) + feeOf(net, creatorBps);
  const q = paid > spend ? net - (paid - spend) : net;
  const tokens = q <= 1n ? 0n : ((q - 1n) * s.vt) / (s.vq + q - 1n);
  if (tokens > s.rt) {
    if (s.rt === 0n) return { q: 0n, tokens: 0n, paid: 0n };
    const qq = (s.rt * s.vq) / (s.vt - s.rt) + 1n;
    return { q: qq, tokens: s.rt, paid: qq + feeOf(qq, protoBps) + feeOf(qq, creatorBps) };
  }
  return { q, tokens, paid: q + feeOf(q, protoBps) + feeOf(q, creatorBps) };
}

function quoteSell(tokens: bigint, s: Reserves, protoBps: bigint, creatorBps: bigint) {
  const q = (tokens * s.vq) / (s.vt + tokens);
  return { q, proceeds: q - feeOf(q, protoBps) - feeOf(q, creatorBps) };
}

export interface SimResult {
  netPnlSol: number;
  fills: number;
  coins: number;
  roundTripCoins: number;
  rejected: number;
  rejectReasons: Record<string, number>;
  maxDrawdown: number;
  perMintSol: Map<string, number>;
}

export function simulate(
  ds: Dataset,
  bot: { onBatch: (state: BotState, batch: Batch) => any },
): SimResult {
  const hello = makeHello();
  const txFee = 105_000n;
  const curves = new Map<string, Reserves & { complete: boolean; protoBps: bigint; creatorBps: bigint }>();
  const offset = new Map<string, { quote: bigint; tokens: bigint }>();
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  const bought = new Set<string>();
  const roundTrips = new Set<string>();
  const perMint = new Map<string, bigint>();
  let cash = 10_000_000_000n;
  let fills = 0;
  let rejected = 0;
  const rejectReasons: Record<string, number> = {};
  let seq = 0;
  let peak = cash;
  let maxDd = 0;

  const flow = (mint: string, d: bigint) => perMint.set(mint, (perMint.get(mint) ?? 0n) + d);
  const reservesOf = (mint: string): Reserves => {
    const c = curves.get(mint)!;
    const off = offset.get(mint) ?? { quote: 0n, tokens: 0n };
    // Scale the own-trade offset down if the recorded curve has since
    // drained below what our fills imply (other traders sold after us).
    let num = 1n;
    let den = 1n;
    if (off.tokens > c.rt && off.tokens > 0n) {
      num = c.rt;
      den = off.tokens;
    }
    if (off.quote < 0n && c.rq * den < num * -off.quote) {
      num = c.rq;
      den = -off.quote;
    }
    const scale = (x: bigint) => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
    const q = scale(off.quote);
    const t = scale(off.tokens);
    return { vq: c.vq + q, rq: c.rq + q, vt: c.vt - t, rt: c.rt - t };
  };

  interface Pending {
    order: Order;
    seq: number;
    decidedSlot: number;
    fillSlot: number;
    decision: Reserves | null;
  }
  const pending: Pending[] = [];
  let undelivered: Fill[] = [];
  let closeCounter = 0;

  const pushFill = (
    clientId: string,
    mint: string,
    side: 'buy' | 'sell',
    status: Fill['status'],
    reason: Fill['reason'],
    decidedSlot: number,
    slot: number,
    quote: bigint,
    tokens: bigint,
  ) => {
    if (status === 'filled') fills++;
    if (status === 'rejected') {
      rejected++;
      const key = reason ?? 'unknown';
      rejectReasons[key] = (rejectReasons[key] ?? 0) + 1;
    }
    undelivered.push({
      client_id: clientId,
      mint,
      side,
      status,
      reason,
      decided_slot: decidedSlot,
      slot,
      quote_lamports: quote.toString(),
      token_amount: tokens.toString(),
      fee_lamports: '0',
      tx_fee_lamports: status === 'rejected' ? '0' : txFee.toString(),
      fee_fallback: false,
    });
  };

  const spentThisSeq = new Map<string, bigint>();
  let spentSeq = -1;

  const resolve = (p: Pending) => {
    const mint = p.order.mint;
    const curve = curves.get(mint);
    if (curve === undefined) {
      pushFill(p.order.client_id, mint, p.order.side, 'rejected', 'not_in_universe', p.decidedSlot, p.fillSlot, 0n, 0n);
      return;
    }
    if (curve.complete) {
      pushFill(p.order.client_id, mint, p.order.side, 'rejected', 'token_complete', p.decidedSlot, p.fillSlot, 0n, 0n);
      return;
    }
    const s = reservesOf(mint);
    const slip = BigInt(p.order.max_slippage_bps);
    if (p.order.side === 'sell') {
      const pos = positions.get(mint);
      const t = BigInt(p.order.token_amount);
      if (pos === undefined || pos.tokens < t) {
        pushFill(p.order.client_id, mint, 'sell', 'rejected', 'insufficient_tokens', p.decidedSlot, p.fillSlot, 0n, 0n);
        return;
      }
      const sq = quoteSell(t, s, curve.protoBps, curve.creatorBps);
      if (sq.q > s.rq) {
        pushFill(p.order.client_id, mint, 'sell', 'rejected', 'max_order_size', p.decidedSlot, p.fillSlot, 0n, 0n);
        return;
      }
      const expected = quoteSell(t, p.decision!, curve.protoBps, curve.creatorBps).proceeds;
      if (sq.proceeds * BPS < expected * (BPS - slip)) {
        pushFill(p.order.client_id, mint, 'sell', 'rejected', 'max_slippage', p.decidedSlot, p.fillSlot, 0n, 0n);
        return;
      }
      cash += sq.proceeds - txFee;
      flow(mint, sq.proceeds - txFee);
      const removed = pos.tokens === t ? pos.cost : (pos.cost * t) / pos.tokens;
      pos.tokens -= t;
      pos.cost -= removed;
      const off = offset.get(mint) ?? { quote: 0n, tokens: 0n };
      off.quote -= sq.q;
      off.tokens -= t;
      offset.set(mint, off);
      if (pos.tokens === 0n) positions.delete(mint);
      if (bought.has(mint)) roundTrips.add(mint);
      pushFill(p.order.client_id, mint, 'sell', 'filled', null, p.decidedSlot, p.fillSlot, sq.proceeds, t);
      return;
    }
    const spend = BigInt(p.order.quote_lamports);
    const heldPos = positions.get(mint);
    if ((heldPos === undefined || heldPos.tokens === 0n) && positions.size >= 5) {
      pushFill(p.order.client_id, mint, 'buy', 'rejected', 'max_open_positions', p.decidedSlot, p.fillSlot, 0n, 0n);
      return;
    }
    if (spentSeq !== p.seq) {
      spentSeq = p.seq;
      spentThisSeq.clear();
    }
    const total = (spentThisSeq.get(mint) ?? 0n) + spend;
    if (total * BPS > p.decision!.rq * 100n) {
      pushFill(p.order.client_id, mint, 'buy', 'rejected', 'max_order_size', p.decidedSlot, p.fillSlot, 0n, 0n);
      return;
    }
    spentThisSeq.set(mint, total);
    const bq = quoteBuy(spend, s, curve.protoBps, curve.creatorBps);
    if (bq.tokens === 0n) {
      pushFill(p.order.client_id, mint, 'buy', 'rejected', 'zero_amount', p.decidedSlot, p.fillSlot, 0n, 0n);
      return;
    }
    const expected = quoteBuy(spend, p.decision!, curve.protoBps, curve.creatorBps).tokens;
    if (bq.tokens * BPS < expected * (BPS - slip)) {
      pushFill(p.order.client_id, mint, 'buy', 'rejected', 'max_slippage', p.decidedSlot, p.fillSlot, 0n, 0n);
      return;
    }
    if (cash < bq.paid + txFee) {
      pushFill(p.order.client_id, mint, 'buy', 'rejected', 'insufficient_cash', p.decidedSlot, p.fillSlot, 0n, 0n);
      return;
    }
    cash -= bq.paid + txFee;
    flow(mint, -(bq.paid + txFee));
    const pos = heldPos ?? { tokens: 0n, cost: 0n };
    pos.tokens += bq.tokens;
    pos.cost += bq.paid;
    positions.set(mint, pos);
    const off = offset.get(mint) ?? { quote: 0n, tokens: 0n };
    off.quote += bq.q;
    off.tokens += bq.tokens;
    offset.set(mint, off);
    if (bq.paid >= 10_000_000n) bought.add(mint);
    pushFill(p.order.client_id, mint, 'buy', 'filled', null, p.decidedSlot, p.fillSlot, bq.paid, bq.tokens);
  };

  const forceClose = (mint: string, kind: string, slot: number) => {
    const pos = positions.get(mint);
    if (pos === undefined) return;
    const curve = curves.get(mint)!;
    const s = reservesOf(mint);
    const sq = quoteSell(pos.tokens, s, curve.protoBps, curve.creatorBps);
    const q = sq.q > s.rq ? s.rq : sq.q;
    const proceeds = q - feeOf(q, curve.protoBps) - feeOf(q, curve.creatorBps);
    const abandon = proceeds - txFee <= 0n;
    if (!abandon) {
      cash += proceeds - txFee;
      flow(mint, proceeds - txFee);
      if (bought.has(mint)) roundTrips.add(mint);
    }
    pushFill(
      `_${abandon ? 'writeoff' : kind}_${closeCounter++}`,
      mint,
      'sell',
      'filled',
      null,
      slot,
      slot,
      abandon ? 0n : proceeds,
      pos.tokens,
    );
    positions.delete(mint);
  };

  const state = new BotState(hello);
  for (const b of ds.batches) {
    while (pending.length > 0 && pending[0]!.fillSlot < b.slot) resolve(pending.shift()!);
    const completed: string[] = [];
    for (const e of b.events) {
      if (e.event === 'CreateEvent') {
        curves.set(e.mint, {
          vq: BigInt(e.virtual_quote_reserves),
          vt: BigInt(e.virtual_token_reserves),
          rq: 0n,
          rt: BigInt(e.real_token_reserves),
          complete: false,
          protoBps: 95n,
          creatorBps: 30n,
        });
      } else if (e.event === 'TradeEvent') {
        let c = curves.get(e.mint);
        if (c === undefined) {
          // Mint first seen through a trade (window slice / pre-existing).
          c = {
            vq: 0n, vt: 0n, rq: 0n, rt: 0n,
            complete: false, protoBps: 95n, creatorBps: 30n,
          };
          curves.set(e.mint, c);
        }
        c.vq = BigInt(e.virtual_quote_reserves);
        c.vt = BigInt(e.virtual_token_reserves);
        c.rq = BigInt(e.real_quote_reserves);
        c.rt = BigInt(e.real_token_reserves);
        if (BigInt(e.fee_basis_points) > 0n) {
          c.protoBps = BigInt(e.fee_basis_points);
          c.creatorBps = BigInt(e.creator_fee_basis_points);
        }
      } else if (e.event === 'CompleteEvent') {
        const c = curves.get(e.mint);
        if (c !== undefined) c.complete = true;
        completed.push(e.mint);
      }
    }
    for (const mint of completed) forceClose(mint, 'complete', b.slot);
    while (pending.length > 0 && pending[0]!.fillSlot === b.slot) resolve(pending.shift()!);

    const marks = [...positions.keys()].sort().map((mint) => {
      const s = reservesOf(mint);
      return {
        mint,
        slot: b.slot,
        virtual_token_reserves: s.vt.toString(),
        virtual_quote_reserves: s.vq.toString(),
        real_token_reserves: s.rt.toString(),
        real_quote_reserves: s.rq.toString(),
      };
    });
    const batch: Batch = {
      type: 'batch',
      seq,
      slot: b.slot,
      events: b.events,
      marks,
      fills: undelivered,
      account: {
        cash_lamports: cash.toString(),
        positions: [...positions.entries()]
          .sort(([a], [c]) => (a < c ? -1 : 1))
          .map(([mint, p]) => ({
            mint,
            token_amount: p.tokens.toString(),
            cost_lamports: p.cost.toString(),
          })),
      },
    };
    undelivered = [];

    // Equity / drawdown estimate at decision time.
    let equity = cash;
    for (const [mint, pos] of positions) {
      const curve = curves.get(mint)!;
      const s = reservesOf(mint);
      const sq = quoteSell(pos.tokens, s, curve.protoBps, curve.creatorBps);
      const q = sq.q > s.rq ? s.rq : sq.q;
      const proceeds = q - feeOf(q, curve.protoBps) - feeOf(q, curve.creatorBps);
      if (proceeds > txFee) equity += proceeds - txFee;
    }
    if (equity > peak) peak = equity;
    const dd = Number(peak - equity) / Number(peak);
    if (dd > maxDd) maxDd = dd;

    state.applyBatch(batch);
    const orders = state.toOrders(bot.onBatch(state, batch));
    state.recordOrders(orders);
    for (const order of orders) {
      pending.push({
        order,
        seq,
        decidedSlot: b.slot,
        fillSlot: b.slot + hello.latency_slots,
        decision: curves.has(order.mint) ? reservesOf(order.mint) : null,
      });
    }
    seq++;
  }
  while (pending.length > 0) {
    const p = pending.shift()!;
    if (p.fillSlot > ds.endSlot) {
      pushFill(p.order.client_id, p.order.mint, p.order.side, 'rejected', 'after_end', p.decidedSlot, p.fillSlot, 0n, 0n);
    } else resolve(p);
  }
  for (const mint of [...positions.keys()].sort()) forceClose(mint, 'flatten', ds.endSlot);

  return {
    netPnlSol: Number(cash - 10_000_000_000n) / 1e9,
    fills,
    coins: bought.size,
    roundTripCoins: roundTrips.size,
    rejected,
    rejectReasons,
    maxDrawdown: maxDd,
    perMintSol: new Map([...perMint.entries()].map(([k, v]) => [k, Number(v) / 1e9])),
  };
}
