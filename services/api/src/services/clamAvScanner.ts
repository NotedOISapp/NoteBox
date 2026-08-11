import net from 'node:net';
import type { BoundReceiptProviderInput, ReceiptProviderScanResult } from './receiptProviderApp.js';
import { ReceiptProviderServiceError } from './receiptProviderApp.js';

const CLAMAV_CHUNK_BYTES = 64 * 1024;
const MAX_CLAMAV_RESPONSE_BYTES = 4096;

export function parseClamAvResponse(rawResponse: string): Pick<ReceiptProviderScanResult, 'status' | 'code'> {
  const response = rawResponse.replaceAll('\u0000', '').trim();
  if (/:\s+OK$/i.test(response)) return { status: 'clean', code: 'SCAN_CLEAN' };
  if (/:\s+.+\s+FOUND$/i.test(response)) return { status: 'rejected', code: 'SCAN_MALWARE_DETECTED' };
  throw new ReceiptProviderServiceError('CLAMAV_SCAN_ERROR');
}

function framedChunk(chunk: Buffer): Buffer {
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(chunk.length, 0);
  return Buffer.concat([length, chunk]);
}

async function scanBytes(host: string, port: number, timeoutMs: number, bytes: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const responseChunks: Buffer[] = [];
    let responseBytes = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(Buffer.concat(responseChunks).toString('utf8'));
    };
    socket.setTimeout(timeoutMs, () => finish(new ReceiptProviderServiceError('CLAMAV_TIMEOUT')));
    socket.once('error', () => finish(new ReceiptProviderServiceError('CLAMAV_UNAVAILABLE')));
    socket.on('data', (chunk: Buffer) => {
      responseBytes += chunk.length;
      if (responseBytes > MAX_CLAMAV_RESPONSE_BYTES) {
        finish(new ReceiptProviderServiceError('CLAMAV_RESPONSE_TOO_LARGE'));
        return;
      }
      responseChunks.push(chunk);
      if (chunk.includes(0)) finish();
    });
    socket.once('end', () => finish());
    socket.once('connect', () => {
      socket.write(Buffer.from('zINSTREAM\u0000', 'utf8'));
      for (let offset = 0; offset < bytes.length; offset += CLAMAV_CHUNK_BYTES) {
        socket.write(framedChunk(bytes.subarray(offset, offset + CLAMAV_CHUNK_BYTES)));
      }
      socket.end(Buffer.alloc(4));
    });
  });
}

export function createClamAvScanner(options: { host?: string; port?: number; timeoutMs?: number } = {}) {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3310;
  const timeoutMs = options.timeoutMs ?? 15_000;
  return async (input: BoundReceiptProviderInput): Promise<ReceiptProviderScanResult> => ({
    ...parseClamAvResponse(await scanBytes(host, port, timeoutMs, input.bytes)),
    providerReference: 'clamav:clamd',
  });
}
