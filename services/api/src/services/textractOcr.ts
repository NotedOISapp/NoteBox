import { DetectDocumentTextCommand, TextractClient } from '@aws-sdk/client-textract';
import type { BoundReceiptProviderInput, ReceiptProviderOcrResult } from './receiptProviderApp.js';
import { ReceiptProviderServiceError } from './receiptProviderApp.js';

interface TextractClientLike {
  send(command: DetectDocumentTextCommand): Promise<{
    Blocks?: Array<{ BlockType?: string; Text?: string }>;
    $metadata?: { requestId?: string };
  }>;
}

export function createTextractOcr(client: TextractClientLike = new TextractClient({})) {
  return async (input: BoundReceiptProviderInput): Promise<ReceiptProviderOcrResult> => {
    let result: Awaited<ReturnType<TextractClientLike['send']>>;
    try {
      result = await client.send(new DetectDocumentTextCommand({ Document: { Bytes: input.bytes } }));
    } catch {
      throw new ReceiptProviderServiceError('TEXTRACT_UNAVAILABLE');
    }
    const text = (result.Blocks ?? [])
      .filter((block) => block.BlockType === 'LINE' && typeof block.Text === 'string')
      .map((block) => block.Text!.trim())
      .filter(Boolean)
      .join('\n');
    if (!text) throw new ReceiptProviderServiceError('OCR_NO_TEXT', 422);
    return {
      text,
      providerReference: result.$metadata?.requestId ? `textract:${result.$metadata.requestId}` : null,
    };
  };
}
