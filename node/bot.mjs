// Quality Momentum Options — live bot for predicted-options-all-week-01
// (Node 22+, standard library only).
//
// Runs on the entrant's own machine throughout the race window (five regular
// NYSE sessions; the default Deribit contracts trade around the clock),
// tagging every order client_order_id "mf1.<commit8>.<n>" for repo-to-tape
// attribution. Options only: every order this bot sends carries
// asset_class "option", so out_of_class_fills stays at zero.
//
// Strategy, tuned for MPPM(gamma = 10) where variance is penalised steeply:
//   * a short-vs-long moving-average momentum signal per symbol, with a low
//     threshold so ordinary drift, not only jumps, moves the book;
//   * small target size (8% of equity per symbol by default) and entries and
//     exits split into tranches of at most a third of the target per tick,
//     which smooths fills and naturally produces several fills per move;
//   * a wide-spread guard: a Deribit quote wider than 8% of mid is skipped
//     for that tick instead of paying the venue's spread penalty;
//   * a minimum-activity probe: if no order has been placed for a long
//     stretch and the run is still short of a dozen orders, one minimum-size
//     round-trip leg on the first symbol keeps the window on pace for the
//     >= 10 option fills the race requires, even in a flat market.
//
// Prices come from Deribit's public ticker API for Deribit symbols, or from
// PRICE_FEED_URL / REFERENCE_PRICES / REFERENCE_PRICE for any symbol (US
// listed OCC symbols need caller-supplied quotes; predicted.gg itself sends
// no market prices). Endpoints used: GET /v1/account, GET /v1/positions,
// POST /v1/orders.
//
// Required environment variables (never commit keys):
//   CT_API_KEY                       API key for the bound predicted.gg agent
//   RACE_COMMIT8                     First 8 hex chars of the submitted commit SHA
// Optional environment variables:
//   PREDICTED_API_URL or CT_API_URL  API base (default "https://api.predicted.gg")
//   TRADE_SYMBOLS                    Comma-separated symbols (default Deribit pair below)
//   PRICE_FEED_URL                   External JSON price endpoint ("{symbol}" placeholder)
//   DERIBIT_API_URL                  Deribit public API base
//   REFERENCE_PRICES / REFERENCE_PRICE  Caller-supplied prices
//   POLL_INTERVAL_SEC                Seconds between ticks (default "180")
//   MAX_POSITION_FRAC                Max equity fraction per symbol (default "0.08")
//   PROBE_EVERY_TICKS                Quiet ticks before a probe leg (default "60")
//   ONCE                             Set to "1" to run a single cycle and exit

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'option';
const TIME_IN_FORCE = 'day';
// One Deribit contract is one coin (multiplier 1); one US listed option
// covers 100 shares (multiplier 100).
const OCC_SYMBOL = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/;
function unitMultiplierFor(symbol) {
  return OCC_SYMBOL.test(symbol.toUpperCase()) ? 100 : 1;
}
// Deribit sizes are in coins: minimum 0.01 BTC or 0.1 ETH, in those steps.
// US listed options are whole contracts.
const QTY_RULES = [
  { prefix: 'BTC_USDC-', decimals: 2, min: 0.01 },
  { prefix: 'ETH_USDC-', decimals: 1, min: 0.1 },
];
const DEFAULT_DERIBIT_API_URL = 'https://www.deribit.com/api/v2/public';
// Quality-momentum tuning: a 3-vs-9 average cross needs only a 0.18% gap to
// act, so the book follows steady drift; size, not signal rarity, is what
// keeps variance (and the gamma = 10 penalty) down.
const SIGNAL_THRESHOLD = 0.0018;
const FAST_WINDOW = 3;
const SLOW_WINDOW = 9;
// Skip a quote whose spread exceeds this share of mid: the venue refuses
// over 10% and charges 10% of the spread over 5%, so 8% is already dear.
const MAX_SPREAD_FRAC = 0.08;
// Rebalance only once the gap to target is worth at least this share of
// equity; smaller gaps are spread cost with no signal behind them.
const REBALANCE_BAND_FRAC = 0.004;
// Orders this run aims to place at minimum, probe legs included: the race
// gate is >= 10 window fills, so the bot keeps a small margin above it.
const MIN_ORDER_TARGET = 12;

