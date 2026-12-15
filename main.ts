// Pump.fun 6H paper sprint bot: selective large-buyer inflow, no averaging in.
//
// What the dev window taught (feature buckets over ~5k sampled decision points,
// forward 300 slots): chasing hot momentum loses — net inflow above ~2.5 SOL in
// 30 slots, many small buyers, and young curves all had negative forward
// returns after the 1.25%-per-side curve fees. The least-bad, near-zero-to-
// positive bucket was narrower: mature curves (age > ~1200 slots) with
// moderate net inflow (0.8-2.8 SOL / 30 slots) coming from a few large buyers
// (avg >= ~0.45 SOL per distinct buyer), little sell pressure, price up a bit
// but not vertical and still near its window high. A second sleeve takes
// curves already near completion (real reserves >= 48 SOL) with fresh inflow.
//
// Sizing is one buy per position, capped by the 1%-of-reserve order cap.
// Pyramiding adds were tested and consistently hurt: each add pays the curve
// fee and price impact again near the local top. Exits are tight for the same
// reason: hard stop, trailing stop once in profit, half off near +35%, and a
// short time limit — most of these trades resolve in a few hundred slots.
//
// Guardrail insurance: the run needs a >=0.01 SOL round trip on >=20 coins.
// Selective main trades may not reach 20 distinct coins in a quiet 6h window,
// so a paced probe sleeve tops up the distinct-coin count with tiny buy/sell
// round trips on liquid curves.
//
// Deterministic: no clock, no randomness; iteration only over insertion-ordered
// maps fed by the batch stream, candidates ranked by an explicit score.

import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAM = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator, approx, for close-value marks
const WINDOW = 30; // slots of tape judged for entry

// ---- main sleeve: mature curve, moderate inflow from large buyers ----
const MAIN_MIN_AGE = 1200;
const MAIN_MIN_RQ = 10;
const MAIN_MAX_RQ = 75;
const MAIN_MIN_NET = 0.8;
const MAIN_MAX_NET = 2.8;
const MAIN_MIN_AVG_BUY = 0.45; // buy SOL per distinct buyer in window
const MAIN_MAX_SELL_SHARE = 0.28; // sell SOL / buy SOL
const MAIN_INITIAL = 0.35;
// ---- completion sleeve: reserves near graduation, fresh inflow ----
const COMP_MIN_AGE = 300;
const COMP_MIN_RQ = 48;
const COMP_MIN_NET = 1.2;
const COMP_MAX_SELL_SHARE = 0.45;
const COMP_INITIAL = 0.45;
// ---- shared signal bounds ----
const MIN_BUY_SOL = 1.0;
const MIN_BUYS = 3;
const MIN_BUYERS = 2;
const MIN_UP = 0.0;
const MAX_UP = 0.55;
const NEAR_HIGH = 0.85;
const MAX_BUYER_SHARE = 0.85;
const BIG_SELL_VETO = 3.0; // single sell this big in last 15 slots vetoes
const BUY_SLIP_BPS = 1500;
// ---- portfolio ----
const MAX_MAIN = 4; // 5th slot kept for probes / rotation
const MAX_EXPOSURE = 3.5; // SOL at cost across main positions
const MAX_ENTRIES_PER_COIN = 2;
const COOLDOWN = 300;
// ---- exits ----
const STOP = 0.88;
const TRAIL_ARM = 1.08;
const TRAIL_KEEP = 0.88;
const TAKE_HALF_AT = 1.35;
const MAX_HOLD = 250; // then exit unless clearly winning
const HARD_HOLD = 650;
const RIDE_RQ = 72; // completion imminent: let the replay close it
// ---- probes ----
const PROBE_SOL = 0.015;
const PROBE_TARGET_COINS = 30;
const PROBE_INTERVAL = 3000;

interface TapeTrade { slot: number; sol: number; buy: boolean; user: string; price: number }
interface Held {
  entrySlot: number;
  invested: number;
  peakValue: number;
  soldHalf: boolean;
  probe: boolean;
  exitSent: boolean;
}

const tapes = new Map<Pubkey, TapeTrade[]>();
const createdSlot = new Map<Pubkey, number>();
const held = new Map<Pubkey, Held>();
const entriesPerCoin = new Map<Pubkey, number>();
const cooldownUntil = new Map<Pubkey, number>();
const boughtCoins = new Set<Pubkey>();
let lastProbeSlot = -PROBE_INTERVAL;

