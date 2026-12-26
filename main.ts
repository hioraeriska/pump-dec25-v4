// Flow-press pump replay bot: hello, batch, orders and slot are the whole world here.
// Deterministic: decisions use only slot, events, marks and fills from each batch.
// Dip-ladder adds press a proven coin on a shallow pullback while net flow
// stays positive; harvest, stop, trail and time exits bound every position.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const FLOW_WINDOW = 180;
const HARVEST_REAL = 75;
const POS_CAP_MIN = 12;
const POS_CAP_FRAC = 0.44;
const ADD_EVERY = 2;
const ADD_FRAC = 0.0099;
const TIME_STOP = 2500;
const SHARE_MIN = 0.85;
const CONC_TOPK = 5;
const ADD_FLOW_MIN = 4;
const ENTRY_SIZE = 0.03;
const PROBE_NET = 12;
const SECOND_NET = 25;
const STOP_RATIO = 0.8;
const BANK_REAL = 68;
const BANK_FRAC = 0;
const TRAIL_FRAC = 0.55;
const TRAIL_ARM = 1.2;
const ADD_RATIO_MIN = 1;
const MAX_ATTEMPTS = 2;
const REENTRY_COOLDOWN = 120;
const DIP_ADD = 1;
const DIP_RATIO_MIN = 0.7;
const DIP_MAX = 0.60;
const DIP_MIN = 0.02;
const DIP_NET_MIN = 0;
const BREADTH_MIN = 0;
const CONC_BOOST = 1;
const PACER_TARGET = 26;
const BUY_SLIP = 100;
const SELL_SLIP = 1000;
const ADD_REAL_MIN = 10;

interface FlowRec { slot: number; net: number; buy: number; user: string }
interface MintInfo {
  created: number | null;
  queue: FlowRec[];
  head: number;
  net: number;
  buy: number;
  sell: number;
  buyers: Map<string, number>;
  attempts: number;
  lastExitSlot: number;
  lastBuySlot: number;
  peakRatio: number;
  peakPrice: number;
  entrySlot: number;
  pacer: boolean;
  banked: boolean;
  harvested: boolean;
}

const infos = new Map<string, MintInfo>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const roundTripped = new Set<string>();
let pacerBuys = 0;
let firstSlot = -1;

function info(mint: string): MintInfo {
  let m = infos.get(mint);
  if (!m) {
    m = {
      created: null, queue: [], head: 0, net: 0, buy: 0, sell: 0,
      buyers: new Map(), attempts: 0, lastExitSlot: -100000,
      lastBuySlot: -100000, peakRatio: 0, peakPrice: 0,
      entrySlot: -1, pacer: false, banked: false, harvested: false,
    };
    infos.set(mint, m);
  }
  return m;
}

function prune(m: MintInfo, slot: number): void {
  const cutoff = slot - FLOW_WINDOW;
  while (m.head < m.queue.length && m.queue[m.head].slot <= cutoff) {
    const r = m.queue[m.head++];
    m.net -= r.net;
    if (r.buy > 0) {
      m.buy -= r.buy;
      const c = (m.buyers.get(r.user) ?? 1) - 1;
      if (c <= 0) m.buyers.delete(r.user); else m.buyers.set(r.user, c);
    } else {
      m.sell += r.net;
    }
  }
  if (m.head > 512 && m.head * 2 > m.queue.length) {
    m.queue = m.queue.slice(m.head);
    m.head = 0;
  }
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function valueSol(state: BotState, mint: string): number {
  const p = state.positions.get(mint);
  if (!p) return 0;
  return (Number(p.token_amount) * priceOf(state, mint)) / SOL;
}

function ratioOf(state: BotState, mint: string): number {
  const p = state.positions.get(mint);
  if (!p || p.cost_lamports === 0n) return 0;
  return valueSol(state, mint) / (Number(p.cost_lamports) / SOL);
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) eq += valueSol(state, mint);
  return eq;
}

