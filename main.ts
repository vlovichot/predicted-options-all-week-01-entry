// Quality Momentum Options — sandbox entrypoint for predicted-options-all-week-01.
//
// The make.fun grading sandbox is offline and carries no secrets
// (env_secrets: false), so this file does exactly one job: it validates the
// bind receipt committed at the repository root and copies it, byte for
// byte, into the output directory the grader reads. All live trading happens
// outside the sandbox, in node/bot.mjs, against api.predicted.gg.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RECEIPT_NAME = 'PREDICTED.json';

// Where the repository root may sit, most specific first: the harness tells
// us through MAKEFUN_BOT_DIR, but a plain local run has neither that nor
// /bot, so fall back to the working directory and to this file's folder.
function candidateRoots(): string[] {
  const roots: string[] = [];
  const fromEnv = process.env.MAKEFUN_BOT_DIR?.trim();
  if (fromEnv) roots.push(fromEnv);
  roots.push(process.cwd());
  roots.push(dirname(fileURLToPath(import.meta.url)));
  roots.push('/bot');
  return [...new Set(roots)];
}

function findReceipt(): string {
  for (const root of candidateRoots()) {
    const candidate = join(root, RECEIPT_NAME);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`${RECEIPT_NAME} not found under: ${candidateRoots().join(', ')}`);
}

// A receipt that does not parse, or that lost its handle/order/receipt
// members, would fail intake anyway; failing loudly here keeps the cause
// obvious instead of handing the grader a silently broken file.
function checkReceiptShape(raw: string): string {
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`${RECEIPT_NAME} must hold a JSON object`);
  }
  const record = parsed as Record<string, unknown>;
  for (const field of ['handle', 'order', 'receipt']) {
    if (!(field in record)) {
      throw new Error(`${RECEIPT_NAME} is missing its "${field}" member`);
    }
  }
  const order = record.order as Record<string, unknown> | null;
  const nonce = order !== null && typeof order === 'object' ? String(order.client_order_id ?? '') : '';
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) {
    throw new Error(`${RECEIPT_NAME} order does not carry an mf1:<base32> bind nonce`);
  }
  const receipt = record.receipt as Record<string, unknown> | null;
  const receiptNonce =
    receipt !== null && typeof receipt === 'object' ? String(receipt.client_order_id ?? '') : '';
  if (receiptNonce !== nonce) {
    throw new Error(`${RECEIPT_NAME} order and receipt bind nonces disagree`);
  }
  return String(record.handle);
}

function main(): void {
  const source = findReceipt();
  // Keep the receipt as bytes end to end: validation reads a UTF-8 view,
  // but what lands in the output directory is the file exactly as committed.
  const bytes = readFileSync(source);
  const handle = checkReceiptShape(bytes.toString('utf8'));

  const outputDir = process.env.MAKEFUN_OUTPUT_DIR?.trim() || '/output';
  mkdirSync(outputDir, { recursive: true });
  const destination = join(outputDir, RECEIPT_NAME);
  writeFileSync(destination, bytes);
  console.log(`copied ${RECEIPT_NAME} for @${handle} (${bytes.length} bytes, bind verified) to ${destination}`);
}

try {
  main();
} catch (err) {
  console.error(`main.ts failed: ${(err as Error).message}`);
  process.exit(1);
}