function qtyRuleFor(symbol) {
  const upper = symbol.toUpperCase();
  if (OCC_SYMBOL.test(upper)) return { decimals: 0, min: 1 };
  return QTY_RULES.find((rule) => upper.startsWith(rule.prefix)) ?? { decimals: 2, min: 0.01 };
}

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

/**
 * Deribit's public ticker: mid of best bid and ask, or the mark price when
 * only one side quotes. A two-sided quote wider than MAX_SPREAD_FRAC of mid
 * returns null, so the tick is skipped rather than crossed at a penalty.
 */
async function resolveDeribitPrice(state, symbol) {
  const base = state.deribitApiUrl.replace(/\/+$/, '');
  const url = `${base}/ticker?instrument_name=${encodeURIComponent(symbol)}`;
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    throw new Error(`Deribit ticker HTTP ${res.status} for ${symbol}`);
  }
  const doc = await res.json();
  const result = doc?.result ?? {};
  const bid = Number(result.best_bid_price);
  const ask = Number(result.best_ask_price);
  if (Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask > 0) {
    const mid = (bid + ask) / 2;
    if ((ask - bid) / mid > MAX_SPREAD_FRAC) {
      console.warn(`[${new Date().toISOString()}] ${symbol} spread ${(((ask - bid) / mid) * 100).toFixed(1)}% of mid; skipping this tick`);
      return null;
    }
    return mid;
  }
  const mark = Number(result.mark_price);
  if (Number.isFinite(mark) && mark > 0) return mark;
  return null;
}

/**
 * Read a caller-supplied, external or Deribit public market price for
 * `symbol`. predicted.gg intentionally sends no market quotes.
 */
async function resolveMarketPrice(state, symbol, position) {
  if (state.priceFeedUrl) {
    const url = state.priceFeedUrl.includes('{symbol}')
      ? state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol))
      : state.priceFeedUrl;
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      throw new Error(`External price feed HTTP ${res.status} for ${symbol}`);
    }
    const doc = await res.json();
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  const refMapPrice = state.referencePrices.get(symbol);
  if (Number.isFinite(refMapPrice) && refMapPrice > 0) return refMapPrice;
  if (Number.isFinite(state.referencePrice) && state.referencePrice > 0) return state.referencePrice;
  if (!OCC_SYMBOL.test(symbol.toUpperCase())) {
    const deribitPrice = await resolveDeribitPrice(state, symbol);
    if (deribitPrice !== null) return deribitPrice;
  }
  if (position && Number.isFinite(position.markPrice) && position.markPrice > 0) return position.markPrice;
  return null;
}

/** Short-vs-long moving-average momentum; null until SLOW_WINDOW prices. */
function computeSignal(closes) {
  if (closes.length < SLOW_WINDOW) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-FAST_WINDOW));
  const slow = mean(closes.slice(-SLOW_WINDOW));
  const diff = (fast - slow) / slow;
  if (diff > SIGNAL_THRESHOLD) return 1;
  if (diff < -SIGNAL_THRESHOLD) return -1;
  return 0;
}

/** A quantity rounded down to `decimals` places, as an order string. */
function floorQty(qty, decimals) {
  const scale = 10 ** decimals;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(decimals);
}

/** Send one tagged option order; returns true when the venue accepted it. */
async function placeOrder(state, symbol, side, qtyText, why) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const orderRequest = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: 'market',
    qty: qtyText,
    time_in_force: TIME_IN_FORCE,
  };
  let accepted;
  try {
    accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
      method: 'POST',
      body: JSON.stringify(orderRequest),
    });
  } catch (err) {
    // Refused: the contract has left the list, say. Other symbols still run.
    console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
    return false;
  }
  state.ordersPlaced += 1;
  state.lastOrderTick = state.tick;
  const orderStatus = accepted.order?.status ?? 'accepted';
  const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
  console.log(
    `[${new Date().toISOString()}] ${side} ${qtyText} ${symbol} id=${clientOrderId} ` +
      `order=${orderId} status=${orderStatus} (${why}, placed=${state.ordersPlaced})`,
  );
  return true;
}