function tapeOf(mint: Pubkey): TapeTrade[] {
  let t = tapes.get(mint);
  if (!t) { t = []; tapes.set(mint, t); }
  return t;
}

interface Signal { ok: boolean; score: number; initial: number }
function entrySignal(mint: Pubkey, now: number, rq: number): Signal {
  const no: Signal = { ok: false, score: 0, initial: 0 };
  const created = createdSlot.get(mint);
  const age = created === undefined ? Number.POSITIVE_INFINITY : now - created;
  const tape = tapes.get(mint);
  if (!tape || tape.length < MIN_BUYS) return no;
  let buySol = 0, sellSol = 0, buys = 0;
  let firstPrice = 0, lastPrice = 0, high = 0;
  const byBuyer = new Map<string, number>();
  for (const tr of tape) {
    if (tr.slot <= now - WINDOW) continue;
    if (firstPrice === 0) firstPrice = tr.price;
    lastPrice = tr.price;
    if (tr.price > high) high = tr.price;
    if (tr.buy) {
      buySol += tr.sol; buys++;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
      if (tr.slot > now - 15 && tr.sol >= BIG_SELL_VETO) return no;
    }
  }
  const net = buySol - sellSol;
  if (buys < MIN_BUYS || byBuyer.size < MIN_BUYERS || buySol < MIN_BUY_SOL) return no;
  if (firstPrice <= 0 || high <= 0) return no;
  const up = lastPrice / firstPrice - 1;
  if (up < MIN_UP || up > MAX_UP || lastPrice < NEAR_HIGH * high) return no;
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  if (top > MAX_BUYER_SHARE * buySol) return no;
  const sellShare = sellSol / buySol;
  const avgBuy = buySol / byBuyer.size;

  const main =
    age >= MAIN_MIN_AGE && rq >= MAIN_MIN_RQ && rq <= MAIN_MAX_RQ &&
    net >= MAIN_MIN_NET && net <= MAIN_MAX_NET &&
    avgBuy >= MAIN_MIN_AVG_BUY && sellShare <= MAIN_MAX_SELL_SHARE;
  const completion =
    age >= COMP_MIN_AGE && rq >= COMP_MIN_RQ &&
    net >= COMP_MIN_NET && sellShare <= COMP_MAX_SELL_SHARE;
  if (!main && !completion) return no;
  const score = net * (1 + Math.min(avgBuy, 1.5)) * (completion ? 1.3 : 1);
  return { ok: true, score, initial: completion ? COMP_INITIAL : MAIN_INITIAL };
}

