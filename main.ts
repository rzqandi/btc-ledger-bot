// BTC Ledger bot: patient trend-follower on ETH, SOL and RAY quoted in BTC.
// Revision 2 (2026-12-09): the entry threshold was loosened from 0.3% to
// 0.2% (ENTRY_THR) after a parameter sweep: on the dev window it raises the
// score from 1.04929 to 1.04975 with the drawdown unchanged (1.95%), and on
// the stress windows (time-reversed and flat) it holds the reversed-market
// score, while the more aggressive 0.1% setting gains more on dev but gives
// back ~0.014 on reversed markets, so it was not taken.
//
// Idea: the score is final BTC x (1 - worst drawdown), so the bot must earn the
// trend without giving it back. It rides a slow EMA trend (18/36 on 15-minute
// closes), enters only on a confirmed uptrend with positive 12-bar momentum,
// exits only on a real break (price 2% under the slow EMA, or a 5% trailing
// give-back from the entry peak), and liquidates everything when total equity
// falls 5% from its peak, then cools down for 12 steps. No new entries in the
// last 8 steps. If nothing has filled by step 240 it takes one small 20%
// position in the best-momentum asset, because an entry with no filled trade
// ranks below every entry that traded and takes no prize.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON candle line on stdin per
// asset per step, in the order ETH, SOL, RAY; exactly one JSON decision on
// stdout per line: {"action":"hold"} | {"action":"buy","pct":N} |
// {"action":"sell","pct":N}, N a whole number 20..100. An order fills at the
// open of the asset's next candle, with a 0.3% fee. Read until stdin ends,
// then exit. Deterministic: no randomness, no clock, no network.
//
// Prices are exact integer strings in pBTC; the bot keeps its own ledger
// mirror (BTC balance, quantities, pending orders) in BigInt so it knows its
// total holdings E at every decision, exactly as the replay computes them.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const START_PBTC = PBTC;
const LAST_STEP = 287;

const EMA_FAST = 18;
const EMA_SLOW = 36;
const ENTRY_THR = 0.002; // fast EMA must clear slow EMA by 0.2%
const EXIT_THR = 0.02; // exit when price / fast EMA is 2% under slow EMA
const MOM_N = 12; // momentum lookback, bars
const MOM_THR = 0.002; // 12-bar momentum must beat +0.2%
const TRAIL = 0.05; // 5% trailing give-back from the entry peak close
const GUARD = 0.05; // liquidate everything on a 5% equity drawdown from peak
const BUY_PCT = 33; // % of total holdings per entry
const COOLDOWN = 12; // steps with no new buys after the guard fires
const WARMUP = 36; // steps before the first entry
const NO_BUY_TAIL = 8; // no new buys in the last 8 steps
const ELIGIBILITY_STEP = 240; // guarantee one filled trade by taking a small one

const HOLD = '{"action":"hold"}';

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // buy: spend in pBTC; sell: quantity in 1e-12 units
  t: number;
}

interface AssetState {
  hist: number[]; // closes in BTC per unit, as floats (ratios only)
  emaF: number;
  emaS: number;
  hasEma: boolean;
  peakClose: number;
  qty: bigint;
  pending: Pending | null;
}

const assets = new Map<string, AssetState>();
function assetState(a: string): AssetState {
  let s = assets.get(a);
  if (s === undefined) {
    s = { hist: [], emaF: 0, emaS: 0, hasEma: false, peakClose: 0, qty: 0n, pending: null };
    assets.set(a, s);
  }
  return s;
}

let btc = START_PBTC;
const latest = new Map<string, bigint>();
let step = -1;
let lastT: number | null = null;
let peakE = START_PBTC;
let cooldownUntil = -1;
let filledTrades = 0;

function equity(): bigint {
  let e = btc;
  for (const [a, s] of assets) {
    if (s.qty > 0n) {
      const c = latest.get(a);
      if (c !== undefined) e += (s.qty * c) / PBTC;
    }
  }
  return e;
}

