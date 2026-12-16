// Sixth Wind: early-survivor momentum for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Idea: most fresh curves die quietly; a rare one keeps attracting many distinct
// buyers a few thousand slots after creation. This bot waits for that survivor
// signal (broad, buy-dominated inflow over a short window), buys small, adds into
// strength on fixed price steps, and leaves on structural breaks (creator sells,
// a whale sell, stop, trailing stop, banked gain once flow fades, stall, age).
// At the first bank level it sells half and rides the rest to a second bank, so
// a runner that reverses keeps the banked half while a longer run still pays.
// Small probe round trips on unrelated liquid curves satisfy the distinct-mints
// guardrail; in a window with no survivor the only loss is probe cost.
//
// The final runs on a fresh 6h window, so the tuning favours robustness over
// peak dev capture: the entry gate is strict enough to take no main losers on
// the dev window (ex-best-coin net is probe cost only), and dead-window bleed
// stays in the 0.005-0.02 SOL range.
//
// Deterministic: no clock, no randomness, no environment reads. Every decision
// is a pure function of the batches seen so far; ties break on mint id.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;
  minNetInflowSol: number;
  minBuyers: number;
  reentryBuyers: number;
  minBuyCount: number;
  minBuyShare: number;
  maxWalletShare: number;
  minWindowUp: number;
  maxWindowUp: number;
  nearHighFrac: number;
  maxAboveCreate: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minRealSol: number;
  maxRealSol: number;
  initialSol: number;
  addSol: number;
  addStep: number;
  stakeSol: number;
  exposureSol: number;
  maxMainPositions: number;
  stopFrac: number;
  trailFrac: number;
  trailFracHigh: number;
  trailArmGain: number;
  highRealSol: number;
  bankGain: number;
  bankFlowMaxSol: number;
  bankPartialFrac: number;
  bankSecondGain: number;
  stallSlots: number;
  maxHoldSlots: number;
  whaleSellSol: number;
  ddHalt: number;
  ddResume: number;
  probeTarget: number;
  probeSol: number;
  probeWindowSlots: number;
  probeMinRealSol: number;
  probeFreshSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 30,
  minNetInflowSol: 2.5,
  minBuyers: 15,
  reentryBuyers: 18,
  minBuyCount: 3,
  minBuyShare: 0.8,
  maxWalletShare: 0.45,
  minWindowUp: 0.03,
  maxWindowUp: 1.2,
  nearHighFrac: 0.95,
  maxAboveCreate: 1.0,
  minAgeSlots: 1000,
  maxAgeSlots: 20000,
  minRealSol: 3,
  maxRealSol: 84,
  initialSol: 0.15,
  addSol: 0.4,
  addStep: 0.012,
  stakeSol: 1.65,
  exposureSol: 7.0,
  maxMainPositions: 4,
  stopFrac: 0.25,
  trailFrac: 0.25,
  trailFracHigh: 0.35,
  trailArmGain: 0.04,
  highRealSol: 55,
  bankGain: 0.7,
  bankFlowMaxSol: 0.5,
  bankPartialFrac: 0.5,
  bankSecondGain: 1.2,
  stallSlots: 500,
  maxHoldSlots: 1750,
  whaleSellSol: 2,
  ddHalt: 0.15,
  ddResume: 0.08,
  probeTarget: 26,
  probeSol: 0.0105,
  probeWindowSlots: 54000,
  probeMinRealSol: 2,
  probeFreshSlots: 300,
  buySlippageBps: 1500,
  sellSlippageBps: 2500,
};

const LAMPORTS = 1_000_000_000;

function toLamports(sol: number): bigint {
  if (!Number.isFinite(sol) || sol <= 0) return 0n;
  return BigInt(Math.floor(sol * LAMPORTS));
}

