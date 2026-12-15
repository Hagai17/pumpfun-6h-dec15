// Graduation-Zone Pyramid — a deterministic pump.fun paper-trading bot for
// make.fun's pumpfun-replay template (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`: 10 SOL of paper capital, at most 5 open
// positions, buys in one reply capped at 1% of a curve's real SOL reserve,
// 2-slot latency, and about 1.25% curve fees per side. Entries are ranked by
// net PnL on a forward 6-hour window; qualifying needs a round trip of at
// least 0.01 SOL on at least 20 coins and maximum drawdown of at most 50%.
//
// What the kit's 24-hour dev window showed: unconditional forward returns are
// negative after fees almost everywhere — fresh launches bleed, dips far below
// a coin's peak keep falling, and reserves above ~70 SOL (near completion)
// mean-revert hard. The one broad region with positive expectancy was the
// graduation approach zone: real reserve roughly 52-66 of the ~85 SOL needed
// to complete, price still near its peak, with broad recent buying. This bot
// trades only that zone, pyramids into strength in small tranches, and exits
// mechanically. A separate probe book fills the 20-coin guardrail cheaply.
//
// Determinism: no clock, no randomness, no environment. Every decision is a
// pure function of the batch stream, so both graded executions agree.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// --- main book parameters (chosen mid-region, not at the dev optimum) ---
const ZONE_LO = 52; // real SOL reserve: graduation approach zone
const ZONE_HI = 66;
const PEAK_FRAC = 0.8; // price must be within 20% of its observed peak
const MIN_AGE_SLOTS = 40; // slots since first seen
const MIN_TRADES = 25;
const FLOW_WIN = 75; // slots of signed flow considered
const FLOW_MIN = -1.5; // SOL of net flow over FLOW_WIN, worst tolerated
const MIN_BUYERS = 4; // distinct buyers over FLOW_WIN
const MOM_WIN = 25; // slots for the momentum check
const MOM_LO = -0.15; // no falling knives
const MOM_HI = 0.35; // no vertical chases
const STAKE = 0.5; // SOL, first tranche
const ADD = 0.42; // SOL, pyramid tranche
const ADD_GAP = 15; // slots between tranches
const MAX_COIN = 1.7; // SOL of cost per coin, all tranches
const MAX_MAIN = 4; // main positions; one slot stays free for probes
const TAKE_PROFIT = 0.16;
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.12; // trailing stop arms once up this much
const TRAIL = 0.14; // ... and exits this far below the peak value ratio
const RESERVE_EXIT = 36; // reserve collapsing out of the zone: leave
const MAX_HOLD = 450; // slots
const FLOW_EXIT = -6; // SOL net flow over FLOW_WIN while underwater: leave
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 10_000; // exits must not be refused
const MIN_FILL_FRAC = 0.6; // skip a buy the size cap would shrink below this

// --- guardrail probes ---
const PROBE_AMT = 0.012; // just above the 0.01 SOL round-trip minimum
const PROBE_RQ_LO = 6; // liquid enough to enter and leave cheaply
const PROBE_RQ_HI = 40; // stay out of the main book's hunting ground
const DISTINCT_TARGET = 22; // guardrail is 20; two spare
const WINDOW_SEC = 6 * 3600; // the final window is 6 hours
const PACE_FRACTION = 0.75; // reach the target by 75% of the window
const URGENT_FRACTION = 0.8; // after this, probes run two at a time

interface FlowTick { slot: number; amt: number; buyer: string | null }
interface HistTick { slot: number; price: number }
interface Coin {
  firstSlot: number;
  trades: number;
  peak: number;
  flow: FlowTick[];
  hist: HistTick[];
}
interface Meta {
  probe: boolean;
  entrySlot: number;
  lastBuySlot: number;
  entryPrice: number;
  peakRatio: number;
}

const coins = new Map<string, Coin>();
const meta = new Map<string, Meta>();
const attemptedMain = new Set<string>(); // main buy sent, awaiting its fill
const mainDone = new Set<string>(); // main round trip finished: never again
const boughtBig = new Set<string>(); // filled buys of at least 0.01 SOL
const roundTripped = new Set<string>(); // ... that also sold: guardrail coins
const everTraded = new Set<string>(); // any filled buy (probe exclusion)
let firstTs = 0;

