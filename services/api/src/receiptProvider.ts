import { createClamAvScanner } from './services/clamAvScanner.js';
import { createReceiptProviderServer } from './services/receiptProviderApp.js';
import { createTextractOcr } from './services/textractOcr.js';
import { logInfo } from './utils/logger.js';

function positiveInteger(value: string | undefined, fallback: number, label: string): number {
  const resolved = value ?? String(fallback);
  if (!/^\d+$/.test(resolved)) throw new Error(`${label}_INVALID`);
  const parsed = Number(resolved);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${label}_INVALID`);
  return parsed;
}

const token = (process.env.RECEIPT_PROVIDER_SHARED_TOKEN ?? '').trim();
if (token.length < 32) throw new Error('RECEIPT_PROVIDER_SHARED_TOKEN_REQUIRED');

const port = positiveInteger(process.env.PORT, 3002, 'PORT');
const maxBytes = positiveInteger(process.env.RECEIPT_PROCESSING_MAX_BYTES, 10 * 1024 * 1024, 'RECEIPT_PROCESSING_MAX_BYTES');
const clamAvPort = positiveInteger(process.env.CLAMAV_PORT, 3310, 'CLAMAV_PORT');
const clamAvTimeoutMs = positiveInteger(process.env.CLAMAV_TIMEOUT_MS, 15_000, 'CLAMAV_TIMEOUT_MS');

const server = createReceiptProviderServer({
  token,
  maxBytes,
  scan: createClamAvScanner({
    host: process.env.CLAMAV_HOST ?? '127.0.0.1',
    port: clamAvPort,
    timeoutMs: clamAvTimeoutMs,
  }),
  extractText: createTextractOcr(),
});

server.listen(port, '0.0.0.0', () => {
  logInfo('NoteBox private Receipt provider started.', { port });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
