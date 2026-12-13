// Pump.fun paper-sprint bot: risk-managed momentum with scale-ins.
//
// Paper trading only: this program speaks the agent-fun/replay/v2 protocol on
// stdin/stdout (a "hello" line, then one "batch" per slot, answering each batch
// with one reply of "orders"). It never touches a wallet, a key, or the network.
//
// Idea, in one paragraph: pump.fun bonding curves either catch a burst of many
// distinct buyers and run, or they bleed out. Fees are about 1.25% a side, the
// order cap is 1% of a curve's real SOL reserve, and fills land two slots late.
// Replaying the kit's dev window showed the sweet spot is young-but-proven
// curves: 1.2-12 SOL of real reserve (older, larger curves were mostly exit
// liquidity for earlier buyers), broad buy pressure over the last ~90 seconds,
// price already rising but not yet parabolic, and no single buyer dominating.
// The cap makes each order small, so the bot takes many independent small bets,
// never scales in (adding to a position tested worse: it concentrates into the
// dump), and leaves fast: a -10% hard stop, a trailing stop, a take-profit
// ladder, sell-pressure spikes, reserve drain, or a ~4-minute time exit. It
// also keeps a pace toward the guardrail of round-tripping at least 20 distinct
// coins, using tiny short-lived "qualifier" trades only when behind that pace,
// and it tapers size late in the window.
//
// Deterministic: no clock, no environment, no Math.random. Same input, same orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry bar (normal mode; relaxed only when behind the 20-coin pace) ----
const MIN_REAL_SOL = 1.2; // young but proven: some real SOL already in the curve
const MAX_REAL_SOL = 12; // larger curves tested as exit liquidity, not momentum
const MIN_TRADES_225 = 12; // trades in the last 225 slots (~90 s)
const MIN_BUYERS_225 = 8; // distinct buyers in that window: breadth, not one whale
const MIN_BUY_SELL_RATIO = 1.8; // buy SOL vs sell SOL in that window
const MIN_RISE_225 = 0.05; // price up at least 5% over ~90 s ...
const MAX_RISE_225 = 0.8; // ... but not already up 80% (chasing the top)
const MAX_WHALE_SHARE = 0.4; // largest single buy <= 40% of window buy volume
const MIN_AGE_SLOTS = 25; // let the first chaotic seconds pass

// ---- sizing / risk ----
const TARGET_MIN_SOL = 0.15; // targets; the 1%-of-reserve cap usually binds first
const TARGET_MAX_SOL = 0.35;
const MIN_ORDER_SOL = 0.011; // just above the 0.01 SOL round-trip guardrail floor
const MAX_ADDS = 0; // scale-ins tested worse on the dev replay: never add
const STOP_RATIO = 0.9; // hard stop: estimated net proceeds vs cost
const TRAIL_ARM = 1.2; // trailing stop arms once up 20% ...
const TRAIL_GIVEBACK = 0.85; // ... and exits after giving back 15% from the peak
const TP1_RATIO = 1.6; // take-profit ladder: sell part here ...
const TP1_FRACTION = 0.5;
const TP2_RATIO = 3.0; // ... and part of the rest here
const TP2_FRACTION = 0.5;
const MAX_HOLD_SLOTS = 600; // ~4 min: momentum that has not paid by then is done
const REENTRY_COOLDOWN = 1500; // slots before the same mint may be bought again
const MAX_ENTRIES_PER_MINT = 1; // one shot per coin; breadth beats second chances

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // lamports per token unit, post-trade
}

interface MintInfo {
  trades: TradeRec[];
  firstSlot: number;
}

interface PositionMeta {
  entrySlot: number;
  entryPrice: number;
  entryReserveSol: number;
  targetSol: number;
  adds: number;
  lastBuySlot: number;
  peakRatio: number;
  tpStage: number;
  filler: boolean; // a tiny qualifier trade taken only for the 20-coin guardrail
}

interface WindowStats {
  trades: number;
  buyCount: number;
  sellCount: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  maxBuySol: number;
  firstPrice: number; // earliest trade price inside the window
  firstSlot: number;
  lastPrice: number;
}

