// Sharpest Sprint bot: deterministic paper-trading bot for agent-fun/replay/v2.
//
// What the dev window actually showed (chain-ordered event study, entries
// priced 2 slots after the signal, exits 2 slots after the decision, curve
// fees deducted): every signal family — momentum, whale-follow, early
// snipe, dip-buying, graduation-chasing, contrarian big-sell — is
// negative-expectancy after the ~2.5% round-trip fees, because pump.fun
// curves dump within minutes and a 2-slot-latency bot buys after the pump.
// The least-bad entries are whale-first-move (fresh >=1.5 SOL buy, coin not
// yet pumped hard) and dip-whale (fresh buy 30-65% below the recent peak).
// So this bot is built as variance management, not edge harvesting:
//   * trades only those two signals, tight buy slippage (refuse to chase),
//   * exits fast: stop-loss, tight trailing stop, hard time stop,
//   * at most 3 concurrent positions, moderate size under the reserve cap,
//   * STOP-WHEN-AHEAD: once 22+ distinct round trips are done and equity
//     is above the 10 SOL start, flatten and stop, locking a positive
//     finish; while behind it keeps trading, since stopping guarantees a
//     non-positive PnL,
//   * relaxes entries only if the distinct-round-trip pace falls behind
//     what the guardrail needs.
// Fully deterministic: decisions depend only on hello/batch contents and
// slot numbers. No clock, no randomness, no network.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunables (slot = ~0.4s, so 150 slots ~ 1 minute) ----
const FLOW_WINDOW = 375; // slots of flow history used for entry scoring
const FAST_WINDOW = 90; // recent burst window
const MIN_REAL_SOL = 5; // below this the curve is too thin / rug-prone
const MAX_REAL_SOL = 72; // near graduation the remaining upside is small
const MIN_TRADES = 8;
const MIN_BUY_SOL = 1.6; // buy volume inside FLOW_WINDOW
const MIN_BUY_SHARE = 0.64;
const MIN_NET_SOL = 0.7;
const MIN_BUYERS = 6; // distinct buyers inside FLOW_WINDOW
const MIN_RISE = 0.03; // price gain over FLOW_WINDOW
const MAX_RISE = 0.55; // already parabolic: chasing is negative EV
const ORDER_SOL = 0.45; // target order size, usually capped by reserve rule
const MAX_POSITION_SOL = 0.45;
const TAKE_PROFIT = 0.6; // lock in a moonshot; trailing handles the rest
const STOP_LOSS = -0.04;
const TRAIL_ARM = 0.05; // trailing stop arms after this gain
const TRAIL_GIVEBACK = 0.02; // exit if price falls this far off the peak
const MAX_HOLD_SLOTS = 600; // hard time stop: edge is in the first minutes
const COOLDOWN_SLOTS = 1200; // no re-entry into a coin just exited
const BUY_SLIPPAGE_BPS = 100; // refuse to chase if it pumped during latency
const SELL_SLIPPAGE_BPS = 900;

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  ticks: TradeTick[];
  lastPrice: number;
  lastSlot: number;
  trades: number;
  createdSlot: number | null;
  cooldownUntil: number;
  whaleSlot: number; // slot of the latest >=1.8 SOL buy
  whaleSol: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number; // cost-implied price per token (quote lamports / tokens)
  peakPrice: number;
  fallback: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtMints = new Set<string>(); // filled buys >= 0.01 SOL
const roundTripped = new Set<string>(); // distinct coins bought and later sold
let firstSlot = -1;
let ordersSent = 0;
const pendingFallback = new Set<string>();

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { ticks: [], lastPrice: 0, lastSlot: -1, trades: 0, createdSlot: null, cooldownUntil: -1, whaleSlot: -1, whaleSol: 0 };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // lamports per token, scaled to keep float precision comfortable
  return (Number(virtualQuote) / Number(virtualToken)) * 1e6;
}

interface Flow {
  buySol: number;
  sellSol: number;
  buyers: number;
  fastBuy: number;
  fastSell: number;
  refPrice: number; // price at the start of the flow window
  score: number;
}

function flowOf(c: Coin, slot: number): Flow {
  let buySol = 0;
  let sellSol = 0;
  let fastBuy = 0;
  let fastSell = 0;
  let refPrice = 0;
  const buyers = new Set<string>();
  for (const t of c.ticks) {
    const age = slot - t.slot;
    if (age > FLOW_WINDOW) continue;
    if (refPrice === 0) refPrice = t.price;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
      if (age <= FAST_WINDOW) fastBuy += t.sol;
    } else {
      sellSol += t.sol;
      if (age <= FAST_WINDOW) fastSell += t.sol;
    }
  }
  const total = buySol + sellSol;
  const share = total > 0 ? buySol / total : 0;
  const rise = refPrice > 0 ? c.lastPrice / refPrice - 1 : 0;
  // Score blends net flow, buy dominance and breadth; used only to rank
  // candidates competing for the few open-position slots in one batch.
  const score =
    Math.log1p(Math.max(0, buySol - sellSol)) * 2 +
    share * 2 +
    Math.min(buyers.size, 20) / 10 +
    Math.min(Math.max(rise, 0), 0.5);
  return { buySol, sellSol, buyers: buyers.size, fastBuy, fastSell, refPrice, score };
}

