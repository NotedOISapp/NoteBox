import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReceiptProviderServer } from './receiptProviderApp.js';
import { parseClamAvResponse } from './clamAvScanner.js';
import { createTextractOcr } from './textractOcr.js';

const TOKEN = 'test-provider-token-at-least-32-characters';
const RECEIPT_ID = 'receipt-1';
const OBJECT_VERSION = 'object-version-1';
const BYTES = Buffer.from('private receipt bytes');
const SHA256 = 'f2dedc0aaa0c3209e8d90c97c033fc45ec72116e4dae06c850d8dff078f96d89';

const servers: ReturnType<typeof createReceiptProviderServer>[] = [];

async function startServer(overrides: Parameters<typeof createReceiptProviderServer>[0] = {}) {
  const server = createReceiptProviderServer({
    token: TOKEN,
    maxBytes: 1024,
    scan: vi.fn(async () => ({ status: 'clean' as const, code: 'SCAN_CLEAN', providerReference: 'clamav:test' })),
    extractText: vi.fn(async () => ({ text: 'Taxi receipt $24.00', providerReference: 'textract:test' })),
    ...overrides,
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

function boundHeaders(token = TOKEN) {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'image/jpeg',
    'content-length': String(BYTES.length),
    'x-notebox-receipt-id': RECEIPT_ID,
    'x-notebox-sha256': SHA256,
    'x-notebox-object-version': OBJECT_VERSION,
    'x-notebox-size-bytes': String(BYTES.length),
  };
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    server.close();
    await once(server, 'close');
  }));
});

describe('private Receipt processing provider', () => {
  it('rejects unauthenticated private bytes without invoking a processor', async () => {
    const scan = vi.fn();
    const baseUrl = await startServer({ scan });

    const response = await fetch(`${baseUrl}/v1/scan`, {
      method: 'POST',
      headers: boundHeaders('wrong-token-that-is-still-at-least-32-characters'),
      body: BYTES,
    });

    expect(response.status).toBe(401);
    expect(scan).not.toHaveBeenCalled();
  });

  it('binds the exact Receipt identity, digest, object version, and bytes in a clean scan response', async () => {
    const scan = vi.fn(async () => ({ status: 'clean' as const, code: 'SCAN_CLEAN', providerReference: 'clamav:1.4' }));
    const baseUrl = await startServer({ scan });

    const response = await fetch(`${baseUrl}/v1/scan`, {
      method: 'POST', headers: boundHeaders(), body: BYTES,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      receiptId: RECEIPT_ID,
      sha256: SHA256,
      objectVersion: OBJECT_VERSION,
      status: 'clean',
      code: 'SCAN_CLEAN',
      providerReference: 'clamav:1.4',
    });
    expect(scan).toHaveBeenCalledWith(expect.objectContaining({
      receiptId: RECEIPT_ID,
      sha256: SHA256,
      objectVersion: OBJECT_VERSION,
      bytes: BYTES,
    }));
  });

  it('rejects a digest or size mismatch before invoking a provider', async () => {
    const scan = vi.fn();
    const baseUrl = await startServer({ scan });
    const headers = boundHeaders();
    headers['x-notebox-sha256'] = '0'.repeat(64);

    const response = await fetch(`${baseUrl}/v1/scan`, { method: 'POST', headers, body: BYTES });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'PROVIDER_BINDING_MISMATCH' });
    expect(scan).not.toHaveBeenCalled();
  });

  it('returns only extracted text and bound provenance from the OCR adapter', async () => {
    const extractText = vi.fn(async () => ({ text: 'Taxi receipt $24.00', providerReference: 'textract:req-1' }));
    const baseUrl = await startServer({ extractText });

    const response = await fetch(`${baseUrl}/v1/extract`, {
      method: 'POST', headers: boundHeaders(), body: BYTES,
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      receiptId: RECEIPT_ID,
      sha256: SHA256,
      objectVersion: OBJECT_VERSION,
      text: 'Taxi receipt $24.00',
      providerReference: 'textract:req-1',
    });
    expect(extractText).toHaveBeenCalledOnce();
  });

  it('exposes a content-free health response', async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'healthy' });
  });
});

describe('Receipt provider integrations', () => {
  it('maps ClamAV clean and infected responses without exposing document bytes', () => {
    expect(parseClamAvResponse('stream: OK\u0000')).toEqual({ status: 'clean', code: 'SCAN_CLEAN' });
    expect(parseClamAvResponse('stream: Eicar-Signature FOUND\u0000')).toEqual({ status: 'rejected', code: 'SCAN_MALWARE_DETECTED' });
    expect(() => parseClamAvResponse('stream: scan failed ERROR\u0000')).toThrowError('CLAMAV_SCAN_ERROR');
  });

  it('extracts LINE blocks through Textract without logging or persisting source bytes', async () => {
    const send = vi.fn(async () => ({
      DocumentMetadata: { Pages: 1 },
      Blocks: [
        { BlockType: 'WORD', Text: 'ignored-word' },
        { BlockType: 'LINE', Text: 'Taxi receipt' },
        { BlockType: 'LINE', Text: '$24.00' },
      ],
      $metadata: { requestId: 'request-1' },
    }));
    const extractText = createTextractOcr({ send });

    await expect(extractText({
      receiptId: RECEIPT_ID,
      sha256: SHA256,
      objectVersion: OBJECT_VERSION,
      contentType: 'image/jpeg',
      sizeBytes: BYTES.length,
      bytes: BYTES,
    })).resolves.toEqual({
      text: 'Taxi receipt\n$24.00',
      providerReference: 'textract:request-1',
    });
    expect(send).toHaveBeenCalledOnce();
  });
});