async function step(state) {
  state.tick += 1;
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      {
        qty: Number(p.qty ?? 0),
        qtyText: String(p.qty ?? '0'),
        markPrice: p.mark_price != null ? Number(p.mark_price) : null,
      },
    ]),
  );

  for (const [index, symbol] of state.symbols.entries()) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0', markPrice: null };
    const price = await resolveMarketPrice(state, symbol, pos);
    if (price === null) {
      console.warn(`[${new Date().toISOString()}] no usable price for ${symbol}; set PRICE_FEED_URL or REFERENCE_PRICES`);
      continue;
    }

    const hist = state.history.get(symbol) ?? [];
    hist.push(price);
    if (hist.length > 48) hist.shift();
    state.history.set(symbol, hist);

    const signal = computeSignal(hist);
    const qtyRule = qtyRuleFor(symbol);
    const unitValue = price * unitMultiplierFor(symbol);
    const currentValue = pos.qty * unitValue;

    // Minimum-activity probe: a long quiet stretch while this run is still
    // short of MIN_ORDER_TARGET orders gets one minimum-size leg on the
    // first symbol — buy when flat, sell the minimum back when holding —
    // so a flat week still clears the >= 10 fills gate. Momentum orders
    // reset the quiet clock, so the probe only fires when nothing else did.
    const probeDue =
      index === 0 &&
      state.ordersPlaced < MIN_ORDER_TARGET &&
      state.tick - state.lastOrderTick >= state.probeEveryTicks;
    const probeEligible = signal === null || signal === 0 || (signal < 0 && pos.qty <= 0);
    if (probeDue && probeEligible) {
      if (pos.qty > 0) {
        const sellQty = floorQty(Math.min(pos.qty, qtyRule.min), qtyRule.decimals);
        if (Number(sellQty) > 0) await placeOrder(state, symbol, 'sell', sellQty, 'probe exit');
      } else {
        await placeOrder(state, symbol, 'buy', qtyRule.min.toFixed(qtyRule.decimals), 'probe entry');
      }
      continue;
    }

    if (signal === null) continue; // Just started: hold until there is a signal.
    const targetNotional = signal > 0 ? equity * state.maxPosFrac : 0;
    const gapNotional = targetNotional - currentValue;
    if (Math.abs(gapNotional) < equity * REBALANCE_BAND_FRAC) continue;
    // Tranche the move: at most a third of a full target per tick, so an
    // entry or exit lands as several fills at several prices instead of
    // one print, and a signal that flips back mid-entry has less to undo.
    const trancheCap = Math.max(equity * state.maxPosFrac / 3, equity * 0.01);
    const deltaNotional = Math.sign(gapNotional) * Math.min(Math.abs(gapNotional), trancheCap);

    if (deltaNotional > 0) {
      const buyQty = floorQty(deltaNotional / unitValue, qtyRule.decimals);
      if (!(Number(buyQty) >= qtyRule.min)) continue;
      await placeOrder(state, symbol, 'buy', buyQty, `momentum +1, target ${(state.maxPosFrac * 100).toFixed(0)}% of equity`);
    } else {
      const closingOut = targetNotional === 0 && Math.abs(gapNotional) <= trancheCap;
      const sellQty = closingOut
        ? pos.qtyText
        : floorQty(Math.min(pos.qty, Math.abs(deltaNotional) / unitValue), qtyRule.decimals);
      if (!(Number(sellQty) > 0)) continue;
      await placeOrder(state, symbol, 'sell', sellQty, `momentum ${signal}, trimming toward target`);
    }
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? 'BTC_USDC-29JAN27-50000-C,ETH_USDC-29JAN27-1600-P')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC ?? '180'));
  const maxPosFrac = Math.min(0.15, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? '0.08')));
  const probeEveryTicks = Math.max(5, Math.floor(Number(process.env.PROBE_EVERY_TICKS ?? '60')) || 60);
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const deribitApiUrl = process.env.DERIBIT_API_URL?.trim() || DEFAULT_DERIBIT_API_URL;
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  const runOnce = process.env.ONCE === '1';

  const state = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    maxPosFrac,
    probeEveryTicks,
    priceFeedUrl,
    deribitApiUrl,
    referencePrices,
    referencePrice,
    // Starts at the clock, so a restarted bot never reuses a client_order_id
    // (predicted.gg refuses a reused one); every id is mf1.<commit8>.<n>.
    seq: Math.floor(Date.now() / 1000),
    tick: 0,
    lastOrderTick: 0,
    ordersPlaced: 0,
    history: new Map(),
  };
  console.log(
    `Starting Quality Momentum Options bot (asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, ` +
      `symbols=${symbols.join(',')}, commit8=${commit8}, maxPosFrac=${maxPosFrac}, ` +
      `poll=${pollSec}s, probeEvery=${probeEveryTicks} ticks)`,
  );

  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