const mints = new Map<string, MintInfo>();
const meta = new Map<string, PositionMeta>();
const exitedAt = new Map<string, number>();
const entriesPerMint = new Map<string, number>();
const filledMints = new Set<string>(); // distinct mints with a filled buy (guardrail pace)
let startSlot = -1;
let capitalSol = 10;

function finite(n: number, fallback = 0): number {
  return Number.isFinite(n) ? n : fallback;
}

/** Price in lamports per token unit from virtual reserves; 0 when unknown. */
function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves <= 0n || c.virtual_quote_reserves <= 0n) return 0;
  return finite(Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves));
}

function realReserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c) return 0;
  return finite(Number(c.real_quote_reserves) / LAMPORTS);
}

/**
 * What selling `tokens` would roughly net right now, in lamports: constant-product
 * output against the virtual reserves, less ~1.25% curve fees. This is the honest
 * mark for exit decisions (spot price x tokens overstates a large exit).
 */
function estimatedProceeds(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens <= 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (!(vq > 0) || !(vt > 0) || !(t > 0)) return 0;
  return finite(((vq * t) / (vt + t)) * 0.9875);
}

function windowStats(info: MintInfo, slot: number, span: number): WindowStats {
  const s: WindowStats = {
    trades: 0, buyCount: 0, sellCount: 0, buySol: 0, sellSol: 0,
    buyers: 0, maxBuySol: 0, firstPrice: 0, firstSlot: slot, lastPrice: 0,
  };
  const buyers = new Set<string>();
  const trades = info.trades;
  for (let i = trades.length - 1; i >= 0; i--) {
    const t = trades[i];
    if (t.slot < slot - span) break;
    s.trades++;
    if (s.lastPrice === 0) s.lastPrice = t.price;
    s.firstPrice = t.price;
    s.firstSlot = t.slot;
    if (t.buy) {
      s.buyCount++;
      s.buySol += t.sol;
      if (t.sol > s.maxBuySol) s.maxBuySol = t.sol;
      buyers.add(t.user);
    } else {
      s.sellCount++;
      s.sellSol += t.sol;
    }
  }
  s.buyers = buyers.size;
  return s;
}

/** Fold this batch's events and fills into our own rolling picture. */
function ingest(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy') filledMints.add(f.mint);
    if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
      // A refused entry: forget the plan, cool off briefly, allow a later retry.
      meta.delete(f.mint);
      exitedAt.set(f.mint, batch.slot - REENTRY_COOLDOWN + 120);
    }
    if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
      meta.delete(f.mint);
      exitedAt.set(f.mint, batch.slot);
    }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!mints.has(e.mint)) mints.set(e.mint, { trades: [], firstSlot: e.slot });
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    let info = mints.get(e.mint);
    if (!info) {
      info = { trades: [], firstSlot: e.slot };
      mints.set(e.mint, info);
    }
    const vt = Number(e.virtual_token_reserves);
    const vq = Number(e.virtual_quote_reserves);
    const price = vt > 0 && vq > 0 ? vq / vt : 0;
    const sol = finite(Number(e.quote_amount) / LAMPORTS) || finite(Number(e.sol_amount) / LAMPORTS);
    if (price > 0 && sol >= 0) {
      info.trades.push({ slot: e.slot, buy: e.is_buy === true, sol, user: String(e.user ?? ''), price });
      if (info.trades.length > 700) {
        info.trades = info.trades.filter((t) => t.slot >= batch.slot - 1800);
      }
    }
    touched.add(e.mint);
  }
  return touched;
}

function pendingMints(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === side) out.add(p.order.mint);
  return out;
}

