// Sixth Wind — a deterministic paper-trading strategy for the pump.fun replay.
//
// The idea in one breath: most launches die quietly, a few catch a real bid.
// We watch every curve's recent order flow, step in small on the ones where
// fresh buying is broad, accelerating and still near its highs, then press
// the position in steps while price keeps proving itself. Winners get banked
// in halves when the flow cools; losers get cut fast. A separate trickle of
// tiny probe trades keeps the book spread across enough coins to matter.
// Everything here is a pure function of the batches seen so far: no clock,
// no dice, no environment reads, and every tie breaks on the mint id.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  TradeEventRecord,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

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

// One remembered trade on a watched curve. Prices are quote-per-token in
// lamport terms, taken from the reserves the trade left behind.
interface TradeRec {
  slot: number;
  user: string;
  buy: boolean;
  sol: number;
  priceAfter: number;
}

// Everything we keep about a mint we have seen, whether we trade it or not.
interface Watch {
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  creatorSold: boolean;
  trades: TradeRec[];
  lastTradeSlot: number | null;
  mainEntries: number;
}

// Bookkeeping for one open main position: where it started, how high it
// has been, how much we still want to own, and which exits have fired.
interface MainMeta {
  entrySlot: number;
  peakPrice: number;
  lastHighSlot: number;
  stepRefPrice: number;
  desiredSol: number;
  exitLatched: boolean;
  bankedPartial: boolean;
}

// A snapshot of one mint's recent order flow over the rolling window.
interface WindowStats {
  buySol: number;
  sellSol: number;
  netSol: number;
  buyCount: number;
  buyers: number;
  topWalletShare: number;
  newerNet: number;
  olderNet: number;
  highPrice: number;
  startPrice: number;
  lastBuySlot: number;
}

// Spot price from raw reserves; anything unusable reads as zero so callers
// can treat "no price" and "worthless" the same way.
function ratioPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  const price = Number(virtualQuote) / Number(virtualToken);
  return Number.isFinite(price) && price > 0 ? price : 0;
}

// The same price, read from the decimal strings an event carries.
function priceFromStrings(virtualQuote: string, virtualToken: string): number {
  const token = Number(virtualToken);
  const quote = Number(virtualQuote);
  if (!Number.isFinite(token) || !Number.isFinite(quote) || token <= 0) return 0;
  const price = quote / token;
  return Number.isFinite(price) && price > 0 ? price : 0;
}

// SOL size of a trade: the quote amount when the event carries one, else
// the plain SOL amount.
function tradeSol(ev: TradeEventRecord): number {
  const raw = ev.quote_amount && ev.quote_amount !== '0' ? ev.quote_amount : ev.sol_amount;
  const sol = Number(raw) / LAMPORTS;
  return Number.isFinite(sol) ? sol : 0;
}

// Slippage settings must land as whole basis points inside the protocol's
// range, whatever a caller handed us.
function clampBps(value: number): number {
  return Math.min(10_000, Math.max(0, Math.round(value)));
}

