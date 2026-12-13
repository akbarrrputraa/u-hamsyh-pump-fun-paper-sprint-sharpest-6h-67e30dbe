// Pump.fun Paper Sprint bot (paper trading only, replay harness).
//
// Strategy: dip-and-bounce scalping on the bonding curve. Local grading showed chasing
// momentum buys the top (curve fees eat the move), so entries instead buy coins that dipped
// over the last ~120 slots and are bouncing over the last ~40, with real liquidity and broad
// buy pressure. The hello message gives the caps (10 SOL paper capital, 5 open positions,
// each batch's buys on one mint capped at 1% of its real SOL reserve, 16 orders per batch,
// 2-slot latency). Every batch we first manage open positions (take-profit / trailing stop /
// stop-loss / time exit), then scan only the mints that traded in this slot's batch.
//
// Guardrail awareness: the run needs a round trip of at least 0.01 SOL on at least 20 coins
// and max drawdown at most 50%. Early on we therefore prefer fresh coins, keep stakes small
// and recycle positions quickly until 26 distinct coins have round-tripped; after that we
// size up on the strongest setups. An equity-peak tracker shrinks stakes as drawdown grows,
// long before the 50% guardrail could bite. Deterministic: no clock, no randomness, no network.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const MIN_STAKE = 20_000_000n; // 0.02 SOL: comfortably above the 0.01 SOL round-trip guardrail
const GUARDRAIL_TARGET = 22; // distinct round-tripped coins to bank (guardrail asks 20)

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Snap {
  slot: number;
  price: number;
}

interface MintStats {
  firstSlot: number;
  lastTradeSlot: number;
  trades: TradeRec[];
  snaps: Snap[];
  peakPrice: number;
}

interface HeldInfo {
  entrySlot: number;
  peakPnl: number;
}

const stats = new Map<string, MintStats>();
const held = new Map<string, HeldInfo>();
const boughtMints = new Set<string>(); // filled buys >= 0.01 SOL
const roundTripped = new Set<string>(); // bought and later sold (filled)
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let startSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function statsFor(mint: string, slot: number): MintStats {
  let s = stats.get(mint);
  if (s === undefined) {
    s = { firstSlot: slot, lastTradeSlot: slot, trades: [], snaps: [], peakPrice: 0 };
    stats.set(mint, s);
  }
  return s;
}

/** Price change versus the snapshot closest to `ago` slots before `slot`; null if none old enough. */
function momentum(s: MintStats, slot: number, ago: number, price: number): number | null {
  let best: Snap | null = null;
  for (const snap of s.snaps) {
    if (snap.slot <= slot - ago) best = snap;
    else break;
  }
  if (best === null || best.price <= 0) return null;
  return price / best.price - 1;
}