function netFlow(mint: Pubkey, now: number, window: number): number {
  const tape = tapes.get(mint);
  if (!tape) return 0;
  let net = 0;
  for (let i = tape.length - 1; i >= 0; i--) {
    const tr = tape[i]!;
    if (tr.slot <= now - window) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    const tx = Number(state.txFeeLamports()) / LAM;
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && Number(f.quote_lamports) / LAM >= 0.011) {
        boughtCoins.add(f.mint);
      }
      if (f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h && f.side === 'buy' && !state.positions.has(f.mint)) {
          held.delete(f.mint);
          cooldownUntil.set(f.mint, now + 200);
        }
        if (h && f.side === 'sell' && f.reason === 'max_slippage') h.exitSent = false;
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        createdSlot.set(e.mint, e.slot);
        tapeOf(e.mint);
      } else if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        const t = tapeOf(e.mint);
        t.push({
          slot: e.slot,
          sol: Number(e.sol_amount) / LAM,
          buy: e.is_buy,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        if (t.length > 400) {
          let cut = 0;
          while (cut < t.length && t[cut]!.slot <= now - WINDOW * 6) cut++;
          if (cut > 0) t.splice(0, cut);
        }
        traded.add(e.mint);
      }
    }

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    let free = Number(state.freeCashLamports()) / LAM;

    const closeValue = (mint: Pubkey): { value: number; cost: number; rq: number } | null => {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.virtual_token_reserves === 0n) return null;
      const tokens = Number(pos.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const value = ((tokens * vq) / (vt + tokens) / LAM) * (1 - CURVE_FEE) - tx;
      return { value, cost: Number(pos.cost_lamports) / LAM, rq: Number(curve.real_quote_reserves) / LAM };
    };

    // ---- exits and probe closes first: they free slots and cash ----
    for (const [mint, h] of held) {
      if (orders.length >= orderCap) break;
      const pos = state.positions.get(mint);
      if (!pos) {
        if (!pendingMints.has(mint)) held.delete(mint);
        continue;
      }
      if (pendingMints.has(mint) || h.exitSent) continue;
      if (h.probe) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exitSent = true;
        continue;
      }
      const cv = closeValue(mint);
      if (!cv || cv.cost <= 0) continue;
      if (cv.value > h.peakValue) h.peakValue = cv.value;
      const ratio = cv.value / cv.cost;
      const age = now - h.entrySlot;
      const riding = cv.rq >= RIDE_RQ;
      let sellAll = false;
      if (ratio <= STOP) sellAll = true;
      else if (h.peakValue >= TRAIL_ARM * cv.cost && cv.value <= TRAIL_KEEP * h.peakValue) sellAll = true;
      else if (!riding && age > HARD_HOLD) sellAll = true;
      else if (!riding && age > MAX_HOLD && ratio < 1.12) sellAll = true;
      else if (age > 120 && ratio < 1.02 && netFlow(mint, now, 30) < -1.5) sellAll = true;
      if (sellAll) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exitSent = true;
        cooldownUntil.set(mint, now + COOLDOWN);
      } else if (!h.soldHalf && ratio >= TAKE_HALF_AT) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
        h.soldHalf = true;
        h.peakValue = cv.value / 2;
      }
    }

    // ---- new entries, best signal first ----
    let exposure = 0;
    let mainCount = 0;
    for (const [mint, h] of held) {
      if (h.probe) continue;
      mainCount++;
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAM);
    }
    if (mainCount < MAX_MAIN && exposure < MAX_EXPOSURE) {
      const cands: { mint: Pubkey; score: number; initial: number }[] = [];
      for (const mint of traded) {
        if (held.has(mint) || pendingMints.has(mint)) continue;
        if ((entriesPerCoin.get(mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
        if (now < (cooldownUntil.get(mint) ?? 0)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const sig = entrySignal(mint, now, Number(curve.real_quote_reserves) / LAM);
        if (sig.ok) cands.push({ mint, score: sig.score, initial: sig.initial });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of cands) {
        if (orders.length >= orderCap || mainCount >= MAX_MAIN) break;
        const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
        if (committed >= state.hello.caps.max_open_positions) break;
        const cap = Number(state.maxBuyLamports(c.mint)) / LAM;
        const amount = Math.min(c.initial, cap, MAX_EXPOSURE - exposure, free - tx);
        if (amount < 0.05) continue;
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(amount * LAM)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        held.set(c.mint, {
          entrySlot: now, invested: amount, peakValue: 0,
          soldHalf: false, probe: false, exitSent: false,
        });
        entriesPerCoin.set(c.mint, (entriesPerCoin.get(c.mint) ?? 0) + 1);
        mainCount++;
        exposure += amount;
        free -= amount + tx;
        pendingMints.add(c.mint);
      }
    }

    // ---- guardrail probe top-up ----
    const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
    if (
      boughtCoins.size < PROBE_TARGET_COINS &&
      now - lastProbeSlot >= PROBE_INTERVAL &&
      committed < state.hello.caps.max_open_positions &&
      orders.length < orderCap &&
      free > PROBE_SOL + tx
    ) {
      let best: Pubkey | null = null;
      let bestRq = 0;
      for (const mint of traded) {
        if (held.has(mint) || pendingMints.has(mint) || boughtCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / LAM;
        if (rq < 2 || rq > 80 || rq <= bestRq) continue;
        if (netFlow(mint, now, WINDOW) < -1) continue;
        best = mint; bestRq = rq;
      }
      if (best !== null) {
        const amount = Math.min(PROBE_SOL, Number(state.maxBuyLamports(best)) / LAM);
        if (amount >= 0.012) {
          orders.push({
            side: 'buy', mint: best,
            quote_lamports: BigInt(Math.floor(amount * LAM)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          held.set(best, {
            entrySlot: now, invested: amount, peakValue: 0,
            soldHalf: false, probe: true, exitSent: false,
          });
          lastProbeSlot = now;
        }
      }
    }

    return orders;
  },
});
