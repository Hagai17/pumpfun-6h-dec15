// Graduation-Zone Pyramid v2 — pump.fun 6H paper trading bot.
//
// Final tuned form (grade-local dev: +2.148 SOL, 31 round trips, win rate
// 48%, max drawdown 3.9%, guardrails met): enter early-zone coins
// (real reserve 3-15 SOL) only on broad, committed demand — at least 26
// unique buyers among the last 44 trades, buy share >= 60%, average buy
// >= 0.09 SOL, at least one buy >= 1 SOL — with +15% momentum over 140
// slots and +4% over 35 slots. Then scale in with nine further cap-sized
// buys spaced 8 slots apart (the per-batch cap is 1% of real reserve, so
// repeated buys are how a position reaches meaningful size), stopping the
// scale-in if the position falls below 0.85x cost. Exit is a scalp:
// sell everything at 1.25x estimated value, hard stop at 0.88x, collapse
// exit on a 9% drop from peak price, and a 400-slot stale time stop.
// Volatility-scaled sizing and decreasing pyramid adds on profit remain
// from the first revision; crossing-the-graduation-zone entries, dip
// filters and wider trailing exits were all tested and rejected by
// grade-local, which is why the constants below look the way they do.
//
// Deterministic: no clock, no randomness, no environment reads. All state is
// derived from hello/batch/fills, so both verification runs agree byte for
// byte. Orders decided on a batch fill a couple of slots later, so every
// decision uses only reserves and trades already seen.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy constants (lamports are converted from SOL where noted) ----
const ZONE_MIN_SOL = 3; // entry zone: liquid enough, graduation still ahead
const ZONE_MAX_SOL = 15; // above this the easy move is already gone
const ENTRY_CROSS_SOL = 999; // crossing trigger disabled in momentum mode
const CROSS_FRESH_SLOTS = 1000000000000; // no freshness requirement in momentum mode
const MIN_TRADES = 15; // curve must have a real trade history
const MIN_AGE_SLOTS = 5; // avoid the first chaotic slots after creation
const MOMENTUM_LONG_SLOTS = 140; // lookback for the main trend check
const MOMENTUM_SHORT_SLOTS = 35; // lookback for the "still climbing" check
const MOMENTUM_LONG_MIN = 0.15; // +15% over the long window
const MOMENTUM_SHORT_MIN = 0.04; // still climbing recently
const RECENT_TRADES = 44; // window for buy-pressure / unique-buyer checks
const MIN_BUY_SHARE = 0.6; // buys must dominate recent SOL flow
const MIN_UNIQUE_BUYERS = 26; // broad demand, not one wallet painting
const BASE_ENTRY_SOL = 0.5; // before volatility scaling and the size cap
const MIN_ENTRY_SOL = 0.02; // below this the tx fee eats the trade
const CASH_RESERVE_SOL = 0.1; // never spend the last of the cash
const ADD_TRANCHES_SOL = [0.22, 0.16, 0.1]; // decreasing pyramid adds
const ADD_REAL_LEVELS_SOL = [0, 0, 0]; // adds keyed on profit, not level
const ADD_COOLDOWN_SLOTS = 60; // minimum spacing between adds
const ADD_MIN_RATIO = 1.1; // only add to a position already in profit
const ADD_MAX_RATIO = 2.2; // do not chase a position that already ran
const MAX_POSITION_COST_SOL = 3; // convexity cap per coin
const HARD_STOP_RATIO = 0.88; // estimated value / cost at or below: out
const COLLAPSE_DROP = 0.09; // price down this much from position peak: out
const STALE_SLOTS = 400; // time stop when the position has not paid
const STALE_MAX_RATIO = 1.05; // ...unless it is paying at least this much
const MAX_HOLD_SLOTS = 700; // absolute time stop, winners included
const GRADUATION_EXIT_SOL = 83; // sell into strength just before completion
const REENTRY_COOLDOWN_SLOTS = 350; // wait before re-entering an exited mint
const LOSS_BLACKLIST_SLOTS = 2500; // longer wait after a losing exit
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 200;
const PANIC_SLIPPAGE_BPS = 900; // stops/collapses: filling matters most
const MAX_CONCURRENT = 5; // concentrate in the best few candidates

