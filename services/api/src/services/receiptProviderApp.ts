import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

const MAX_RESPONSE_TEXT_BYTES = 1024 * 1024;

export interface BoundReceiptProviderInput {
  receiptId: string;
  bytes: Buffer;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  objectVersion: string;
}

export interface ReceiptProviderScanResult {
  status: 'clean' | 'rejected';
  code: string;
  providerReference: string | null;
}

export interface ReceiptProviderOcrResult {
  text: string;
  providerReference: string | null;
}

export class ReceiptProviderServiceError extends Error {
  constructor(public readonly code: string, public readonly statusCode = 503) {
    super(code);
    this.name = 'ReceiptProviderServiceError';
  }
}

export interface ReceiptProviderServerOptions {
  token?: string;
  maxBytes?: number;
  scan?: (input: BoundReceiptProviderInput) => Promise<ReceiptProviderScanResult>;
  extractText?: (input: BoundReceiptProviderInput) => Promise<ReceiptProviderOcrResult>;
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  response.writeHead(statusCode, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(payload));
}

function bearerToken(request: IncomingMessage): string | null {
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) return null;
  return authorization.slice('Bearer '.length);
}

function tokenMatches(actual: string | null, expected: string): boolean {
  if (!actual || expected.length < 32) return false;
  const actualDigest = createHash('sha256').update(actual, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

function singleHeader(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parsePositiveInteger(value: string | null): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

async function readBody(request: IncomingMessage, maximumBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maximumBytes) throw new ReceiptProviderServiceError('PROVIDER_REQUEST_TOO_LARGE', 413);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function resolveBoundInput(request: IncomingMessage, maximumBytes: number): Promise<BoundReceiptProviderInput> {
  const receiptId = singleHeader(request, 'x-notebox-receipt-id');
  const expectedSha256 = singleHeader(request, 'x-notebox-sha256');
  const objectVersion = singleHeader(request, 'x-notebox-object-version');
  const expectedSize = parsePositiveInteger(singleHeader(request, 'x-notebox-size-bytes'));
  const contentLength = parsePositiveInteger(singleHeader(request, 'content-length'));
  const contentType = singleHeader(request, 'content-type');
  if (
    !receiptId || receiptId.length > 255
    || !expectedSha256 || !/^[a-f0-9]{64}$/i.test(expectedSha256)
    || !objectVersion || objectVersion.length > 1024
    || !expectedSize || !contentLength || expectedSize !== contentLength
    || !contentType || contentType.length > 255
  ) {
    throw new ReceiptProviderServiceError('PROVIDER_BINDING_MISMATCH', 400);
  }
  if (expectedSize > maximumBytes) throw new ReceiptProviderServiceError('PROVIDER_REQUEST_TOO_LARGE', 413);

  const bytes = await readBody(request, maximumBytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== expectedSize || sha256 !== expectedSha256.toLowerCase()) {
    throw new ReceiptProviderServiceError('PROVIDER_BINDING_MISMATCH', 400);
  }
  return { receiptId, bytes, contentType, sizeBytes: bytes.length, sha256, objectVersion };
}

function sanitizeReference(reference: string | null): string | null {
  if (reference === null) return null;
  if (!reference || reference.length > 255 || /[\r\n]/.test(reference)) {
    throw new ReceiptProviderServiceError('PROVIDER_REFERENCE_INVALID');
  }
  return reference;
}

function sanitizeCode(code: string): string {
  if (!code || code.length > 128 || !/^[A-Z0-9_:-]+$/.test(code)) {
    throw new ReceiptProviderServiceError('PROVIDER_RESULT_INVALID');
  }
  return code;
}

async function handleProviderRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: Required<Pick<ReceiptProviderServerOptions, 'token' | 'maxBytes'>> & ReceiptProviderServerOptions,
): Promise<void> {
  if (request.method === 'GET' && request.url === '/health') {
    sendJson(response, 200, { status: 'healthy' });
    return;
  }
  if (request.method !== 'POST' || (request.url !== '/v1/scan' && request.url !== '/v1/extract')) {
    sendJson(response, 404, { error: 'NOT_FOUND' });
    return;
  }
  if (!tokenMatches(bearerToken(request), options.token)) {
    request.resume();
    sendJson(response, 401, { error: 'UNAUTHORIZED' });
    return;
  }

  const input = await resolveBoundInput(request, options.maxBytes);
  if (request.url === '/v1/scan') {
    if (!options.scan) throw new ReceiptProviderServiceError('SCAN_PROVIDER_NOT_CONFIGURED');
    const result = await options.scan(input);
    if (result.status !== 'clean' && result.status !== 'rejected') {
      throw new ReceiptProviderServiceError('SCAN_RESULT_INVALID');
    }
    sendJson(response, 200, {
      receiptId: input.receiptId,
      sha256: input.sha256,
      objectVersion: input.objectVersion,
      status: result.status,
      code: sanitizeCode(result.code),
      providerReference: sanitizeReference(result.providerReference),
    });
    return;
  }

  if (!options.extractText) throw new ReceiptProviderServiceError('OCR_PROVIDER_NOT_CONFIGURED');
  const result = await options.extractText(input);
  if (!result.text.trim()) throw new ReceiptProviderServiceError('OCR_NO_TEXT', 422);
  if (Buffer.byteLength(result.text, 'utf8') > MAX_RESPONSE_TEXT_BYTES) {
    throw new ReceiptProviderServiceError('OCR_TEXT_TOO_LARGE', 422);
  }
  sendJson(response, 200, {
    receiptId: input.receiptId,
    sha256: input.sha256,
    objectVersion: input.objectVersion,
    text: result.text,
    providerReference: sanitizeReference(result.providerReference),
  });
}

export function createReceiptProviderServer(options: ReceiptProviderServerOptions = {}): Server {
  const configured = {
    ...options,
    token: options.token ?? '',
    maxBytes: options.maxBytes ?? 10 * 1024 * 1024,
  };
  return createServer((request, response) => {
    void handleProviderRequest(request, response, configured).catch((error: unknown) => {
      const known = error instanceof ReceiptProviderServiceError;
      sendJson(response, known ? error.statusCode : 500, {
        error: known ? error.code : 'PROVIDER_INTERNAL_ERROR',
      });
    });
  });
}