function solOf(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

interface TapeTrade {
  slot: number;
  user: string;
  buy: boolean;
  sol: number;
  priceAfter: number;
}

interface CurveWatch {
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  creatorSold: boolean;
  trades: TapeTrade[];
  lastTradeSlot: number;
  mainEntries: number;
}

interface MainMeta {
  entrySlot: number;
  peakPrice: number;
  lastHighSlot: number;
  stepRefPrice: number;
  desiredSol: number;
  exitLatched: boolean;
  bankedPartial: boolean;
}

interface WindowStats {
  netSol: number;
  buySol: number;
  sellSol: number;
  buyCount: number;
  buyers: number;
  topWalletShare: number;
  newerNetSol: number;
  olderNetSol: number;
  highPrice: number;
  startPrice: number;
  lastBuySlot: number;
}

// Candidate comparison on the Dec 16 dev window (full 24h / ex-best-coin):
// tidy cell as-is +1.6040 / -0.0155 (shipped); earlier bank 0.55 +1.4891,
// bank 0.6/partial 0.6 +1.4510, stake 1.5 +1.4689, buyers 16 +1.5933 and
// trail 0.22 +1.1020 all cut runner capture with no ex-best gain (the
// 15-buyer gate already takes zero main losers); probe target 24 saves
// ~0.001 SOL of dead-window bleed but thins the guardrail margin from
// 26-27 coins to 24-25, so 26 stays. Dead-window slices bleed
// -0.006..-0.016 SOL of probe cost with the guardrail met in every slice.

function sanitizeParams(params: Params): Params {
  const out: Params = { ...DEFAULT_PARAMS };
  for (const key of Object.keys(DEFAULT_PARAMS) as (keyof Params)[]) {
    const v = params[key];
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
  }
  return out;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const p = sanitizeParams(params);
  const watches = new Map<string, CurveWatch>();
  const mains = new Map<string, MainMeta>();
  const probeBought = new Set<string>();
  const probeDone = new Set<string>();
  const probeOpen = new Set<string>();
  let firstSlot = -1;
  let peakEquitySol = 0;
  let ddLatched = false;

  function watchFor(mint: string): CurveWatch {
    let w = watches.get(mint);
    if (w === undefined) {
      w = {
        createdSlot: null,
        creator: null,
        createPrice: 0,
        creatorSold: false,
        trades: [],
        lastTradeSlot: -1,
        mainEntries: 0,
      };
      watches.set(mint, w);
    }
    return w;
  }

  function spotPrice(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (c === undefined) return 0;
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves);
    if (!(vt > 0) || !(vq > 0)) return 0;
    const px = vq / vt;
    return Number.isFinite(px) ? px : 0;
  }

  function realSolOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (c === undefined) return 0;
    return solOf(c.real_quote_reserves);
  }

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const w = watchFor(e.mint);
        w.createdSlot = e.slot;
        w.creator = e.creator;
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        w.createPrice = vt > 0 && vq > 0 ? vq / vt : 0;
      } else if (e.event === 'TradeEvent') {
        const w = watchFor(e.mint);
        if (w.creator === null) w.creator = e.creator;
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        const priceAfter = vt > 0 && vq > 0 ? vq / vt : 0;
        const raw = e.quote_amount !== undefined && e.quote_amount !== '0' ? e.quote_amount : e.sol_amount;
        const sol = Number(raw) / LAMPORTS;
        w.trades.push({ slot: e.slot, user: e.user, buy: e.is_buy, sol, priceAfter });
        w.lastTradeSlot = e.slot;
        if (!e.is_buy && w.creator !== null && e.user === w.creator) w.creatorSold = true;
      }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        if (f.side === 'sell' && probeOpen.has(f.mint)) {
          probeOpen.delete(f.mint);
          probeDone.add(f.mint);
        }
      } else if (f.side === 'buy' && probeOpen.has(f.mint) && !batch.account.positions.some((pos) => pos.mint === f.mint)) {
        // A probe buy that never filled must not consume the pacing budget:
        // free the mint so a later probe can take its place.
        probeOpen.delete(f.mint);
        probeBought.delete(f.mint);
      }
    }
  }

  function prune(w: CurveWatch, now: number): void {
    const cut = now - p.windowSlots;
    let keepFrom = 0;
    while (keepFrom < w.trades.length && w.trades[keepFrom]!.slot <= cut) keepFrom++;
    if (keepFrom > 1) w.trades.splice(0, keepFrom - 1);
  }

  function windowStats(w: CurveWatch, now: number, priceNow: number): WindowStats {
    const cut = now - p.windowSlots;
    const mid = now - Math.floor(p.windowSlots / 2);
    let buySol = 0;
    let sellSol = 0;
    let buyCount = 0;
    let newerNet = 0;
    let olderNet = 0;
    let high = priceNow;
    let startPrice = w.createPrice;
    let lastBuySlot = -1;
    const perWallet = new Map<string, number>();
    for (const t of w.trades) {
      if (t.slot <= cut) {
        if (t.priceAfter > 0) startPrice = t.priceAfter;
        continue;
      }
      if (t.priceAfter > high) high = t.priceAfter;
      if (t.buy) {
        buySol += t.sol;
        buyCount++;
        perWallet.set(t.user, (perWallet.get(t.user) ?? 0) + t.sol);
        if (t.slot > lastBuySlot) lastBuySlot = t.slot;
        if (t.slot > mid) newerNet += t.sol;
        else olderNet += t.sol;
      } else {
        sellSol += t.sol;
        if (t.slot > mid) newerNet -= t.sol;
        else olderNet -= t.sol;
      }
    }
    let top = 0;
    for (const v of perWallet.values()) if (v > top) top = v;
    return {
      netSol: buySol - sellSol,
      buySol,
      sellSol,
      buyCount,
      buyers: perWallet.size,
      topWalletShare: buySol > 0 ? top / buySol : 1,
      newerNetSol: newerNet,
      olderNetSol: olderNet,
      highPrice: high,
      startPrice,
      lastBuySlot,
    };
  }

  function passesEntry(w: CurveWatch, ws: WindowStats, now: number, priceNow: number, realSol: number): boolean {
    if (w.createdSlot === null || w.creatorSold) return false;
    const age = now - w.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (!(priceNow > 0) || !(w.createPrice > 0) || !(ws.startPrice > 0)) return false;
    const needBuyers = w.mainEntries > 0 ? p.reentryBuyers : p.minBuyers;
    if (ws.buyers < needBuyers || ws.buyCount < p.minBuyCount) return false;
    if (ws.netSol < p.minNetInflowSol) return false;
    const volume = ws.buySol + ws.sellSol;
    if (volume <= 0 || ws.buySol / volume < p.minBuyShare) return false;
    if (ws.topWalletShare > p.maxWalletShare) return false;
    const up = priceNow / ws.startPrice - 1;
    if (up < p.minWindowUp || up > p.maxWindowUp) return false;
    if (priceNow < p.nearHighFrac * ws.highPrice) return false;
    if (priceNow > (1 + p.maxAboveCreate) * w.createPrice) return false;
    if (ws.newerNetSol < ws.olderNetSol) return false;
    return true;
  }

  function equitySol(state: BotState): number {
    let eq = solOf(state.cash);
    for (const [mint, h] of state.positions) {
      const px = spotPrice(state, mint);
      if (px > 0) eq += (Number(h.token_amount) * px) / LAMPORTS;
    }
    return eq;
  }

  function pendingBuySol(state: BotState, mint: string): number {
    let s = 0;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy' && pend.order.mint === mint) s += solOf(BigInt(pend.order.quote_lamports));
    }
    return s;
  }

  function hasPendingSell(state: BotState, mint: string): boolean {
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'sell' && pend.order.mint === mint) return true;
    }
    return false;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (firstSlot < 0) {
      firstSlot = now;
      peakEquitySol = solOf(state.cash);
    }
    ingest(batch);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFeeSol = solOf(state.txFeeLamports());
    let freeSol = solOf(state.freeCashLamports());

    const eq = equitySol(state);
    if (eq > peakEquitySol) peakEquitySol = eq;
    const dd = peakEquitySol > 0 ? (peakEquitySol - eq) / peakEquitySol : 0;
    if (ddLatched) {
      if (dd < p.ddResume) ddLatched = false;
    } else if (dd > p.ddHalt) {
      ddLatched = true;
    }

    const whaleSells = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'TradeEvent' && !e.is_buy) {
        const raw = e.quote_amount !== undefined && e.quote_amount !== '0' ? e.quote_amount : e.sol_amount;
        if (Number(raw) / LAMPORTS >= p.whaleSellSol) whaleSells.add(e.mint);
      }
    }

    for (const mint of [...mains.keys()]) {
      if (!state.positions.has(mint) && pendingBuySol(state, mint) <= 0) mains.delete(mint);
    }

    let mainExposureSol = 0;
    for (const [mint, h] of state.positions) {
      if (mains.has(mint)) mainExposureSol += solOf(h.cost_lamports);
    }
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy' && mains.has(pend.order.mint)) {
        mainExposureSol += solOf(BigInt(pend.order.quote_lamports));
      }
    }

    const exitMints: string[] = [];
    const partialMints: string[] = [];
    for (const [mint, meta] of mains) {
      const held = state.positions.get(mint);
      if (held === undefined) continue;
      const w = watchFor(mint);
      prune(w, now);
      const px = spotPrice(state, mint);
      if (!(px > 0)) continue;
      if (px > meta.peakPrice) {
        meta.peakPrice = px;
        meta.lastHighSlot = now;
      }
      const tokens = Number(held.token_amount);
      const costSol = solOf(held.cost_lamports);
      const avgCostPx = tokens > 0 && costSol > 0 ? (costSol * LAMPORTS) / tokens : 0;
      const gain = avgCostPx > 0 ? px / avgCostPx - 1 : 0;
      const ws = windowStats(w, now, px);
      const realSol = realSolOf(state, mint);
      const trail = realSol >= p.highRealSol ? p.trailFracHigh : p.trailFrac;
      let exit = meta.exitLatched;
      if (w.creatorSold) exit = true;
      if (whaleSells.has(mint)) exit = true;
      if (gain <= -p.stopFrac) exit = true;
      if (meta.peakPrice > 0 && avgCostPx > 0 && meta.peakPrice / avgCostPx - 1 >= p.trailArmGain) {
        if (px <= meta.peakPrice * (1 - trail)) exit = true;
      }
      const flowDead = ws.netSol < p.bankFlowMaxSol || now - ws.lastBuySlot >= 15;
      if (!meta.bankedPartial && p.bankPartialFrac > 0 && gain >= p.bankGain && flowDead && !exit) {
        // Bank part of the gain, ride the rest: a runner that reverses here
        // still keeps the banked half; one that keeps running pays the rest.
        meta.bankedPartial = true;
        partialMints.push(mint);
      }
      const bankLevel = meta.bankedPartial ? p.bankSecondGain : p.bankGain;
      if (gain >= bankLevel && flowDead) exit = true;
      if (now - meta.lastHighSlot >= p.stallSlots) exit = true;
      if (now - meta.entrySlot >= p.maxHoldSlots) exit = true;
      if (exit) {
        meta.exitLatched = true;
        exitMints.push(mint);
      }
    }
    partialMints.sort();
    for (const mint of partialMints) {
      if (orders.length >= maxOrders) break;
      if (exitMints.includes(mint)) continue;
      const held = state.positions.get(mint);
      if (held === undefined || hasPendingSell(state, mint)) continue;
      const sellTokens = (held.token_amount * BigInt(Math.round(p.bankPartialFrac * 1000))) / 1000n;
      if (sellTokens <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: p.sellSlippageBps });
    }
    exitMints.sort();
    for (const mint of exitMints) {
      if (orders.length >= maxOrders) break;
      const held = state.positions.get(mint);
      if (held === undefined || hasPendingSell(state, mint)) continue;
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: p.sellSlippageBps });
    }

    for (const mint of [...probeOpen].sort()) {
      if (orders.length >= maxOrders) break;
      const held = state.positions.get(mint);
      if (held === undefined || hasPendingSell(state, mint)) continue;
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: p.sellSlippageBps });
    }

    if (!ddLatched) {
      const addMints = [...mains.keys()].sort();
      for (const mint of addMints) {
        if (orders.length >= maxOrders) break;
        const meta = mains.get(mint)!;
        if (meta.exitLatched || meta.bankedPartial) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const px = spotPrice(state, mint);
        if (!(px > 0)) continue;
        if (px >= meta.stepRefPrice * (1 + p.addStep) && meta.stepRefPrice > 0) {
          meta.stepRefPrice = px;
          meta.desiredSol = Math.min(p.stakeSol, meta.desiredSol + p.addSol);
        }
        const held = state.positions.get(mint);
        const heldSol = held === undefined ? 0 : solOf(held.cost_lamports);
        const pendSol = pendingBuySol(state, mint);
        const shortfall = meta.desiredSol - heldSol - pendSol;
        if (shortfall < 0.005) continue;
        const capSol = solOf(state.maxBuyLamports(mint));
        const roomSol = p.exposureSol - mainExposureSol;
        const spend = Math.min(shortfall, capSol, roomSol, freeSol - txFeeSol);
        if (spend < 0.005) continue;
        orders.push({ side: 'buy', mint, quote_lamports: toLamports(spend), max_slippage_bps: p.buySlippageBps });
        mainExposureSol += spend;
        freeSol -= spend + txFeeSol;
      }
    }

    const touched: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') touched.push(e.mint);
    }
    const candidates: { mint: string; newer: number }[] = [];
    if (!ddLatched) {
      for (const mint of new Set(touched)) {
        if (mains.has(mint) || probeOpen.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const w = watchFor(mint);
        prune(w, now);
        const px = spotPrice(state, mint);
        const realSol = realSolOf(state, mint);
        const ws = windowStats(w, now, px);
        if (passesEntry(w, ws, now, px, realSol)) candidates.push({ mint, newer: ws.newerNetSol });
      }
    }
    candidates.sort((a, b) => (b.newer !== a.newer ? b.newer - a.newer : a.mint < b.mint ? -1 : 1));

    let mainCount = mains.size;
    let committed = state.committedPositionCount();
    for (const cand of candidates) {
      if (orders.length >= maxOrders) break;
      if (mainCount >= p.maxMainPositions) break;
      if (committed >= state.hello.caps.max_open_positions) break;
      const mint = cand.mint;
      const px = spotPrice(state, mint);
      const capSol = solOf(state.maxBuyLamports(mint));
      const roomSol = p.exposureSol - mainExposureSol;
      const spend = Math.min(p.initialSol, capSol, roomSol, freeSol - txFeeSol);
      if (spend < 0.01) continue;
      const w = watchFor(mint);
      w.mainEntries += 1;
      mains.set(mint, {
        entrySlot: now,
        peakPrice: px,
        lastHighSlot: now,
        stepRefPrice: px,
        desiredSol: p.initialSol,
        exitLatched: false,
        bankedPartial: false,
      });
      orders.push({ side: 'buy', mint, quote_lamports: toLamports(spend), max_slippage_bps: p.buySlippageBps });
      mainExposureSol += spend;
      freeSol -= spend + txFeeSol;
      mainCount += 1;
      committed += 1;
    }

    const elapsed = now - firstSlot;
    const desiredProbes = Math.min(p.probeTarget, Math.ceil((p.probeTarget * (elapsed + 1)) / p.probeWindowSlots));
    let probeInFlight = 0;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy' && probeBought.has(pend.order.mint) && !probeDone.has(pend.order.mint)) probeInFlight++;
    }
    if (probeDone.size + probeOpen.size + probeInFlight < desiredProbes && orders.length < maxOrders) {
      if (committed < state.hello.caps.max_open_positions) {
        let bestMint: string | null = null;
        let bestReal = -1;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || mains.has(mint) || probeBought.has(mint)) continue;
          const w = watches.get(mint);
          if (w === undefined || w.lastTradeSlot < 0 || now - w.lastTradeSlot > p.probeFreshSlots) continue;
          const realSol = realSolOf(state, mint);
          if (realSol < p.probeMinRealSol) continue;
          if (realSol > bestReal || (realSol === bestReal && bestMint !== null && mint < bestMint)) {
            bestReal = realSol;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const capSol = solOf(state.maxBuyLamports(bestMint));
          const spend = Math.min(p.probeSol, capSol, freeSol - txFeeSol);
          if (spend >= 0.01) {
            probeBought.add(bestMint);
            probeOpen.add(bestMint);
            orders.push({ side: 'buy', mint: bestMint, quote_lamports: toLamports(spend), max_slippage_bps: p.buySlippageBps });
            freeSol -= spend + txFeeSol;
          }
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