await runBot({
  onHello(state) {
    peakEquity = Number(state.hello.capital.lamports);
  },

  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const caps = state.hello.caps;
    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // --- fold this batch's events into per-mint stats -------------------------------------
    const tradedMints = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const s = statsFor(e.mint, slot);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0 && s.snaps.length === 0) s.snaps.push({ slot, price: p });
      } else if (e.event === 'TradeEvent') {
        const s = statsFor(e.mint, slot);
        s.lastTradeSlot = slot;
        tradedMints.add(e.mint);
        s.trades.push({
          slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
        });
        if (s.trades.length > 240) s.trades.splice(0, s.trades.length - 240);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > s.peakPrice) s.peakPrice = p;
        const last = s.snaps[s.snaps.length - 1];
        if (p > 0 && (last === undefined || slot - last.slot >= 20)) {
          s.snaps.push({ slot, price: p });
          if (s.snaps.length > 120) s.snaps.splice(0, s.snaps.length - 120);
        }
      }
    }

    // --- track fills for the guardrail ------------------------------------------------------
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) {
        boughtMints.add(f.mint);
      }
      if (f.side === 'sell' && boughtMints.has(f.mint)) {
        roundTripped.add(f.mint);
        cooldownUntil.set(f.mint, slot + 400);
      }
    }

    // --- equity estimate (cash + marked positions, 2% haircut for curve exit slippage) -----
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      equity += Number(pos.token_amount) * p * 0.98;
      if (!held.has(mint)) held.set(mint, { entrySlot: slot, peakPnl: 0 });
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const guardrailPhase = roundTripped.size < GUARDRAIL_TARGET;

    // --- exits first: free the slot before considering new orders ---------------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const info = held.get(mint);
      if (curve === undefined || info === undefined || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(pos.cost_lamports);
      if (p <= 0 || cost <= 0) continue;
      const pnl = (Number(pos.token_amount) * p * 0.99) / cost - 1; // ~1% sell-side curve fee
      if (pnl > info.peakPnl) info.peakPnl = pnl;
      const age = slot - info.entrySlot;
      const s = stats.get(mint);
      const staleFor = s === undefined ? age : slot - s.lastTradeSlot;

      let sell = false;
      if (pnl <= -0.1) sell = true; // hard stop-loss
      else if (pnl >= 0.25) sell = true; // take profit
      else if (info.peakPnl >= 0.15 && pnl <= info.peakPnl - 0.07) sell = true; // trailing stop
      else if (info.peakPnl >= 0.1 && pnl <= 0.02) sell = true; // protect a faded winner
      else if (age >= (guardrailPhase ? 600 : 900) && pnl < 0.05) sell = true; // time exit
      else if (age >= 3000) sell = true; // recycle the slot no matter what
      else if (staleFor >= 800 && age >= 200) sell = true; // dead coin, free the slot

      if (sell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: pnl <= -0.22 ? 2000 : 1200,
        });
        pendingMints.add(mint);
      }
    }

    // --- entries: only mints that traded in this batch --------------------------------------
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    // Sells above free a position slot once filled, but they still count this batch.
    if (openSlots <= 0 || drawdown >= 0.3) return orders;

    interface Candidate {
      mint: string;
      score: number;
      stake: bigint;
    }
    const candidates: Candidate[] = [];

    for (const mint of tradedMints) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
      if (guardrailPhase && boughtMints.has(mint)) continue; // fresh coins bank the guardrail
      const curve = state.curves.get(mint);
      const s = stats.get(mint);
      if (curve === undefined || s === undefined || curve.complete) continue;

      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < 0.8 || realSol > 25) continue; // liquid enough to exit, not about to graduate
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_STAKE) continue;
      const age = slot - (curve.created_slot ?? s.firstSlot);
      if (age < 20 || age > 30000) continue;

      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (s.peakPrice > 0 && price < s.peakPrice * 0.5) continue; // in freefall from peak

      // Recent flow: last 300 slots of trades.
      let buyVol = 0;
      let sellVol = 0;
      let buyCount = 0;
      let maxBuy = 0;
      const buyers = new Set<string>();
      for (const t of s.trades) {
        if (t.slot < slot - 300) continue;
        if (t.buy) {
          buyVol += t.sol;
          buyCount += 1;
          buyers.add(t.user);
          if (t.sol > maxBuy) maxBuy = t.sol;
        } else {
          sellVol += t.sol;
        }
      }
      if (buyCount < 4 || buyers.size < 3) continue; // broad interest, not one wallet
      if (buyVol < 0.35) continue;
      if (sellVol > buyVol * 0.8) continue; // sellers too active
      if (maxBuy > buyVol * 0.65) continue; // one whale is the whole bid

      const momLong = momentum(s, slot, 120, price);
      const momShort = momentum(s, slot, 40, price);
      if (momLong === null || momShort === null) continue;
      if (momLong < -0.5 || momLong > 0.1) continue; // dipped, not in freefall
      if (momShort < 0.01) continue; // bouncing right now

      const score =
        Math.min(Math.max(-momLong, 0), 0.4) * 2 +
        Math.min(momShort, 0.3) * 2 +
        Math.min(buyVol / (sellVol + 0.2), 4) * 0.25 +
        Math.min(buyers.size, 20) * 0.03 +
        Math.min(realSol, 40) * 0.01;

      // After the guardrail is banked, only exceptional setups are worth the curve fees:
      // most pump.fun momentum is noise, so capital preservation beats churn.
      if (!guardrailPhase && score < 2.3) continue;

      // Stake: near-minimum while banking the guardrail, larger only on exceptional setups.
      let targetSol = guardrailPhase ? 0.02 + Math.min(score, 2) * 0.005 : 0.1 + Math.min(score, 2) * 0.05;
      if (drawdown >= 0.12) targetSol *= 0.5;
      if (drawdown >= 0.2) targetSol *= 0.5;
      let stake = BigInt(Math.floor(targetSol * SOL));
      const capStake = (cap * 98n) / 100n;
      if (stake > capStake) stake = capStake;
      if (stake < MIN_STAKE) continue;
      candidates.push({ mint, score, stake });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (orders.length >= caps.max_orders_per_batch || openSlots <= 0) break;
      if (free < c.stake + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.stake, max_slippage_bps: 1200 });
      free -= c.stake + tx;
      openSlots -= 1;
    }

    // Prune stats for long-dead mints so memory stays bounded over a 6h replay.
    if (slot % 5000 < 2) {
      for (const [mint, s] of stats) {
        if (slot - s.lastTradeSlot > 20000 && !state.positions.has(mint)) stats.delete(mint);
      }
    }

    return orders;
  },
});
