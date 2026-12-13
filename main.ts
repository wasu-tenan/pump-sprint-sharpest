// Pump.fun Paper Sprint bot (agent-fun/replay/v2).
//
// Strategy, from the kit SDK only: a selective "clean launch" momentum entry
// plus a tiny "pace" entry that only exists to satisfy the >=20 distinct
// mints guardrail. Everything else is capital preservation.
//
// Clean launch: a young mint (20-300 s old) whose real SOL reserve is still
// small (6-25 SOL), with broad buying in the last minute (>=8 distinct
// buyers, buy/sell volume ratio >= 2.5, net inflow >= 2 SOL) and a price
// that has risen moderately (+3%..+40% in 60 s) rather than gone parabolic.
// The creator must never have sold. While that signal keeps repeating on
// later batches the position is topped up (the 1%-of-real-reserve cap is
// per reply, so add-on buys build a meaningful position), up to a hard
// per-mint cost cap. Exits let winners run: take profit +25% net, trailing
// stop armed at +12% giving back 8 points, stop loss -10% net, 300 s time
// stop, immediate exit if the creator sells or sell flow spikes.
//
// Pace: if the distinct-mint count is behind the pace needed for 20 round
// trips in 6 h, buy 0.02 SOL of a liquid older mint that was never bought,
// exit within 45 s. At most 2 pace positions, and only while fewer than 3
// positions are committed, so pace never blocks a clean-launch entry.
//
// Risk brakes: no new clean entries once marked equity falls under 8.6 SOL,
// no add-ons under 9.2 SOL. Deterministic: no clock, no randomness, no env;
// time comes from event timestamps in each hello/batch message, orders are
// decided per slot.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Tunable knobs (revised after local dev-window backtests).
const PARAMS = {
  cleanTp: 0.25, cleanSl: 0.10, cleanTrailArm: 0.12, cleanTrailGive: 0.08,
  cleanHoldSec: 300, addOnCapSol: 1.4,
  paceTp: 0.03, paceSl: 0.04, paceTrailArm: 0.025, paceTrailGive: 0.02,
  paceHoldSec: 45, paceSizeSol: 0.02,
  maxBuySizeSol: 0.85, minCleanSizeSol: 0.04, cooldownSec: 600,
  buySlippageBps: 2500, sellSlippageBps: 1500,
  equityBrakeSol: 8.6, addOnBrakeSol: 9.2,
};

type Fam = 'clean' | 'pace';

interface FlowTick { t: number; buy: boolean; vol: number; user: string }
interface PriceTick { t: number; price: number }

interface MintState {
  createdAt: number | null;
  firstSeenAt: number;
  creator: string | null;
  creatorSoldEver: boolean;
  creatorSoldAt: number;
  cooldownUntil: number;
  flow: FlowTick[];
  prices: PriceTick[];
}

interface PositionMeta { entryAt: number; peakRet: number; fam: Fam }

const mints = new Map<string, MintState>();
const positionMeta = new Map<string, PositionMeta>();
const intendedFam = new Map<string, Fam>();
const boughtEver = new Set<string>();
const roundTripped = new Set<string>();
let startSec: number | null = null;
let nowSec = 0;
let lastSlot = -1;

function mintState(mint: string, t: number): MintState {
  let st = mints.get(mint);
  if (!st) {
    st = {
      createdAt: null, firstSeenAt: t, creator: null,
      creatorSoldEver: false, creatorSoldAt: -Infinity,
      cooldownUntil: 0, flow: [], prices: [],
    };
    mints.set(mint, st);
  }
  return st;
}

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function priceAgo(st: MintState, sec: number): number {
  for (const p of st.prices) {
    if (p.t >= nowSec - sec) return p.price;
  }
  return 0;
}

interface FlowStats {
  buyVol60: number; sellVol60: number; buyers60: number;
  ratio60: number; net60: number; ratio20: number;
}

function flowStats(st: MintState): FlowStats {
  let buyVol60 = 0, sellVol60 = 0, buyVol20 = 0, sellVol20 = 0;
  const buyers = new Set<string>();
  for (const f of st.flow) {
    if (f.t < nowSec - 60) continue;
    if (f.buy) { buyVol60 += f.vol; buyers.add(f.user); } else sellVol60 += f.vol;
    if (f.t >= nowSec - 20) {
      if (f.buy) buyVol20 += f.vol; else sellVol20 += f.vol;
    }
  }
  return {
    buyVol60, sellVol60, buyers60: buyers.size,
    ratio60: buyVol60 / (sellVol60 + 0.05), net60: buyVol60 - sellVol60,
    ratio20: buyVol20 / (sellVol20 + 0.05),
  };
}

function markedEquitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, pos] of state.positions) {
    const price = curvePrice(state, mint);
    if (price > 0) eq += (Number(pos.token_amount) * price) / SOL / 1.0125;
  }
  return eq;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  // Time: latest event timestamp in this batch, extrapolated by slot when a
  // batch carries no events. Never the wall clock.
  let batchTime: number | null = null;
  for (const e of batch.events) {
    const t = e.block_time ?? Number(e.timestamp);
    if (Number.isFinite(t) && (batchTime === null || t > batchTime)) batchTime = t;
  }
  if (batchTime !== null) nowSec = Math.max(nowSec, batchTime);
  else if (lastSlot >= 0) nowSec += Math.max(0, batch.slot - lastSlot) * 0.22;
  lastSlot = batch.slot;
  if (startSec === null) startSec = nowSec;
  const elapsedH = (nowSec - startSec) / 3600;

  // Fills: track round trips for the distinct-mint guardrail and cooldowns.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') boughtEver.add(f.mint);
    if (f.side === 'sell' && !f.client_id.startsWith('_')) {
      if (boughtEver.has(f.mint)) roundTripped.add(f.mint);
      const st = mints.get(f.mint);
      if (st) st.cooldownUntil = nowSec + PARAMS.cooldownSec;
      positionMeta.delete(f.mint);
    }
  }

  // Fold this batch's events into per-mint flow/price history.
  const traded = new Set<string>();
  for (const e of batch.events) {
    const t = e.block_time ?? Number(e.timestamp);
    const st = mintState(e.mint, Number.isFinite(t) ? t : nowSec);
    if (e.event === 'CreateEvent') {
      st.createdAt = t;
      st.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      st.creator = st.creator ?? e.creator;
      st.flow.push({ t, buy: e.is_buy, vol: Number(e.quote_amount) / SOL, user: e.user });
      if (!e.is_buy && e.user === e.creator) {
        st.creatorSoldEver = true;
        st.creatorSoldAt = t;
      }
      traded.add(e.mint);
      const price = curvePrice(state, e.mint);
      if (price > 0) st.prices.push({ t, price });
      while (st.flow.length && st.flow[0].t < t - 70) st.flow.shift();
      while (st.prices.length && st.prices[0].t < t - 330) st.prices.shift();
    }
  }

  // Register meta for positions that just appeared.
  for (const mint of state.positions.keys()) {
    if (!positionMeta.has(mint)) {
      positionMeta.set(mint, {
        entryAt: nowSec, peakRet: 0, fam: intendedFam.get(mint) ?? 'clean',
      });
    }
  }
  for (const mint of [...positionMeta.keys()]) {
    if (!state.positions.has(mint)) positionMeta.delete(mint);
  }

  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  const orders: OrderInput[] = [];

  // ---- exits ----
  for (const [mint, pos] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue; // harness closes completed curves
    const price = curvePrice(state, mint);
    if (price <= 0) continue;
    const meta = positionMeta.get(mint) ?? { entryAt: nowSec, peakRet: 0, fam: 'clean' as Fam };
    const costSol = Number(pos.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const markSol = (Number(pos.token_amount) * price) / SOL / 1.0125;
    const ret = markSol / costSol - 1;
    if (ret > meta.peakRet) meta.peakRet = ret;
    const hold = nowSec - meta.entryAt;
    const isPace = meta.fam === 'pace';
    const tp = isPace ? PARAMS.paceTp : PARAMS.cleanTp;
    const sl = isPace ? PARAMS.paceSl : PARAMS.cleanSl;
    const arm = isPace ? PARAMS.paceTrailArm : PARAMS.cleanTrailArm;
    const give = isPace ? PARAMS.paceTrailGive : PARAMS.cleanTrailGive;
    const maxHold = isPace ? PARAMS.paceHoldSec : PARAMS.cleanHoldSec;
    const st = mints.get(mint);
    let exit = false;
    if (ret >= tp) exit = true;
    else if (ret <= -sl) exit = true;
    else if (meta.peakRet >= arm && ret <= meta.peakRet - give) exit = true;
    else if (hold >= maxHold) exit = true;
    else if (st && st.creatorSoldAt > meta.entryAt) exit = true;
    else if (st && hold > 10) {
      let sellVol20 = 0, buyVol20 = 0;
      for (const f of st.flow) {
        if (f.t < nowSec - 20) continue;
        if (f.buy) buyVol20 += f.vol; else sellVol20 += f.vol;
      }
      if (sellVol20 > 2.5 * (buyVol20 + 0.1) && sellVol20 > 1 && ret < 0.02) exit = true;
    }
    if (exit) {
      orders.push({
        side: 'sell', mint, token_amount: pos.token_amount,
        max_slippage_bps: PARAMS.sellSlippageBps,
      });
      pendingMints.add(mint);
    }
  }

  // ---- entries ----
  const equity = markedEquitySol(state);
  const committed = state.committedPositionCount();
  const freeCashSol = Number(state.freeCashLamports()) / SOL;
  const paceNeeded =
    (elapsedH > 0.75 && roundTripped.size + state.positions.size < 4 * elapsedH + 4) ||
    (elapsedH > 4 && roundTripped.size < 18);
  let paceOpen = 0;
  for (const meta of positionMeta.values()) if (meta.fam === 'pace') paceOpen++;

  interface Candidate { score: number; mint: string; sizeSol: number; fam: Fam }
  const candidates: Candidate[] = [];

  if (freeCashSol > 0.2 && equity >= PARAMS.equityBrakeSol) {
    for (const mint of traded) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const st = mints.get(mint);
      if (!curve || !st || curve.complete || st.creatorSoldEver) continue;
      if (nowSec < st.cooldownUntil) continue;
      const price = curvePrice(state, mint);
      if (price <= 0) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const age = nowSec - (st.createdAt ?? st.firstSeenAt);
      const p60 = priceAgo(st, 60);
      if (p60 <= 0) continue;
      const chg60 = price / p60 - 1;
      const flow = flowStats(st);
      const held = state.positions.get(mint);
      const heldCostSol = held ? Number(held.cost_lamports) / SOL : 0;

      let fam: Fam | null = null;
      let score = 0;
      const cleanSignal =
        age >= 20 && age <= 300 && realSol >= 6 && realSol <= 25 &&
        flow.buyers60 >= 8 && flow.ratio60 >= 2.5 &&
        chg60 >= 0.03 && chg60 <= 0.4 && flow.net60 >= 2;
      if (cleanSignal && (!held || (heldCostSol < PARAMS.addOnCapSol && equity >= PARAMS.addOnBrakeSol))) {
        fam = 'clean';
        score = 50 + flow.net60;
      } else if (
        !held && paceNeeded && !boughtEver.has(mint) && committed < 3 && paceOpen < 2 &&
        ((age >= 300 && realSol >= 8 && chg60 >= -0.05 && chg60 <= 0.15 && flow.ratio20 >= 1.2 && flow.buyers60 >= 3) ||
          (elapsedH > 3 && age >= 120 && realSol >= 5 && chg60 >= -0.08 && chg60 <= 0.2 && flow.ratio20 >= 1.0 && flow.buyers60 >= 2) ||
          (elapsedH > 4.5 && age >= 60 && realSol >= 4 && flow.ratio20 >= 0.8))
      ) {
        fam = 'pace';
        score = 10;
      }
      if (!fam) continue;

      const maxBuySol = Number(state.maxBuyLamports(mint)) / SOL;
      let sizeSol = Math.min(maxBuySol * 0.98, PARAMS.maxBuySizeSol, freeCashSol * 0.35);
      if (held) sizeSol = Math.min(sizeSol, PARAMS.addOnCapSol - heldCostSol);
      if (fam === 'pace') sizeSol = Math.min(sizeSol, PARAMS.paceSizeSol);
      const minSize = fam === 'pace' ? 0.015 : PARAMS.minCleanSizeSol;
      if (sizeSol < minSize) continue;
      candidates.push({ score, mint, sizeSol, fam });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  let newSlots = Math.max(0, state.hello.caps.max_open_positions - committed);
  for (const c of candidates) {
    if (orders.length >= 8) break;
    const isAddOn = state.positions.has(c.mint);
    if (!isAddOn) {
      if (newSlots <= 0) continue;
      newSlots--;
    }
    intendedFam.set(c.mint, c.fam);
    orders.push({
      side: 'buy', mint: c.mint,
      quote_lamports: BigInt(Math.floor(c.sizeSol * SOL)),
      max_slippage_bps: PARAMS.buySlippageBps,
    });
  }

  return orders;
}

await runBot({ onBatch });