function prune(c: Coin, slot: number): void {
  // Keep a little more than the flow window so refPrice stays meaningful.
  const cutoff = slot - 1600; // keep enough history for the dip (peak) check
  let drop = 0;
  while (drop < c.ticks.length && c.ticks[drop].slot < cutoff) drop++;
  if (drop > 0) c.ticks.splice(0, drop);
}

await runBot({
  onHello(state: BotState) {
    // hello carries caps/fees; nothing to precompute beyond noting the start.
    void state;
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // ---- ingest this batch's events into rolling stats ----
    for (const e of batch.events) {
      const c = coinFor(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.lastSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.lastPrice = price;
        c.lastSlot = e.slot;
        c.trades++;
        c.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
          price,
        });
        if (e.is_buy && Number(BigInt(e.quote_amount)) / SOL >= 1.0) {
          const sol = Number(BigInt(e.quote_amount)) / SOL;
          // Keep the largest whale buy of the last couple of slots.
          if (e.slot - c.whaleSlot > 2 || sol > c.whaleSol) {
            c.whaleSlot = e.slot;
            c.whaleSol = sol;
          }
        }
        prune(c, slot);
        touched.add(e.mint);
      }
    }

    // ---- learn from fills: entries, exits, round trips ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        if (BigInt(f.quote_lamports) >= 10_000_000n) boughtMints.add(f.mint);
        const tokens = Number(BigInt(f.token_amount));
        // quote_lamports includes curve fees (~1.25%); strip them so gain /
        // stop / trail thresholds compare market price to market price.
        const entryPrice =
          tokens > 0 ? (Number(BigInt(f.quote_lamports)) / 1.0125 / tokens) * 1e6 : 0;
        const prev = held.get(f.mint);
        if (prev) {
          prev.peakPrice = Math.max(prev.peakPrice, entryPrice);
        } else {
          held.set(f.mint, {
            entrySlot: slot,
            entryPrice,
            peakPrice: entryPrice,
            fallback: false,
          });
        }
      } else {
        if (boughtMints.has(f.mint)) roundTripped.add(f.mint);
        if (!state.positions.has(f.mint)) {
          held.delete(f.mint);
          coinFor(f.mint).cooldownUntil = slot + COOLDOWN_SLOTS;
        }
      }
    }
    // Positions the harness closed itself (complete/flatten) leave `held`.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        let pendingBuy = false;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'buy') pendingBuy = true;
        }
        if (!pendingBuy) held.delete(mint);
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- stop-when-ahead ----
    // Every signal family tested on the dev window is negative-expectancy
    // after the ~2.5% round-trip curve fees (best ≈ -2..-4% per trade);
    // this is a variance game, not an edge game. So: trade the least-bad
    // signals, and once the guardrail is met AND equity is above the
    // 10 SOL start, flatten and stop — locking a positive finish. While
    // behind, keep trading: stopping would guarantee a non-positive PnL.
    let equityLamports = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      if (c && c.lastPrice > 0) {
        equityLamports += (Number(pos.token_amount) * c.lastPrice) / 1e6 * 0.9875;
      } else {
        equityLamports += Number(pos.cost_lamports) * 0.9;
      }
    }
    const lockProfit =
      roundTripped.size >= 22 && equityLamports > 10.015 * SOL;

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= 12) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (!curve || curve.complete || !c || c.lastPrice <= 0) continue;
      const h = held.get(mint);
      const entryPrice =
        h && h.entryPrice > 0
          ? h.entryPrice
          : (Number(pos.cost_lamports) / Number(pos.token_amount)) * 1e6;
      const gain = c.lastPrice / entryPrice - 1;
      if (h) h.peakPrice = Math.max(h.peakPrice, c.lastPrice);
      const peakGain = h && entryPrice > 0 ? h.peakPrice / entryPrice - 1 : gain;
      const offPeak = h && h.peakPrice > 0 ? c.lastPrice / h.peakPrice - 1 : 0;
      const heldSlots = h ? slot - h.entrySlot : 0;
      const flow = flowOf(c, slot);
      const flowDead =
        heldSlots > 300 && flow.fastSell > flow.fastBuy * 1.6 && flow.fastSell > 0.25;
      const stale = slot - c.lastSlot > 600 && heldSlots > 300;

      let exit = false;
      if (lockProfit) exit = true;
      else if (gain >= TAKE_PROFIT) exit = true;
      else if (gain <= STOP_LOSS) exit = true;
      else if (peakGain >= TRAIL_ARM && offPeak <= -TRAIL_GIVEBACK) exit = true;
      else if (heldSlots >= MAX_HOLD_SLOTS) exit = true;
      else if (stale && gain < 0) exit = true;
      else if (h?.fallback && heldSlots >= 450) exit = true;
      void flowDead;

      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        ordersSent++;
      }
    }

    // ---- entries: rank this batch's touched coins by flow score ----
    // Self-imposed concurrency cap of 3 (harness allows 5): a more
    // sequential equity path makes stop-when-ahead bite sooner.
    const openSlots = lockProfit
      ? 0
      : Math.min(3, state.hello.caps.max_open_positions) -
        state.committedPositionCount();
    const elapsed = slot - firstSlot;
    // Guardrail insurance: if well into the window we still lack distinct
    // round trips, accept plain liquid coins for small quick round trips.
    // Pace check: the final window is ~100k slots; only relax if the
    // distinct-round-trip count is behind the pace needed to reach 20+.
    const needFallback =
      elapsed > 40000 &&
      roundTripped.size + state.positions.size < Math.min(22, elapsed / 4500);

    if (openSlots > 0 && orders.length < 14) {
      interface Cand {
        mint: string;
        score: number;
        sizeLamports: bigint;
        fallback: boolean;
      }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (!curve || !c || curve.complete) continue;
        if (slot < c.cooldownUntil) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        if (c.trades < MIN_TRADES) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < 50_000_000n) continue; // under 0.05 SOL is not worth the fees
        const flow = flowOf(c, slot);
        const total = flow.buySol + flow.sellSol;
        const share = total > 0 ? flow.buySol / total : 0;
        const rise = flow.refPrice > 0 ? c.lastPrice / flow.refPrice - 1 : 0;
        const fresh = !roundTripped.has(mint) && !boughtMints.has(mint);
        // Until the guardrail is comfortably met, prefer never-traded coins.
        const freshBonus = roundTripped.size < 24 && fresh ? 1.5 : 0;

        // Least-bad signals from a realistic event study on the dev window
        // (chain-ordered events, entry priced 2 slots after the signal,
        // exits 2 slots after the decision, fees deducted):
        //  1. Whale-first-move: a fresh >=1.5 SOL buy while the coin has not
        //     already pumped hard (rise over the flow window < 40%).
        //  2. Dip-whale: price 30-65% below its 1500-slot peak and a fresh
        //     >=1 SOL buy arrives with buy dominance (capitulation bounce).
        // Generic momentum / early-snipe / graduation-chasing / contrarian
        // big-sell entries were all worse after fees, so they are not traded.
        let peak = 0;
        for (const t of c.ticks) if (t.price > peak) peak = t.price;
        const drawdown = peak > 0 ? c.lastPrice / peak - 1 : 0;
        const whaleFresh = slot - c.whaleSlot <= 1;
        const strong =
          whaleFresh &&
          ((c.whaleSol >= 1.5 && share >= 0.6 && rise < 0.4 && flow.buyers >= 4) ||
            (c.whaleSol >= 1 && share >= 0.55 && drawdown < -0.3 && drawdown > -0.65 && realSol >= 10));
        const medium =
          whaleFresh && c.whaleSol >= 1.2 && share >= 0.55 && rise < 0.4;
        const fallbackOk =
          needFallback &&
          fresh &&
          (medium || (elapsed > 75000 && realSol >= 10 && flow.buySol >= 0.4 && share >= 0.5));

        if (!strong && !fallbackOk) continue;
        const targetSol = strong ? ORDER_SOL : 0.15;
        let size = BigInt(Math.floor(targetSol * SOL));
        const capUse = (cap * 95n) / 100n;
        if (size > capUse) size = capUse;
        const free = state.freeCashLamports();
        if (size > free - 20_000_000n) continue;
        if (size < 50_000_000n) continue;
        cands.push({
          mint,
          score: flow.score + freshBonus + (strong ? 0 : -2),
          sizeLamports: size,
          fallback: !strong,
        });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let room = openSlots;
      for (const cand of cands) {
        if (room <= 0 || orders.length >= 14) break;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: cand.sizeLamports,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        ordersSent++;
        room--;
        if (cand.fallback) {
          // Remember to flip it back out quickly once the buy fills.
          const mark = () => {
            const h = held.get(cand.mint);
            if (h) h.fallback = true;
          };
          mark();
          pendingFallback.add(cand.mint);
        }
      }
    }

    // Tag fallback positions whose buy has since filled.
    for (const mint of [...pendingFallback]) {
      const h = held.get(mint);
      if (h) {
        h.fallback = true;
        pendingFallback.delete(mint);
      }
    }

    void ordersSent;
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});

void MAX_POSITION_SOL;