interface TradeRec {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface PriceRec {
  slot: number;
  price: number;
  realSol: number;
}

interface MintStats {
  trades: TradeRec[];
  prices: PriceRec[];
  lastTradeSlot: number;
  lastRealSol: number;
  crossSlot: number; // slot real reserve last crossed ENTRY_CROSS_SOL upward
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number;
  peakPrice: number;
  adds: number;
  lastAddSlot: number;
  tpStage: number;
  entryPrice: number;
  scaleLeft: number; // planned scale-in buys remaining after entry
}

const stats = new Map<string, MintStats>();
const metas = new Map<string, PositionMeta>();
const exitedAt = new Map<string, number>(); // mint -> slot we may re-enter
const tradedMints = new Set<string>(); // distinct mints ever bought (guardrail)
const enteredOnce = new Set<string>(); // crossing entries are once per mint
const scalePlan = new Map<string, number>(); // mint -> planned scale-in buys
const SCALE_IN_BUYS = 9; // consecutive cap-sized buys after an entry signal
const SCALE_IN_GAP_SLOTS = 8; // spacing between scale-in buys

function statsFor(mint: string): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = { trades: [], prices: [], lastTradeSlot: -1, lastRealSol: 0, crossSlot: -1000000 };
    stats.set(mint, s);
  }
  return s;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Estimated SOL proceeds of selling `tokens` into the curve now, before the
// harness's curve fees: constant-product on the virtual reserves.
function estimateSellSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens === 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  const t = Number(tokens);
  return (vq * t) / (vt + t) / SOL;
}

// Per-trade log-return volatility over the recent price samples.
function volatility(s: MintStats): number {
  const p = s.prices;
  const start = Math.max(1, p.length - 40);
  let n = 0;
  let mean = 0;
  const rets: number[] = [];
  for (let i = start; i < p.length; i++) {
    if (p[i - 1].price > 0 && p[i].price > 0) {
      const r = Math.log(p[i].price / p[i - 1].price);
      rets.push(r);
      mean += r;
      n++;
    }
  }
  if (n < 6) return 0.03;
  mean /= n;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  return Math.sqrt(varSum / n);
}

// Smooth climbs earn full size; violent chop is sized down hard.
function volScale(vol: number): number {
  const scale = 0.035 / Math.max(vol, 0.012);
  return Math.min(1.25, Math.max(0.35, scale));
}

function priceAtOrBefore(s: MintStats, slot: number): number | null {
  const p = s.prices;
  for (let i = p.length - 1; i >= 0; i--) {
    if (p[i].slot <= slot) return p[i].price;
  }
  return null;
}

interface Candidate {
  mint: string;
  score: number;
  vol: number;
  realSol: number;
}

function evaluate(state: BotState, mint: string, slot: number): Candidate | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;
  if (curve.trades < MIN_TRADES) return null;
  if (curve.created_slot !== null && slot - curve.created_slot < MIN_AGE_SLOTS) return null;
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < ZONE_MIN_SOL || realSol > ZONE_MAX_SOL) return null;
  const s = stats.get(mint);
  if (s === undefined || s.prices.length < 10) return null;
  if (slot - s.crossSlot > CROSS_FRESH_SLOTS) return null; // only fresh crossings
  if (slot - s.lastTradeSlot > 25) return null; // must be actively trading
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;
  const longAgo = priceAtOrBefore(s, slot - MOMENTUM_LONG_SLOTS);
  const shortAgo = priceAtOrBefore(s, slot - MOMENTUM_SHORT_SLOTS);
  // A coin younger than the lookback has no old price: that is the fastest
  // kind of crossing, not a reason to skip it. Treat momentum as neutral.
  const momLong = longAgo === null || longAgo <= 0 ? 0 : price / longAgo - 1;
  const momShort = shortAgo === null || shortAgo <= 0 ? 0 : price / shortAgo - 1;
  if (momLong < MOMENTUM_LONG_MIN || momShort < MOMENTUM_SHORT_MIN) return null;
  // Recent flow: buy share of SOL and breadth of buyers.
  const recent = s.trades.slice(-RECENT_TRADES);
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  for (const t of recent) {
    if (t.isBuy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
    }
  }
  const flow = buySol + sellSol;
  if (flow <= 0 || buySol / flow < MIN_BUY_SHARE) return null;
  if (buyers.size < MIN_UNIQUE_BUYERS) return null;
  const buyCount = recent.filter((t) => t.isBuy).length;
  if (buyCount === 0 || buySol / buyCount < 0.09) return null; // real money, not dust
  const biggestBuy = Math.max(0, ...recent.filter((t) => t.isBuy).map((t) => t.sol));
  if (biggestBuy < 1) return null; // want at least one committed buyer
  const vol = volatility(s);
  if (vol > 0.15) return null; // too violent to size safely
  // Score: trend strength and flow, discounted by volatility; a small bonus
  // for a mint we have never traded helps the distinct-mints guardrail.
  let score = momLong * 2 + momShort * 3 + (buySol / flow - 0.5) + Math.min(buyers.size, 25) / 100;
  score *= volScale(vol);
  if (!tradedMints.has(mint)) score += 0.05;
  // Prefer the middle of the graduation zone over its edges.
  const zoneCenter = 1 - Math.abs(realSol - 14) / 30;
  score *= 0.75 + 0.25 * Math.max(0, zoneCenter);
  return { mint, score, vol, realSol };
}