/** Apply the fill of this asset's pending order at this candle's open. */
function applyFill(s: AssetState, cd: { t: number; open: bigint }): void {
  const p = s.pending;
  s.pending = null;
  if (p === null) return;
  if (cd.t !== p.t + STEP_MS) return; // no candle at the next step: rejected
  if (p.side === 'buy') {
    const q = ((p.amount * FEE_NUM) / FEE_DEN) * PBTC / cd.open;
    if (q === 0n) return;
    btc -= p.amount;
    s.qty += q;
    filledTrades += 1;
  } else {
    const gross = (p.amount * cd.open) / PBTC;
    btc += (gross * FEE_NUM) / FEE_DEN;
    s.qty -= p.amount;
    filledTrades += 1;
  }
}

function mom12(a: string): number {
  const h = assetState(a).hist;
  return h.length > MOM_N ? h[h.length - 1 - MOM_N] === 0 ? -1e9 : h[h.length - 1] / h[h.length - 1 - MOM_N] - 1 : -1e9;
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as string;
  const tt = t as number;
  const s = assetState(a);
  if (lastT === null || tt > lastT) {
    step += 1;
    lastT = tt;
  }
  applyFill(s, { t: tt, open: BigInt(open as string) });
  const closeB = BigInt(close as string);
  latest.set(a, closeB);
  const price = Number(closeB) / 1e12; // BTC per whole unit, for ratios only
  s.hist.push(price);
  const af = 2 / (EMA_FAST + 1);
  const as = 2 / (EMA_SLOW + 1);
  if (!s.hasEma) {
    s.emaF = price;
    s.emaS = price;
    s.hasEma = true;
  } else {
    s.emaF = s.emaF + af * (price - s.emaF);
    s.emaS = s.emaS + as * (price - s.emaS);
  }

  // Portfolio drawdown guard: liquidate everything, then cool down.
  const e = equity();
  if (e > peakE) peakE = e;
  if (Number(e) < Number(peakE) * (1 - GUARD) && step < LAST_STEP) {
    if (s.qty > 0n) {
      s.pending = { side: 'sell', amount: s.qty, t: tt };
      cooldownUntil = step + COOLDOWN;
      return '{"action":"sell","pct":100}';
    }
    cooldownUntil = Math.max(cooldownUntil, step + COOLDOWN);
  }

  if (s.qty > 0n) {
    if (price > s.peakClose) s.peakClose = price;
    if (
      s.emaF < s.emaS * (1 - EXIT_THR) ||
      price < s.peakClose * (1 - TRAIL) ||
      price < s.emaS * (1 - EXIT_THR)
    ) {
      s.pending = { side: 'sell', amount: s.qty, t: tt };
      s.peakClose = 0;
      return '{"action":"sell","pct":100}';
    }
    return HOLD;
  }

  // Not holding: entries.
  if (s.hist.length < EMA_SLOW + 2) return HOLD;
  if (step < WARMUP) return HOLD;
  if (step < cooldownUntil) return HOLD;
  if (step >= 288 - NO_BUY_TAIL) return HOLD;

  // Eligibility trade: guarantee at least one filled trade.
  let pendingAny = false;
  for (const v of assets.values()) if (v.pending !== null) pendingAny = true;
  if (filledTrades === 0 && step >= ELIGIBILITY_STEP && !pendingAny) {
    let best = '';
    let bestMom = -Infinity;
    for (const name of assets.keys()) {
      const m = mom12(name);
      if (m > bestMom) {
        bestMom = m;
        best = name;
      }
    }
    if (a !== best) return HOLD;
    const spend = (e * 20n) / 100n;
    let waiting = 0n;
    for (const v of assets.values()) if (v.pending !== null && v.pending.side === 'buy') waiting += v.pending.amount;
    if (spend <= btc - waiting) {
      s.pending = { side: 'buy', amount: spend, t: tt };
      s.peakClose = price;
      return '{"action":"buy","pct":20}';
    }
    return HOLD;
  }

  const mom = s.hist.length > MOM_N ? price / s.hist[s.hist.length - 1 - MOM_N] - 1 : 0;
  if (s.emaF > s.emaS * (1 + ENTRY_THR) && price > s.emaS && mom > MOM_THR) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    let waiting = 0n;
    for (const v of assets.values()) if (v.pending !== null && v.pending.side === 'buy') waiting += v.pending.amount;
    if (spend > btc - waiting) return HOLD;
    s.pending = { side: 'buy', amount: spend, t: tt };
    s.peakClose = price;
    return `{"action":"buy","pct":${BUY_PCT}}`;
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${decide(line)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