function buyShare(m: MintInfo): number {
  const total = m.buy + m.sell;
  return total > 0 ? m.buy / total : 0;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const touched = new Set<string>();

  for (const f of batch.fills) {
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (f.status === 'filled') {
        const m = info(f.mint);
        if (m.entrySlot < 0) m.entrySlot = f.slot;
      }
    } else {
      pendingSell.delete(f.mint);
      if (f.status === 'filled') {
        const m = info(f.mint);
        m.lastExitSlot = f.slot;
        if (!state.positions.has(f.mint)) {
          m.entrySlot = -1;
          m.peakRatio = 0;
          m.peakPrice = 0;
          m.pacer = false;
        }
        roundTripped.add(f.mint);
      }
    }
  }

  for (const e of batch.events) {
    touched.add(e.mint);
    const m = info(e.mint);
    if (e.event === 'CreateEvent') {
      m.created = e.slot;
    } else if (e.event === 'TradeEvent') {
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      const rec: FlowRec = e.is_buy
        ? { slot: e.slot, net: amt, buy: amt, user: e.user }
        : { slot: e.slot, net: -amt, buy: 0, user: e.user };
      m.queue.push(rec);
      m.net += rec.net;
      if (e.is_buy) {
        m.buy += amt;
        m.buyers.set(e.user, (m.buyers.get(e.user) ?? 0) + 1);
      } else {
        m.sell += amt;
      }
    }
  }
  for (const mint of touched) prune(info(mint), slot);
  for (const mint of state.positions.keys()) prune(info(mint), slot);

  const orders: OrderInput[] = [];
  let freeCash = Number(state.freeCashLamports()) / SOL;
  const equity = equitySol(state);
  const posCap = Math.max(POS_CAP_MIN, POS_CAP_FRAC * equity);
  const committed = new Set<string>([...state.positions.keys(), ...pendingBuy]);

  // 1) Exits first: harvest, stop, trail, time, reversal.
  for (const [mint, pos] of state.positions) {
    if (pendingSell.has(mint)) continue;
    const m = info(mint);
    const ratio = ratioOf(state, mint);
    const price = priceOf(state, mint);
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    if (price > m.peakPrice) m.peakPrice = price;
    const real = realSol(state, mint);
    const age = m.entrySlot >= 0 ? slot - m.entrySlot : 0;
    let exit = false;
    if (real >= HARVEST_REAL) { exit = true; m.harvested = true; }
    else if (ratio > 0 && ratio < STOP_RATIO) exit = true;
    else if (m.peakRatio >= TRAIL_ARM && ratio <= TRAIL_FRAC * m.peakRatio) exit = true;
    else if (age >= TIME_STOP) exit = true;
    else if (m.net < -3 && ratio < 1) exit = true;
    else if (m.pacer && age >= 60) exit = true;
    if (exit && orders.length < 16) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP });
      pendingSell.add(mint);
    } else if (!m.banked && BANK_FRAC > 0 && real >= BANK_REAL && ratio >= 1.2 && orders.length < 16) {
      const part = (pos.token_amount * BigInt(Math.round(BANK_FRAC * 100))) / 100n;
      if (part > 0n) {
        orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: SELL_SLIP });
        pendingSell.add(mint);
        m.banked = true;
      }
    }
  }

  // 2) Adds: press proven flow, dip-ladder variant when enabled.
  const addCandidates: { mint: string; net: number }[] = [];
  for (const mint of state.positions.keys()) {
    if (pendingSell.has(mint)) continue;
    const m = info(mint);
    if (slot - m.lastBuySlot < ADD_EVERY) continue;
    const real = realSol(state, mint);
    if (real < ADD_REAL_MIN || real >= HARVEST_REAL) continue;
    const ratio = ratioOf(state, mint);
    const price = priceOf(state, mint);
    const dip = m.peakPrice > 0 ? 1 - price / m.peakPrice : 0;
    const dipOk = DIP_ADD > 0 && dip >= DIP_MIN && dip <= DIP_MAX && m.net > DIP_NET_MIN && ratio >= DIP_RATIO_MIN;
    if (!dipOk && (ratio < ADD_RATIO_MIN || ratio > 8 || m.net < ADD_FLOW_MIN)) continue;
    if (BREADTH_MIN > 0 && m.buyers.size < BREADTH_MIN) continue;
    addCandidates.push({ mint, net: m.net });
  }
  addCandidates.sort((a, b) => b.net - a.net);
  addCandidates.forEach((cand, idx) => {
    if (idx >= CONC_TOPK) return;
    if (orders.length >= 16) return;
    const mint = cand.mint;
    const m = info(mint);
    const pos = state.positions.get(mint);
    if (!pos) return;
    const real = realSol(state, mint);
    const boost = idx === 0 ? CONC_BOOST : 1;
    let size = ADD_FRAC * real * boost;
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost + size > posCap) size = posCap - cost;
    const maxBuy = Number(state.maxBuyLamports(mint)) / SOL;
    if (size > 0.99 * maxBuy) size = 0.99 * maxBuy;
    if (size < 0.01 || size > freeCash) return;
    orders.push({
      side: 'buy', mint,
      quote_lamports: BigInt(Math.floor(size * SOL)),
      max_slippage_bps: BUY_SLIP,
    });
    pendingBuy.add(mint);
    m.lastBuySlot = slot;
    freeCash -= size;
  });

  // 3) Probes and second-wave entries.
  if (committed.size < 5) {
    const cands: { mint: string; net: number }[] = [];
    for (const mint of touched) {
      if (committed.has(mint) || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.created_slot === null) continue;
      const m = info(mint);
      if (m.attempts >= MAX_ATTEMPTS) continue;
      if (m.attempts > 0 && slot - m.lastExitSlot < REENTRY_COOLDOWN) continue;
      const age = slot - curve.created_slot;
      const real = realSol(state, mint);
      const share = buyShare(m);
      if (BREADTH_MIN > 0 && m.buyers.size < BREADTH_MIN) continue;
      const probe = age <= 3 && real >= 5 && real <= 15 && m.net >= PROBE_NET && share >= SHARE_MIN;
      const second = age <= 60 && real >= 30 && real <= 65 && m.net >= SECOND_NET && share >= SHARE_MIN;
      const reentry = m.attempts > 0 && m.harvested && age <= 1200 && real >= 40 && real < HARVEST_REAL
        && m.net >= 25 && share >= SHARE_MIN;
      if ((m.attempts === 0 && (probe || second)) || reentry) cands.push({ mint, net: m.net });
    }
    cands.sort((a, b) => b.net - a.net);
    for (const cand of cands) {
      if (orders.length >= 16 || committed.size >= 5) break;
      const size = ENTRY_SIZE;
      const maxBuy = Number(state.maxBuyLamports(cand.mint)) / SOL;
      if (size > maxBuy || size > freeCash) continue;
      orders.push({
        side: 'buy', mint: cand.mint,
        quote_lamports: BigInt(Math.floor(size * SOL)),
        max_slippage_bps: BUY_SLIP,
      });
      const m = info(cand.mint);
      m.attempts += 1;
      m.lastBuySlot = slot;
      m.entrySlot = slot;
      m.peakRatio = 0;
      m.banked = false;
      m.peakPrice = priceOf(state, cand.mint);
      pendingBuy.add(cand.mint);
      committed.add(cand.mint);
      freeCash -= size;
    }
  }

  // 4) Pacer: small real-flow round trips until the guardrail margin is banked.
  if (slot - firstSlot > 60000 && roundTripped.size + pacerBuys < PACER_TARGET && committed.size < 5 && orders.length < 16) {
    const cands: { mint: string; net: number }[] = [];
    for (const mint of touched) {
      if (committed.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.created_slot === null) continue;
      const m = info(mint);
      if (m.attempts >= MAX_ATTEMPTS) continue;
      const age = slot - curve.created_slot;
      const real = realSol(state, mint);
      if (age <= 120 && real >= 10 && real <= 65 && m.net >= 8 && buyShare(m) >= 0.8) {
        cands.push({ mint, net: m.net });
      }
    }
    cands.sort((a, b) => b.net - a.net);
    if (cands.length > 0) {
      const mint = cands[0].mint;
      const size = 0.012;
      const maxBuy = Number(state.maxBuyLamports(mint)) / SOL;
      if (size <= maxBuy && size <= freeCash) {
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: BUY_SLIP,
        });
        const m = info(mint);
        m.attempts += 1;
        m.lastBuySlot = slot;
        m.entrySlot = slot;
        m.pacer = true;
        m.peakPrice = priceOf(state, mint);
        pendingBuy.add(mint);
        committed.add(mint);
        pacerBuys += 1;
        freeCash -= size;
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