function coinOf(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { firstSlot: slot, trades: 0, peak: 0, flow: [], hist: [] };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function reserveOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

// The harness caps one reply's buys on a mint at 1% of its real reserve.
// Size to the cap instead of sending an order it would reject whole; skip
// when the cap would shrink the tranche below MIN_FILL_FRAC of intent.
function cappedBuy(state: BotState, mint: string, wantSol: number): bigint | null {
  const cap = state.maxBuyLamports(mint);
  const want = BigInt(Math.floor(wantSol * SOL));
  const amt = cap < want ? cap : want;
  if (amt < BigInt(Math.floor(wantSol * MIN_FILL_FRAC * SOL))) return null;
  return amt;
}

function flowStats(c: Coin, slot: number): { net: number; buyers: number } {
  while (c.flow.length && c.flow[0].slot < slot - FLOW_WIN) c.flow.shift();
  let net = 0;
  const buyers = new Set<string>();
  for (const f of c.flow) {
    net += f.amt;
    if (f.buyer) buyers.add(f.buyer);
  }
  return { net, buyers: buyers.size };
}

function momentum(c: Coin, slot: number, price: number): number {
  while (c.hist.length > 1 && c.hist[1].slot <= slot - MOM_WIN) c.hist.shift();
  const old = c.hist.length && c.hist[0].slot <= slot - MOM_WIN ? c.hist[0].price : 0;
  return old > 0 ? price / old - 1 : 0;
}

function inZone(state: BotState, mint: string, slot: number): boolean {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (!c || !curve || curve.complete) return false;
  const rq = reserveOf(state, mint);
  if (rq < ZONE_LO || rq > ZONE_HI) return false;
  if (slot - c.firstSlot < MIN_AGE_SLOTS || c.trades < MIN_TRADES) return false;
  const price = priceOf(state, mint);
  if (price <= 0 || price < PEAK_FRAC * c.peak) return false;
  const { net, buyers } = flowStats(c, slot);
  if (net < FLOW_MIN || buyers < MIN_BUYERS) return false;
  const mom = momentum(c, slot, price);
  return mom >= MOM_LO && mom <= MOM_HI;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  // Fold this batch's events into per-coin statistics.
  const touched: string[] = [];
  const touchedSet = new Set<string>();
  for (const e of batch.events) {
    const ts = Number(e.timestamp);
    if (ts > 0 && firstTs === 0) firstTs = ts;
    if (!touchedSet.has(e.mint)) {
      touchedSet.add(e.mint);
      touched.push(e.mint);
    }
    const c = coinOf(e.mint, slot);
    if (e.event === 'TradeEvent') {
      c.trades += 1;
      const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
      if (price > c.peak) c.peak = price;
      const q = Number(e.quote_amount) / SOL;
      c.flow.push({ slot, amt: e.is_buy ? q : -q, buyer: e.is_buy ? e.user : null });
      c.hist.push({ slot, price });
      while (c.hist.length && c.hist[0].slot < slot - 300) c.hist.shift();
    }
  }
  // Fold fills: guardrail bookkeeping and retry clearing.
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy') {
      everTraded.add(f.mint);
      if (Number(f.quote_lamports) >= 0.01 * SOL) boughtBig.add(f.mint);
      const m = meta.get(f.mint);
      if (m && m.entrySlot === 0) m.entrySlot = slot;
    } else if (f.status === 'filled' && f.side === 'sell') {
      if (boughtBig.has(f.mint)) roundTripped.add(f.mint);
      const m = meta.get(f.mint);
      if (m && !m.probe) mainDone.add(f.mint);
      if (!state.positions.has(f.mint)) meta.delete(f.mint);
    } else if (f.side === 'buy') {
      // Rejected or failed buy: nothing traded, allow a fresh attempt. A
      // failed pyramid add also rewinds its gap timer so it can retry on
      // the coin's next trade instead of waiting out the full gap.
      attemptedMain.delete(f.mint);
      const m = meta.get(f.mint);
      if (state.positions.has(f.mint) && m) m.lastBuySlot = slot - ADD_GAP;
      else meta.delete(f.mint);
    }
  }

  const orders: OrderInput[] = [];
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  let free = Number(state.freeCashLamports()) / SOL;
  const tx = Number(state.txFeeLamports()) / SOL;

  // 1) Exits, every batch, for every held position.
  for (const [mint, holding] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const m = meta.get(mint);
    const price = priceOf(state, mint);
    const cost = Number(holding.cost_lamports) / SOL;
    const value = (Number(holding.token_amount) * price * 0.9875) / SOL;
    const ratio = cost > 0 ? value / cost : 1;
    if (m) m.peakRatio = Math.max(m.peakRatio, ratio);
    let sell = false;
    if (m?.probe) sell = true; // probes leave as soon as the buy lands
    else if (ratio >= 1 + TAKE_PROFIT || ratio <= 1 + STOP_LOSS) sell = true;
    else if (m && m.peakRatio >= 1 + TRAIL_ARM && ratio <= m.peakRatio * (1 - TRAIL)) sell = true;
    else if (reserveOf(state, mint) < RESERVE_EXIT) sell = true;
    else if (m && m.entrySlot > 0 && slot - m.entrySlot > MAX_HOLD) sell = true;
    else {
      const c = coins.get(mint);
      if (c && ratio < 1 && flowStats(c, slot).net < FLOW_EXIT) sell = true;
    }
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      pendingMints.add(mint);
      free -= tx;
    }
  }

  // 2) Pyramid adds and fresh main entries, on coins that traded this batch,
  //    richest reserve first so scarce slots go to the deepest curves.
  let mainCount = 0;
  for (const [mint] of state.positions) if (!meta.get(mint)?.probe) mainCount += 1;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && !meta.get(p.order.mint)?.probe && !state.positions.has(p.order.mint)) mainCount += 1;
  }
  const candidates = touched
    .filter((mint) => !pendingMints.has(mint))
    .sort((a, b) => reserveOf(state, b) - reserveOf(state, a));
  for (const mint of candidates) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const holding = state.positions.get(mint);
    const m = meta.get(mint);
    if (holding && m && !m.probe) {
      const cost = Number(holding.cost_lamports) / SOL;
      const price = priceOf(state, mint);
      if (
        cost < MAX_COIN &&
        slot - m.lastBuySlot >= ADD_GAP &&
        price >= m.entryPrice * 0.99 &&
        inZone(state, mint, slot) &&
        free > ADD + tx
      ) {
        const amt = cappedBuy(state, mint, Math.min(ADD, MAX_COIN - cost));
        if (amt !== null) {
          orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: BUY_SLIPPAGE_BPS });
          m.lastBuySlot = slot;
          pendingMints.add(mint);
          free -= Number(amt) / SOL + tx;
        }
      }
      continue;
    }
    if (holding || mainCount >= MAX_MAIN || free < STAKE + tx + 0.1) continue;
    if (mainDone.has(mint) || attemptedMain.has(mint)) continue;
    if (!inZone(state, mint, slot)) continue;
    const amt = cappedBuy(state, mint, STAKE);
    if (amt === null) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: BUY_SLIPPAGE_BPS });
    meta.set(mint, { probe: false, entrySlot: 0, lastBuySlot: slot, entryPrice: priceOf(state, mint), peakRatio: 1 });
    attemptedMain.add(mint);
    pendingMints.add(mint);
    mainCount += 1;
    free -= Number(amt) / SOL + tx;
  }

  // 3) Guardrail probes on a time pace: distinct round trips should reach
  //    the target by PACE_FRACTION of the 6-hour window. Main-book coins
  //    count too, so probes only fill the shortfall. Late in the window the
  //    pace gives way to urgency: two probes may run at once so a slow start
  //    or a run of failed probe buys cannot strand the guardrail.
  const nowTs = batch.events.length ? Number(batch.events[batch.events.length - 1].timestamp) : firstTs;
  const elapsed = firstTs > 0 && nowTs > firstTs ? nowTs - firstTs : 0;
  const urgent = elapsed > URGENT_FRACTION * WINDOW_SEC;
  const want = urgent
    ? DISTINCT_TARGET
    : Math.min(DISTINCT_TARGET, Math.floor((DISTINCT_TARGET * elapsed) / (PACE_FRACTION * WINDOW_SEC)) + 1);
  const have = new Set<string>([...roundTripped, ...state.positions.keys()]);
  for (const p of state.pending.values()) if (p.order.side === 'buy') have.add(p.order.mint);
  let probesOpen = 0;
  for (const m of meta.values()) if (m.probe) probesOpen += 1;
  const maxProbes = urgent ? 2 : 1;
  let committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
  while (
    have.size < want &&
    probesOpen < maxProbes &&
    committed < state.hello.caps.max_open_positions &&
    orders.length < state.hello.caps.max_orders_per_batch &&
    free > PROBE_AMT + tx
  ) {
    let best: string | null = null;
    let bestRq = 0;
    for (const mint of touched) {
      if (pendingMints.has(mint) || everTraded.has(mint) || state.positions.has(mint)) continue;
      if (meta.has(mint)) continue; // a probe already sent this batch
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rq = reserveOf(state, mint);
      if (rq >= PROBE_RQ_LO && rq <= PROBE_RQ_HI && rq > bestRq) {
        best = mint;
        bestRq = rq;
      }
    }
    if (!best) break;
    const amt = cappedBuy(state, best, PROBE_AMT);
    if (amt === null) break;
    orders.push({ side: 'buy', mint: best, quote_lamports: amt, max_slippage_bps: BUY_SLIPPAGE_BPS });
    meta.set(best, { probe: true, entrySlot: 0, lastBuySlot: slot, entryPrice: priceOf(state, best), peakRatio: 1 });
    pendingMints.add(best);
    have.add(best);
    probesOpen += 1;
    committed += 1;
    free -= Number(amt) / SOL + tx;
  }
  return orders;
}

await runBot({ onBatch });
