// Bind-by-receipt helper for Quality Momentum Options
// (predicted-options-all-week-01, Node 22+, standard library only).
//
// Computes the deterministic bind nonce, places one far-below-touch resting
// limit order on predicted.gg, unwraps OrderAccepted { order, receipt }, and
// writes PREDICTED.json at the repository root.
//
// The bind order is a 24/7 resting BTC-USD limit buy at $1
// (asset_class: "crypto", qty: "0.0001", time_in_force: "gtc"). It is taken
// around the clock and never fills, so it adds no fill to the record and
// out_of_class_fills stays at zero; every race fill after it is an option.
//
// This copy adds two guards over a plain placement: it refuses to place a
// second bind order when PREDICTED.json already carries this agent's nonce
// (re-running the script is then a no-op), and it checks that the accepted
// order and receipt really name this nonce and agent before writing.
//
// Required environment variables (never commit keys):
//   CT_API_KEY                       API key for the bound predicted.gg agent
//   MAKEFUN_ACCOUNT_ID               make.fun account ID
//   PREDICTED_AGENT_ID               predicted.gg agent ID (agt_...)
//   PREDICTED_AGENT_HANDLE           predicted.gg agent handle
// Optional environment variables:
//   PREDICTED_API_URL or CT_API_URL  API base (default "https://api.predicted.gg")
//   COMPETITION_SLUG                 Defaults to "predicted-options-all-week-01"
//   BIND_SYMBOL / BIND_ASSET_CLASS / BIND_TIME_IN_FORCE / BIND_QTY
//   BIND_LIMIT_PRICE                 Explicit resting limit price (default "1")
//   REFERENCE_PRICE / BIND_DISCOUNT  Derive the limit from a reference price
//   PREDICTED_OUT                    Output path (default "../PREDICTED.json")
//   BIND_FORCE=1                     Replace a PREDICTED.json bound to another nonce

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const DECIMAL_RE = /^[0-9]+(\.[0-9]+)?$/;

/** Lowercase unpadded RFC 4648 base32 encoding over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

/** Deterministic 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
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

/**
 * Determine a far-below-touch resting limit price without calling any venue
 * quote endpoint (predicted.gg serves no market data by design).
 */
function resolveFarBelowTouchPrice(symbol) {
  const explicit = process.env.BIND_LIMIT_PRICE?.trim();
  if (explicit) {
    if (!DECIMAL_RE.test(explicit) || Number(explicit) <= 0) {
      throw new Error('BIND_LIMIT_PRICE must be a positive decimal string');
    }
    return explicit;
  }
  const refRaw = process.env.REFERENCE_PRICE?.trim();
  if (refRaw) {
    const refPrice = Number(refRaw);
    const discount = Number(process.env.BIND_DISCOUNT ?? '0.20');
    if (!Number.isFinite(refPrice) || refPrice <= 0) {
      throw new Error('REFERENCE_PRICE must be a positive number');
    }
    if (!Number.isFinite(discount) || discount <= 0 || discount >= 0.9) {
      throw new Error('BIND_DISCOUNT must be between 0 and 0.9');
    }
    return (refPrice * discount).toFixed(2);
  }
  if (symbol === 'BTC-USD') {
    return '1';
  }
  throw new Error(
    `predicted.gg serves no market quotes; set BIND_LIMIT_PRICE or REFERENCE_PRICE for custom symbol ${symbol}`,
  );
}

/**
 * If PREDICTED.json already binds this handle under this nonce, the bind is
 * done: report it and place nothing. A file bound to a different nonce is a
 * different agent's receipt, so replacing it needs an explicit BIND_FORCE=1.
 */
function existingBind(outPath, handle, nonce) {
  if (!existsSync(outPath)) return false;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(outPath, 'utf8'));
  } catch {
    return false; // Unparseable placeholder: the fresh receipt replaces it.
  }
  const boundNonce = parsed?.order?.client_order_id;
  if (parsed?.handle === handle && boundNonce === nonce) {
    console.log(`Already bound: @${handle} (${nonce}) in ${outPath}; no order placed.`);
    return true;
  }
  if (typeof boundNonce === 'string' && boundNonce.startsWith('mf1:') && !boundNonce.includes('<')) {
    if (process.env.BIND_FORCE !== '1') {
      throw new Error(
        `${outPath} already holds a bind receipt for @${parsed?.handle} (${boundNonce}); ` +
          'set BIND_FORCE=1 only if that receipt is meant to be replaced.',
      );
    }
  }
  return false;
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const accountId = requiredEnv(['MAKEFUN_ACCOUNT_ID']);
  const agentId = requiredEnv(['PREDICTED_AGENT_ID']);
  const handle = requiredEnv(['PREDICTED_AGENT_HANDLE']);
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-options-all-week-01';
  // 24/7 resting far-below-touch bind limit on BTC-USD; never fills, so
  // out_of_class_fills stays 0 and the race record is options-only.
  const symbol = process.env.BIND_SYMBOL?.trim() || 'BTC-USD';
  const assetClass = process.env.BIND_ASSET_CLASS?.trim() || 'crypto';
  const timeInForce = process.env.BIND_TIME_IN_FORCE?.trim() || 'gtc';
  const qty = process.env.BIND_QTY?.trim() || '0.0001';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  if (existingBind(outPath, handle, nonce)) return;
  const limitPrice = resolveFarBelowTouchPrice(symbol);

  const orderRequest = {
    client_order_id: nonce,
    symbol,
    asset_class: assetClass,
    side: 'buy',
    type: 'limit',
    qty,
    limit_price: limitPrice,
    time_in_force: timeInForce,
  };

  const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(orderRequest),
  });
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected OrderAccepted { order, receipt }');
  }
  // The receipt is the proof of binding, so it must name this nonce and
  // this agent; anything else means the wrong key or agent was used.
  if (accepted.order.client_order_id !== nonce || accepted.receipt.client_order_id !== nonce) {
    throw new Error('Accepted order does not carry the bind nonce; refusing to write PREDICTED.json');
  }
  if (accepted.receipt.agent_id && accepted.receipt.agent_id !== agentId) {
    throw new Error('Receipt agent_id does not match PREDICTED_AGENT_ID; refusing to write PREDICTED.json');
  }

  const payload = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