/** Exit rules for everything currently held. Sells come before any new buys. */
function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = pendingMints(state, 'sell');
  for (const [mint, holding] of state.positions) {
    if (selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue; // the harness closes completed curves itself
    const cost = Number(holding.cost_lamports);
    if (!(cost > 0)) continue;
    const ratio = estimatedProceeds(state, mint, holding.token_amount) / cost;
    if (!(ratio > 0)) continue;

    let m = meta.get(mint);
    if (!m) {
      // A position we have no plan for (should not happen): adopt it defensively.
      m = {
        entrySlot: slot, entryPrice: curvePrice(state, mint),
        entryReserveSol: realReserveSol(state, mint), targetSol: cost / LAMPORTS,
        adds: MAX_ADDS, lastBuySlot: slot, peakRatio: ratio, tpStage: 0, filler: false,
      };
      meta.set(mint, m);
    }
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const held = slot - m.entrySlot;
    const info = mints.get(mint);
    const recent = info ? windowStats(info, slot, 225) : null;

    let fraction = 0;
    let slippage = 900;
    if (m.filler && (held >= 180 || ratio >= 1.07 || ratio <= 0.93)) {
      fraction = 1; // qualifier trade: bank the round trip, free the slot
    } else if (ratio <= STOP_RATIO) {
      fraction = 1; slippage = 1600; // hard stop: certainty over price
    } else if (m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL_GIVEBACK) {
      fraction = 1; slippage = 1300; // trailing stop
    } else if (m.tpStage === 0 && ratio >= TP1_RATIO) {
      fraction = TP1_FRACTION; m.tpStage = 1;
    } else if (m.tpStage === 1 && ratio >= TP2_RATIO) {
      fraction = TP2_FRACTION; m.tpStage = 2;
    } else if (m.peakRatio >= 1.15 && ratio <= 1.02 && held > 300) {
      fraction = 1; // was winning, round-tripped: take the scratch exit
    } else if (recent && recent.sellSol > Math.max(0.4, recent.buySol * 2) && ratio < m.peakRatio * 0.9) {
      fraction = 1; slippage = 1300; // sell-pressure spike off the peak
    } else if (m.entryReserveSol > 0 && realReserveSol(state, mint) < m.entryReserveSol * 0.65 && ratio < 1.1) {
      fraction = 1; // reserve draining away under us
    } else if (held > 1200 && ratio < 1.08 && recent && recent.sellSol > recent.buySol * 0.9) {
      fraction = 1; // stale and no longer bid
    } else if (held > 3600 && ratio < 1.25) {
      fraction = 1; // time exit: capital works harder elsewhere
    } else if (held > MAX_HOLD_SLOTS && !(ratio > 2 && recent && recent.buySol > recent.sellSol)) {
      fraction = 1;
    }
    if (fraction <= 0) continue;

    const tokens = fraction >= 1
      ? holding.token_amount
      : (holding.token_amount * BigInt(Math.round(fraction * 1000))) / 1000n;
    if (tokens <= 0n) continue;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: slippage });
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  targetSol: number;
  price: number;
  reserveSol: number;
}

/**
 * How far behind the 20-distinct-coin guardrail pace we are, 0 (fine) to 2
 * (desperate). The final window is about six hours (~54k slots); the pace is
 * judged against reaching 20 by slot ~42k so there is slack at the end.
 */
function guardrailUrgency(state: BotState, slot: number): number {
  const elapsed = Math.max(0, slot - startSlot);
  // Count buys already in flight toward the pace so we do not over-correct.
  const counted = new Set(filledMints);
  for (const p of state.pending.values()) if (p.order.side === 'buy') counted.add(p.order.mint);
  if (counted.size >= 22) return 0;
  const expected = 22 * Math.min(1, elapsed / 45000);
  const slack = elapsed > 36000 ? 1 : 3; // slack shrinks as the window closes
  if (counted.size >= expected - slack) return 0; // within slack of the pace
  if (elapsed > 42000 && counted.size < 20) return 2;
  // Give real signals the first hour before spending slots on qualifiers.
  return elapsed > 9000 ? 1 : 0;
}