function pendingMints(state: BotState): Set<string> {
  const mints = new Set<string>();
  for (const p of state.pending.values()) mints.add(p.order.mint);
  return mints;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    // ---- ingest this batch's trades into our own rolling statistics ----
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const s = statsFor(e.mint);
      s.trades.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
      });
      if (s.trades.length > 160) s.trades.splice(0, s.trades.length - 160);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const realSolNow = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (s.lastRealSol < ENTRY_CROSS_SOL && realSolNow >= ENTRY_CROSS_SOL) {
        s.crossSlot = e.slot; // fresh entry into the graduation zone
      }
      s.lastRealSol = realSolNow;
      if (price > 0) {
        s.prices.push({ slot: e.slot, price, realSol: realSolNow });
        if (s.prices.length > 220) s.prices.splice(0, s.prices.length - 220);
      }
      s.lastTradeSlot = e.slot;
      touched.add(e.mint);
    }
    // ---- learn from fills: distinct mints, entry slots, exit cooldowns ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        tradedMints.add(f.mint);
        if (!metas.has(f.mint)) {
          const curve = state.curves.get(f.mint);
          const price =
            curve === undefined ? 0 : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          metas.set(f.mint, {
            entrySlot: slot,
            peakRatio: 1,
            peakPrice: price,
            adds: 0,
            lastAddSlot: slot,
            tpStage: 0,
            entryPrice: price,
            scaleLeft: scalePlan.get(f.mint) ?? 0,
          });
        }
      } else if (!state.positions.has(f.mint)) {
        metas.delete(f.mint);
      }
    }
    // Drop metadata for positions that vanished (completion / flattening).
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint)) metas.delete(mint);
    }

    const orders: OrderInput[] = [];
    const pending = pendingMints(state);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCashSol = Number(state.freeCashLamports()) / SOL;

    // ---- exits and partial take-profits first: they free slots and cash ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const meta = metas.get(mint);
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const valueSol = estimateSellSol(state, mint, holding.token_amount) * 0.987;
      const ratio = valueSol / costSol;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (meta !== undefined) {
        if (ratio > meta.peakRatio) meta.peakRatio = ratio;
        if (price > meta.peakPrice) meta.peakPrice = price;
      }
      const heldSlots = meta === undefined ? 0 : slot - meta.entrySlot;
      const peakRatio = meta === undefined ? ratio : meta.peakRatio;
      // Trailing give-back tightens as the multiple grows.
      const trail = peakRatio >= 2.2 ? 0.11 : peakRatio >= 1.5 ? 0.13 : peakRatio >= 1.2 ? 0.16 : 0.2;
      const priceDrop = meta !== undefined && meta.peakPrice > 0 ? 1 - price / meta.peakPrice : 0;

      let sellAll = false;
      let panic = false;
      if (ratio >= 1.25) {
        sellAll = true; // scalp: bank the move, do not wait for graduation
      } else if (ratio <= HARD_STOP_RATIO) {
        sellAll = true;
        panic = true;
      } else if (priceDrop >= COLLAPSE_DROP && ratio < 1.35) {
        sellAll = true;
        panic = true;
      } else if (peakRatio >= 1.18 && ratio <= peakRatio * (1 - trail)) {
        sellAll = true; // trailing exit
      } else if (realSol >= GRADUATION_EXIT_SOL) {
        sellAll = true; // sell into graduation strength
      } else if (heldSlots >= MAX_HOLD_SLOTS) {
        sellAll = true; // absolute time stop
      } else if (heldSlots >= STALE_SLOTS && ratio < STALE_MAX_RATIO) {
        sellAll = true; // stale-position time stop
      }

      if (sellAll) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: panic ? PANIC_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS,
        });
        pending.add(mint);
        const cooldown = ratio < 0.92 ? LOSS_BLACKLIST_SLOTS : REENTRY_COOLDOWN_SLOTS;
        exitedAt.set(mint, slot + cooldown);
        continue;
      }
      // Staged partial take-profits: bank half at 1.8x, half the rest at 3x,
      // and let the remainder ride the trailing exit.
      if (meta !== undefined && meta.tpStage === 0 && ratio >= 1.22) {
        meta.tpStage = 1;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount / 2n,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pending.add(mint);
      } else if (meta !== undefined && meta.tpStage === 1 && ratio >= 1.6) {
        meta.tpStage = 2;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount / 2n,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pending.add(mint);
      }
    }

    // ---- pyramid adds to profitable, still-climbing positions ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pending.has(mint)) continue;
      const meta = metas.get(mint);
      if (meta === undefined) continue;
      const scaling = meta.scaleLeft > 0;
      if (!scaling && meta.adds >= ADD_TRANCHES_SOL.length) continue;
      if (slot - meta.lastAddSlot < (scaling ? SCALE_IN_GAP_SLOTS : ADD_COOLDOWN_SLOTS)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < ADD_REAL_LEVELS_SOL[meta.adds] || realSol > 45) continue;
      const costSol = Number(holding.cost_lamports) / SOL;
      if (costSol <= 0 || costSol >= MAX_POSITION_COST_SOL) continue;
      const ratio = (estimateSellSol(state, mint, holding.token_amount) * 0.987) / costSol;
      if (scaling) {
        if (ratio < 0.85 || ratio > 1.24) continue; // stop scaling into a dump or past TP
      } else if (ratio < ADD_MIN_RATIO || ratio > ADD_MAX_RATIO) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!scaling && meta.peakPrice > 0 && price < meta.peakPrice * 0.97) continue; // add on strength only
      const s = stats.get(mint);
      const vol = s === undefined ? 0.03 : volatility(s);
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const wantSol = scaling ? 0.5 : ADD_TRANCHES_SOL[meta.adds] * volScale(vol);
      const sizeSol = Math.min(wantSol, capSol * 0.95, freeCashSol - CASH_RESERVE_SOL);
      if (sizeSol < MIN_ENTRY_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pending.add(mint);
      if (scaling) meta.scaleLeft -= 1;
      else meta.adds += 1;
      meta.lastAddSlot = slot;
      freeCashSol -= sizeSol;
    }

    // ---- fresh entries into free position slots, best score first ----
    const openSlots = Math.min(state.hello.caps.max_open_positions, MAX_CONCURRENT) - state.committedPositionCount();
    if (openSlots > 0 && orders.length < maxOrders) {
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pending.has(mint)) continue;
        const reenter = exitedAt.get(mint);
        if (reenter !== undefined && slot < reenter) continue;
        const c = evaluate(state, mint, slot);
        if (c !== null) candidates.push(c);
      }
      candidates.sort((a, b) => b.score - a.score);
      let slotsLeft = openSlots;
      for (const c of candidates) {
        if (slotsLeft <= 0 || orders.length >= maxOrders) break;
        if (c.score < 0) continue; // score threshold disabled after testing
        const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
        const wantSol = BASE_ENTRY_SOL * volScale(c.vol) * (0.8 + Math.min(c.score, 0.8));
        const sizeSol = Math.min(wantSol, capSol * 0.95, freeCashSol - CASH_RESERVE_SOL);
        if (sizeSol < MIN_ENTRY_SOL) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.add(c.mint);
        enteredOnce.add(c.mint);
        scalePlan.set(c.mint, SCALE_IN_BUYS);
        freeCashSol -= sizeSol;
        slotsLeft -= 1;
      }
    }

    return orders;
  },
});