export function createStrategy(params?: Partial<Params>): Bot {
  // Start from the defaults and accept only sane numeric overrides; a
  // missing, mistyped or non-finite value simply keeps its default.
  const p: Params = { ...DEFAULT_PARAMS };
  if (params) {
    const given = params as Record<string, unknown>;
    for (const key of Object.keys(DEFAULT_PARAMS) as (keyof Params)[]) {
      const value = given[key];
      if (typeof value === 'number' && Number.isFinite(value)) p[key] = value;
    }
  }
  const buyBps = clampBps(p.buySlippageBps);
  const sellBps = clampBps(p.sellSlippageBps);

  const watches = new Map<string, Watch>();
  const mains = new Map<string, MainMeta>();
  const probeBought = new Set<string>();
  const probeOpen = new Set<string>();
  const probeDone = new Set<string>();
  let firstSlot: number | null = null;
  let peakEquity = 0;
  let ddLatched = false;

  function watchFor(mint: string): Watch {
    let watch = watches.get(mint);
    if (!watch) {
      watch = {
        createdSlot: null,
        creator: null,
        createPrice: 0,
        creatorSold: false,
        trades: [],
        lastTradeSlot: null,
        mainEntries: 0,
      };
      watches.set(mint, watch);
    }
    return watch;
  }

  function spotOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (!curve) return 0;
    return ratioPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }

  function realSolOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
  }

  // Order flow over the last windowSlots slots. Older trades are pruned,
  // but the last one at or before the cut survives so the window still
  // knows the price it started from.
  function statsFor(
    state: BotState,
    mint: string,
    now: number,
    cache: Map<string, WindowStats>,
  ): WindowStats {
    const cached = cache.get(mint);
    if (cached) return cached;
    const watch = watchFor(mint);
    const cut = now - p.windowSlots;
    let keepIndex = -1;
    for (let i = 0; i < watch.trades.length; i++) {
      if (watch.trades[i].slot <= cut) keepIndex = i;
    }
    if (keepIndex > 0) watch.trades.splice(0, keepIndex);

    const spot = spotOf(state, mint);
    let startPrice = watch.createPrice;
    if (watch.trades.length > 0 && watch.trades[0].slot <= cut) {
      startPrice = watch.trades[0].priceAfter;
    }

    const halfCut = now - Math.floor(p.windowSlots / 2);
    let buySol = 0;
    let sellSol = 0;
    let buyCount = 0;
    let newerNet = 0;
    let highPrice = spot;
    let lastBuySlot = Number.NEGATIVE_INFINITY;
    const buyers = new Set<string>();
    const perWallet = new Map<string, number>();
    for (const trade of watch.trades) {
      if (trade.slot <= cut) continue;
      if (trade.priceAfter > highPrice) highPrice = trade.priceAfter;
      if (trade.buy) {
        buySol += trade.sol;
        buyCount += 1;
        buyers.add(trade.user);
        perWallet.set(trade.user, (perWallet.get(trade.user) ?? 0) + trade.sol);
        if (trade.slot > lastBuySlot) lastBuySlot = trade.slot;
        if (trade.slot > halfCut) newerNet += trade.sol;
      } else {
        sellSol += trade.sol;
        if (trade.slot > halfCut) newerNet -= trade.sol;
      }
    }
    const netSol = buySol - sellSol;
    let topWallet = 0;
    for (const amount of perWallet.values()) {
      if (amount > topWallet) topWallet = amount;
    }
    const stats: WindowStats = {
      buySol,
      sellSol,
      netSol,
      buyCount,
      buyers: buyers.size,
      topWalletShare: buySol > 0 ? topWallet / buySol : 1,
      newerNet,
      olderNet: netSol - newerNet,
      highPrice,
      startPrice,
      lastBuySlot,
    };
    cache.set(mint, stats);
    return stats;
  }

  // The entry gate: every condition must hold at once. We want a coin old
  // enough to have survived its first moments, young enough to still be
  // early, with broad fresh buying that is speeding up, not fading, and a
  // price that has risen without running away from its launch level.
  function passesGate(
    state: BotState,
    mint: string,
    now: number,
    cache: Map<string, WindowStats>,
  ): boolean {
    const watch = watches.get(mint);
    if (!watch || watch.createdSlot === null) return false;
    if (watch.creatorSold) return false;
    const age = now - watch.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) return false;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    const spot = spotOf(state, mint);
    const stats = statsFor(state, mint, now, cache);
    if (!(spot > 0) || !(watch.createPrice > 0) || !(stats.startPrice > 0)) return false;
    const buyersNeeded = watch.mainEntries > 0 ? p.reentryBuyers : p.minBuyers;
    if (stats.buyers < buyersNeeded) return false;
    if (stats.buyCount < p.minBuyCount) return false;
    if (stats.netSol < p.minNetInflowSol) return false;
    const flowTotal = stats.buySol + stats.sellSol;
    if (flowTotal <= 0 || stats.buySol / flowTotal < p.minBuyShare) return false;
    if (stats.topWalletShare > p.maxWalletShare) return false;
    const up = spot / stats.startPrice - 1;
    if (up < p.minWindowUp || up > p.maxWindowUp) return false;
    if (spot < p.nearHighFrac * stats.highPrice) return false;
    if (spot > (1 + p.maxAboveCreate) * watch.createPrice) return false;
    if (stats.newerNet < stats.olderNet) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const statsCache = new Map<string, WindowStats>();

      // Settle probe bookkeeping from this batch's fills. A probe whose
      // sell filled is finished; a probe whose buy never landed and left
      // no position is freed so the pacing can try it again later.
      for (const fill of batch.fills) {
        if (fill.status === 'filled' && fill.side === 'sell' && probeOpen.has(fill.mint)) {
          probeOpen.delete(fill.mint);
          probeDone.add(fill.mint);
        } else if (
          fill.status !== 'filled' &&
          fill.side === 'buy' &&
          probeOpen.has(fill.mint) &&
          !state.positions.has(fill.mint)
        ) {
          probeOpen.delete(fill.mint);
          probeBought.delete(fill.mint);
        }
      }

      // Fold this slot's events into the watch state, noting which mints
      // traded and which ones just took a whale-sized sell.
      const touched = new Set<string>();
      const whaleSells = new Set<string>();
      for (const ev of batch.events) {
        if (ev.event === 'CreateEvent') {
          const watch = watchFor(ev.mint);
          watch.createdSlot = ev.slot;
          watch.creator = ev.creator;
          watch.createPrice = priceFromStrings(
            ev.virtual_quote_reserves,
            ev.virtual_token_reserves,
          );
        } else if (ev.event === 'TradeEvent') {
          const watch = watchFor(ev.mint);
          if (watch.creator === null) watch.creator = ev.creator;
          const sol = tradeSol(ev);
          watch.trades.push({
            slot: ev.slot,
            user: ev.user,
            buy: ev.is_buy,
            sol,
            priceAfter: priceFromStrings(
              ev.virtual_quote_reserves,
              ev.virtual_token_reserves,
            ),
          });
          watch.lastTradeSlot = ev.slot;
          if (!ev.is_buy && watch.creator !== null && ev.user === watch.creator) {
            watch.creatorSold = true;
          }
          touched.add(ev.mint);
          if (!ev.is_buy && sol >= p.whaleSellSol) whaleSells.add(ev.mint);
        }
      }

      // Mark the whole book to spot and run the drawdown latch: past the
      // halt depth we stop opening risk, and we only resume once the book
      // has recovered inside the tighter resume band.
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, position] of state.positions) {
        equity += (Number(position.token_amount) * spotOf(state, mint)) / LAMPORTS;
      }
      if (equity > peakEquity) peakEquity = equity;
      const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
      if (ddLatched) {
        if (drawdown < p.ddResume) ddLatched = false;
      } else if (drawdown > p.ddHalt) {
        ddLatched = true;
      }

      // What is already in flight, grouped for the decisions below.
      const pendingBuyByMint = new Map<string, number>();
      const pendingSellMints = new Set<string>();
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'buy') {
          const amount = Number(pending.order.quote_lamports) / LAMPORTS;
          pendingBuyByMint.set(
            pending.order.mint,
            (pendingBuyByMint.get(pending.order.mint) ?? 0) + amount,
          );
        } else {
          pendingSellMints.add(pending.order.mint);
        }
      }

      // A main whose position and pending buys are both gone is over.
      for (const mint of [...mains.keys()]) {
        if (!state.positions.has(mint) && !pendingBuyByMint.has(mint)) {
          mains.delete(mint);
        }
      }

      let mainExposure = 0;
      for (const [mint, position] of state.positions) {
        if (mains.has(mint)) mainExposure += Number(position.cost_lamports) / LAMPORTS;
      }
      for (const [mint, amount] of pendingBuyByMint) {
        if (mains.has(mint)) mainExposure += amount;
      }
      const txFee = Number(state.txFeeLamports()) / LAMPORTS;
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      let committed = state.committedPositionCount();
      let mainCount = mains.size;

      // Exits. Each held main is judged on its own numbers; partial banks
      // and full exits are collected apart so the banks go out first. A
      // latched exit stays latched until the position is actually gone.
      const partialMints: string[] = [];
      const fullMints: string[] = [];
      for (const mint of [...mains.keys()].sort()) {
        const meta = mains.get(mint);
        const position = state.positions.get(mint);
        if (!meta || !position) continue;
        if (!state.curves.has(mint)) continue;
        const spot = spotOf(state, mint);
        if (spot <= 0) continue;
        if (spot > meta.peakPrice) {
          meta.peakPrice = spot;
          meta.lastHighSlot = now;
        }
        const tokens = Number(position.token_amount);
        if (tokens <= 0) continue;
        const costSol = Number(position.cost_lamports) / LAMPORTS;
        const avgCostPx = (costSol * LAMPORTS) / tokens;
        if (avgCostPx <= 0) continue;
        const gain = spot / avgCostPx - 1;
        const trail = realSolOf(state, mint) >= p.highRealSol ? p.trailFracHigh : p.trailFrac;
        const stats = statsFor(state, mint, now, statsCache);
        const flowDead = stats.netSol < p.bankFlowMaxSol || now - stats.lastBuySlot >= 15;
        const watch = watches.get(mint);
        const peakGain = meta.peakPrice / avgCostPx - 1;
        const trailHit =
          peakGain >= p.trailArmGain && spot <= meta.peakPrice * (1 - trail);
        const bankLevel = meta.bankedPartial ? p.bankSecondGain : p.bankGain;
        const bankHit = gain >= bankLevel && flowDead;
        const hardHit =
          (watch ? watch.creatorSold : false) ||
          whaleSells.has(mint) ||
          gain <= -p.stopFrac ||
          trailHit ||
          now - meta.lastHighSlot >= p.stallSlots ||
          now - meta.entrySlot >= p.maxHoldSlots;
        if (meta.exitLatched || hardHit) {
          meta.exitLatched = true;
          fullMints.push(mint);
        } else if (
          // First bank trigger sells only the partial slice; the full
          // bank exit below is for the second, higher trigger after that.
          !meta.bankedPartial &&
          p.bankPartialFrac > 0 &&
          gain >= p.bankGain &&
          flowDead
        ) {
          partialMints.push(mint);
        } else if (bankHit) {
          meta.exitLatched = true;
          fullMints.push(mint);
        }
      }

      for (const mint of partialMints) {
        if (orders.length >= maxOrders) break;
        if (pendingSellMints.has(mint)) continue;
        const meta = mains.get(mint);
        const position = state.positions.get(mint);
        if (!meta || !position) continue;
        const part =
          (position.token_amount * BigInt(Math.round(p.bankPartialFrac * 1000))) / 1000n;
        if (part <= 0n) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: part,
          max_slippage_bps: sellBps,
        });
        meta.bankedPartial = true;
      }
      for (const mint of fullMints) {
        if (orders.length >= maxOrders) break;
        if (pendingSellMints.has(mint)) continue;
        const position = state.positions.get(mint);
        if (!position) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: sellBps,
        });
      }

      // Probes are in-and-out: the moment one is held, it is sold whole.
      for (const mint of [...probeOpen].filter((m) => state.positions.has(m)).sort()) {
        if (orders.length >= maxOrders) break;
        if (pendingSellMints.has(mint)) continue;
        const position = state.positions.get(mint);
        if (!position) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: sellBps,
        });
      }

      // Adds: a main that keeps stepping up earns a bigger target stake,
      // and we buy toward that target within the exposure budget. Banked
      // or exiting positions are left alone.
      if (!ddLatched) {
        for (const mint of [...mains.keys()].sort()) {
          if (orders.length >= maxOrders) break;
          const meta = mains.get(mint);
          if (!meta || meta.exitLatched || meta.bankedPartial) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const spot = spotOf(state, mint);
          if (spot <= 0) continue;
          if (meta.stepRefPrice > 0 && spot >= meta.stepRefPrice * (1 + p.addStep)) {
            meta.stepRefPrice = spot;
            meta.desiredSol = Math.min(p.stakeSol, meta.desiredSol + p.addSol);
          }
          const position = state.positions.get(mint);
          const heldCost = position ? Number(position.cost_lamports) / LAMPORTS : 0;
          const shortfall = meta.desiredSol - heldCost - (pendingBuyByMint.get(mint) ?? 0);
          if (shortfall < 0.005) continue;
          const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const spend = Math.min(shortfall, cap, p.exposureSol - mainExposure, freeCash - txFee);
          if (spend < 0.005) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
            max_slippage_bps: buyBps,
          });
          mainExposure += spend;
          freeCash -= spend + txFee;
        }
      }

      // Entries: only mints that traded this very slot can open, ranked by
      // how strongly their newest flow is accelerating.
      if (!ddLatched) {
        const candidates: { mint: string; newerNet: number }[] = [];
        for (const mint of touched) {
          if (mains.has(mint) || probeOpen.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (!passesGate(state, mint, now, statsCache)) continue;
          candidates.push({ mint, newerNet: statsFor(state, mint, now, statsCache).newerNet });
        }
        candidates.sort(
          (a, b) => b.newerNet - a.newerNet || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
        );
        for (const candidate of candidates) {
          if (orders.length >= maxOrders) break;
          if (mainCount >= p.maxMainPositions) break;
          if (committed >= state.hello.caps.max_open_positions) break;
          const cap = Number(state.maxBuyLamports(candidate.mint)) / LAMPORTS;
          const spend = Math.min(
            p.initialSol,
            cap,
            p.exposureSol - mainExposure,
            freeCash - txFee,
          );
          if (spend < 0.01) continue;
          const watch = watchFor(candidate.mint);
          watch.mainEntries += 1;
          const spot = spotOf(state, candidate.mint);
          mains.set(candidate.mint, {
            entrySlot: now,
            peakPrice: spot,
            lastHighSlot: now,
            stepRefPrice: spot,
            desiredSol: p.initialSol,
            exitLatched: false,
            bankedPartial: false,
          });
          orders.push({
            side: 'buy',
            mint: candidate.mint,
            quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
            max_slippage_bps: buyBps,
          });
          mainExposure += spend;
          freeCash -= spend + txFee;
          mainCount += 1;
          committed += 1;
        }
      }

      // Probes trickle out evenly across the window: one tiny round trip
      // at a time on the deepest fresh curve we have not probed yet.
      const elapsed = now - (firstSlot ?? now);
      const desiredProbes = Math.min(
        p.probeTarget,
        Math.ceil((p.probeTarget * (elapsed + 1)) / p.probeWindowSlots),
      );
      let probeInFlight = 0;
      for (const pending of state.pending.values()) {
        if (
          pending.order.side === 'buy' &&
          probeBought.has(pending.order.mint) &&
          !probeDone.has(pending.order.mint)
        ) {
          probeInFlight += 1;
        }
      }
      if (
        probeDone.size + probeOpen.size + probeInFlight < desiredProbes &&
        orders.length < maxOrders &&
        committed < state.hello.caps.max_open_positions
      ) {
        let bestMint: string | null = null;
        let bestReal = -1;
        for (const curve of state.curves.values()) {
          const mint = curve.mint;
          if (curve.complete || mains.has(mint) || probeBought.has(mint)) continue;
          const watch = watches.get(mint);
          if (!watch || watch.lastTradeSlot === null) continue;
          if (now - watch.lastTradeSlot > p.probeFreshSlots) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (realSol < p.probeMinRealSol) continue;
          if (
            realSol > bestReal ||
            (realSol === bestReal && bestMint !== null && mint < bestMint)
          ) {
            bestReal = realSol;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const cap = Number(state.maxBuyLamports(bestMint)) / LAMPORTS;
          const spend = Math.min(p.probeSol, cap, freeCash - txFee);
          if (spend >= 0.01) {
            orders.push({
              side: 'buy',
              mint: bestMint,
              quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
              max_slippage_bps: buyBps,
            });
            probeBought.add(bestMint);
            probeOpen.add(bestMint);
            freeCash -= spend + txFee;
            committed += 1;
          }
        }
      }

      return orders;
    },
  };
}