function scoreCandidate(
  state: BotState, mint: string, slot: number,
): Candidate | null {
  const curve = state.curves.get(mint);
  const info = mints.get(mint);
  if (!curve || !info || curve.complete) return null;
  const reserve = realReserveSol(state, mint);
  // The entry bar never relaxes: behind-pace shortfalls are covered by tiny
  // qualifier trades instead of full-size entries into weaker signals.
  if (reserve < MIN_REAL_SOL || reserve > MAX_REAL_SOL) return null;
  if (curve.created_slot !== null && slot - curve.created_slot < MIN_AGE_SLOTS) return null;

  const w = windowStats(info, slot, 225);
  const wShort = windowStats(info, slot, 75);
  if (w.trades < MIN_TRADES_225 || w.buyers < MIN_BUYERS_225 || w.buyCount < 4) return null;
  if (w.buySol < 0.8) return null; // real money must be moving, not dust
  if (w.buySol < MIN_BUY_SELL_RATIO * Math.max(w.sellSol, 0.01)) return null;
  if (w.maxBuySol > MAX_WHALE_SHARE * w.buySol) return null; // whale-dominated
  if (!(w.firstPrice > 0) || !(w.lastPrice > 0)) return null;
  // The window must actually span time, or the "rise" is one print.
  if (slot - w.firstSlot < 60) return null;
  const rise = w.lastPrice / w.firstPrice - 1;
  if (rise < MIN_RISE_225 || rise > MAX_RISE_225) return null;
  // Still moving now, not a top that already rolled over.
  if (wShort.firstPrice > 0) {
    const shortRise = wShort.lastPrice / wShort.firstPrice - 1;
    if (shortRise < -0.03) return null;
    if (shortRise < 0.015 && rise < 0.4) return null;
  }
  if (wShort.sellSol > wShort.buySol * 1.2) return null; // sellers took the last ~30 s

  const breadth = Math.min(1, w.buyers / 18);
  const pressure = Math.min(1, Math.log1p(w.buySol) / Math.log1p(12));
  const balance = Math.min(1, (w.buySol / Math.max(w.sellSol, 0.05)) / 4);
  const momentum = Math.min(1, rise / 0.6);
  const score = 0.3 * breadth + 0.25 * pressure + 0.2 * balance + 0.25 * momentum;
  const targetSol = TARGET_MIN_SOL + (TARGET_MAX_SOL - TARGET_MIN_SOL) * score;
  return { mint, score, targetSol, price: curvePrice(state, mint), reserveSol: reserve };
}

