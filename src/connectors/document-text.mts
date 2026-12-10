import type {ExtractionResult} from './types.mjs';
import {Worker} from 'node:worker_threads';
import {createHash} from 'node:crypto';

// Bump when supported formats change so rejected originals are reconsidered.
export const documentTextVersion = 'document-text-v1';

export class UnsupportedDocumentFormat extends Error {
  readonly permanent = true;
  constructor() { super('Document text extraction failed: unsupported format; source retained for inspection'); }
}

const MAX_BYTES = 20 * 1024 * 1024;
/** Extract API/document text layers only. Never fetch links, execute document code,
 * or OCR images. Parsing runs in a disposable thread with a bounded lifetime. */
export async function extractDocumentText(bytes: Uint8Array, {mediaType, signal, timeoutMs = 60000}: {mediaType?: string; signal?: AbortSignal; timeoutMs?: number} = {}) {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > MAX_BYTES) throw new Error('Invalid document byte length');
  if (typeof mediaType !== 'string' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error('Invalid document extraction options');
  signal?.throwIfAborted();
  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
  const data = Uint8Array.from(bytes);
  const worker = new Worker(new URL('./document-text-worker.mjs', import.meta.url), {
    workerData: {bytes: data, mediaType: mediaType.split(';')[0].trim().toLowerCase()}, transferList: [data.buffer],
    resourceLimits: {maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32}, env: {},
    // Parser diagnostics can contain document text. Return only the explicit result.
    stdout: true, stderr: true,
  });
  worker.stdout.resume(); worker.stderr.resume();
  try {
    const result = await new Promise<ExtractionResult>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Document extraction timed out')), timeoutMs);
      const abort = () => reject(signal?.reason || new Error('Document extraction aborted'));
      signal?.addEventListener('abort', abort, {once: true});
      if (signal?.aborted) abort();
      const cleanup = () => {clearTimeout(timer); signal?.removeEventListener('abort', abort);};
      worker.once('message', (message: ExtractionResult & {error?: string; unsupported?: boolean}) => {
        cleanup();
        if (message.unsupported === true) reject(new UnsupportedDocumentFormat());
        else if (message.error) reject(new Error(message.error));
        else resolve(message);
      });
      worker.once('error', () => {cleanup(); reject(new Error('Document parser failed'));});
      worker.once('exit', code => {cleanup(); reject(new Error('Document parser exited without a result'));});
    });
    return {sourceSha256, sourceBytes: bytes.byteLength, extractor: documentTextVersion, ...result};
  } finally {await worker.terminate();}
}