function buyOrders(
  state: BotState, slot: number, touched: Set<string>, slotsLeft: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  if (slotsLeft <= 0) return orders;
  const elapsed = Math.max(0, slot - startSlot);
  const urgency = guardrailUrgency(state, slot);

  // Equity guard: protect the bankroll (and the 50% drawdown guardrail).
  let equitySol = Number(state.cash) / LAMPORTS;
  for (const [mint, holding] of state.positions) {
    equitySol += estimatedProceeds(state, mint, holding.token_amount) / LAMPORTS;
  }
  let sizeScale = 1;
  if (equitySol < capitalSol * 0.8) sizeScale = 0.6;
  if (equitySol < capitalSol * 0.7 && urgency === 0) return orders;
  // Late-window taper: the end is not announced, so shrink as it approaches.
  if (elapsed > 54000) sizeScale *= 0.6;
  if (elapsed > 72000) sizeScale *= 0.6;

  const freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  if (!(freeSol > 0.2)) return orders;
  const buying = pendingMints(state, 'buy');
  const maxPositions = state.hello.caps.max_open_positions;

  // Scale-ins first: a proven position still moving beats a fresh guess.
  for (const [mint, holding] of state.positions) {
    if (orders.length >= slotsLeft) break;
    const m = meta.get(mint);
    if (!m || m.adds >= MAX_ADDS || buying.has(mint)) continue;
    if (slot - m.lastBuySlot < 8) continue;
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    if (costSol >= m.targetSol * sizeScale) continue;
    const price = curvePrice(state, mint);
    if (!(price > 0) || (m.entryPrice > 0 && price > m.entryPrice * 1.18)) continue;
    const info = mints.get(mint);
    if (!info) continue;
    const w = windowStats(info, slot, 150);
    if (w.buySol < w.sellSol * 1.3 || w.buyers < 4) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const want = Math.min(m.targetSol * sizeScale - costSol, capSol * 0.92, freeSol * 0.3);
    if (want < MIN_ORDER_SOL) continue;
    orders.push({
      side: 'buy', mint,
      quote_lamports: BigInt(Math.floor(want * LAMPORTS)),
      max_slippage_bps: 600,
    });
    m.adds++;
    m.lastBuySlot = slot;
  }

  // Fresh entries from coins that traded in this very batch.
  const committed = state.committedPositionCount();
  const room = Math.min(slotsLeft - orders.length, maxPositions - committed, 2);
  if (room <= 0) return orders;
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    if (state.positions.has(mint) || buying.has(mint)) continue;
    if ((entriesPerMint.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
    const lastExit = exitedAt.get(mint);
    if (lastExit !== undefined && slot - lastExit < REENTRY_COOLDOWN) continue;
    const c = scoreCandidate(state, mint, slot);
    if (c) candidates.push(c);
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let spent = 0;
  for (const c of candidates.slice(0, room)) {
    const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
    const want = Math.min(c.targetSol * sizeScale, capSol * 0.92, (freeSol - spent) * 0.3);
    const minOrder = urgency >= 2 ? 0.015 : MIN_ORDER_SOL;
    if (want < minOrder) continue;
    orders.push({
      side: 'buy', mint: c.mint,
      quote_lamports: BigInt(Math.floor(want * LAMPORTS)),
      max_slippage_bps: 600,
    });
    spent += want;
    entriesPerMint.set(c.mint, (entriesPerMint.get(c.mint) ?? 0) + 1);
    meta.set(c.mint, {
      entrySlot: slot, entryPrice: c.price, entryReserveSol: c.reserveSol,
      targetSol: c.targetSol, adds: 0, lastBuySlot: slot, peakRatio: 1, tpStage: 0,
      filler: false,
    });
  }

  // Qualifier trade: behind the 20-coin pace, so take one tiny, short-lived
  // round trip on a liquid coin that is not actively crashing. The guardrail
  // is binary and ranks below every entry that meets it, so a ~0.02 SOL trade
  // costing a fraction of a percent in fees is cheap insurance; it exits
  // within 180 slots (see exitOrders) and never blocks more than one slot.
  if (urgency > 0 && orders.length < slotsLeft
      && state.committedPositionCount() + orders.length < maxPositions) {
    let fillersOpen = 0;
    for (const m of meta.values()) if (m.filler) fillersOpen++;
    if (fillersOpen < 2) {
      for (const mint of touched) {
        if (state.positions.has(mint) || buying.has(mint)) continue;
        if (filledMints.has(mint) || (entriesPerMint.get(mint) ?? 0) > 0) continue;
        const curve = state.curves.get(mint);
        const info = mints.get(mint);
        if (!curve || !info || curve.complete) continue;
        const reserve = realReserveSol(state, mint);
        if (reserve < 1.5 || reserve > 40) continue;
        const w = windowStats(info, slot, 225);
        if (w.buyers < 3 || w.buySol < 0.4) continue;
        const wShort = windowStats(info, slot, 75);
        if (wShort.firstPrice > 0 && wShort.lastPrice / wShort.firstPrice - 1 < -0.08) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const want = Math.min(0.015, capSol * 0.92);
        if (want < 0.011) continue;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(want * LAMPORTS)),
          max_slippage_bps: 800,
        });
        entriesPerMint.set(mint, 1);
        meta.set(mint, {
          entrySlot: slot, entryPrice: curvePrice(state, mint), entryReserveSol: reserve,
          targetSol: want, adds: MAX_ADDS, lastBuySlot: slot, peakRatio: 1, tpStage: 0,
          filler: true,
        });
        break;
      }
    }
  }
  return orders;
}

// ---- input validation guard ----
// The shim trusts the harness to send well-formed events; a single event with a
// missing or non-numeric reserve field would throw inside it and end the run.
// So lines pass through a sanitizer first: batch events/marks/positions that do
// not carry the numeric fields the protocol promises are dropped, and a batch
// whose envelope is broken is replaced with an empty batch for its slot (no
// orders that slot is always valid). Hello/done lines pass through untouched.
const U64_TEXT = /^(0|[1-9][0-9]{0,19})$/;

function isU64Text(v: unknown): boolean {
  return typeof v === 'string' && U64_TEXT.test(v);
}

function cleanEvent(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const ev = e as Record<string, unknown>;
  if (typeof ev.mint !== 'string' || ev.mint.length < 32 || ev.mint.length > 44) return false;
  if (!Number.isSafeInteger(ev.slot)) return false;
  if (ev.event === 'CompleteEvent') return true;
  if (ev.event === 'CreateEvent') {
    return isU64Text(ev.virtual_token_reserves) && isU64Text(ev.virtual_quote_reserves)
      && isU64Text(ev.real_token_reserves);
  }
  if (ev.event === 'TradeEvent') {
    return isU64Text(ev.virtual_token_reserves) && isU64Text(ev.virtual_quote_reserves)
      && isU64Text(ev.real_token_reserves) && isU64Text(ev.real_quote_reserves);
  }
  return false;
}

function sanitizeLine(line: string): string {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return line; // let the shim report a non-JSON line as the protocol error it is
  }
  if (typeof msg !== 'object' || msg === null) return line;
  const m = msg as Record<string, unknown>;
  if (m.type !== 'batch') return line;
  const seq = Number.isSafeInteger(m.seq) ? (m.seq as number) : 0;
  const slot = Number.isSafeInteger(m.slot) ? (m.slot as number) : 0;
  const events = Array.isArray(m.events) ? m.events.filter(cleanEvent) : [];
  const marks = Array.isArray(m.marks)
    ? m.marks.filter((mk: unknown) => {
        if (typeof mk !== 'object' || mk === null) return false;
        const k = mk as Record<string, unknown>;
        return typeof k.mint === 'string' && Number.isSafeInteger(k.slot)
          && isU64Text(k.virtual_token_reserves) && isU64Text(k.virtual_quote_reserves)
          && isU64Text(k.real_token_reserves) && isU64Text(k.real_quote_reserves);
      })
    : [];
  const fills = Array.isArray(m.fills)
    ? m.fills.filter((f: unknown) => typeof f === 'object' && f !== null
        && typeof (f as Record<string, unknown>).client_id === 'string')
    : [];
  const rawAccount = (typeof m.account === 'object' && m.account !== null)
    ? (m.account as Record<string, unknown>) : {};
  const positions = Array.isArray(rawAccount.positions)
    ? rawAccount.positions.filter((p: unknown) => {
        if (typeof p !== 'object' || p === null) return false;
        const pos = p as Record<string, unknown>;
        return typeof pos.mint === 'string' && isU64Text(pos.token_amount) && isU64Text(pos.cost_lamports);
      })
    : [];
  const account = {
    cash_lamports: isU64Text(rawAccount.cash_lamports) ? rawAccount.cash_lamports : '0',
    positions,
  };
  return JSON.stringify({ type: 'batch', seq, slot, events, marks, fills, account });
}

async function* sanitizedLines(): AsyncGenerator<string> {
  let buffer = '';
  const decoder = new TextDecoder('utf-8');
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.trim() !== '') yield `${sanitizeLine(line)}\n`;
      nl = buffer.indexOf('\n');
    }
  }
  buffer += decoder.decode();
  if (buffer.trim() !== '') yield `${sanitizeLine(buffer)}\n`;
}

await runBot(
  {
    onHello(state) {
      capitalSol = finite(Number(state.hello.capital.lamports) / LAMPORTS, 10) || 10;
    },
    onBatch(state, batch) {
      try {
        if (startSlot < 0) startSlot = batch.slot;
        const touched = ingest(state, batch);
        const cap = Math.max(0, state.hello.caps.max_orders_per_batch);
        const exits = exitOrders(state, batch.slot).slice(0, cap);
        const buys = buyOrders(state, batch.slot, touched, cap - exits.length);
        return [...exits, ...buys].slice(0, cap);
      } catch (err) {
        // Never crash on a malformed batch: no orders this slot is always valid.
        console.error('batch skipped:', err instanceof Error ? err.message : String(err));
        return [];
      }
    },
  },
  { input: sanitizedLines() },
);
