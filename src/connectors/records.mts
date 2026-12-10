import {errorMetadata} from './types.mjs';
import type {ConnectorStore, AirbyteEnvelope, Provider} from './types.mjs';
import {createGunzip} from 'node:zlib';
import {createHash} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import {invalidRecord} from './scope.mjs';

const maxRecordBytes = 16 * 1024 * 1024;
const maxPullRequestBytes = 2 * maxRecordBytes;
type DecodeOptions = {
  heartbeat?: (progress: Record<string, number>) => void;
  source?: {provider: Provider; stream: string};
  maxExpanded?: number;
};
type Decoded = Promise<{sha256:string; records:number}>;
export function readRecords<T = Record<string, unknown>>(store: ConnectorStore, key: string, consume: (envelope: AirbyteEnvelope<T>) => unknown, options?: DecodeOptions & {mode?:'index'}): Decoded;
export function readRecords<T = Record<string, unknown>>(store: ConnectorStore, key: string, consume: (envelope: Pick<AirbyteEnvelope<T>, '_airbyte_data'>) => unknown, options: DecodeOptions & {mode:'count'}): Decoded;
/** Both consumers validate and bound the same raw bytes. Indexed documents additionally
 * require extraction timestamps and lossless changes; counts use the landed primary key. */
export async function readRecords<T = Record<string, unknown>>(store: ConnectorStore, key: string, consume: (envelope: AirbyteEnvelope<T>) => unknown,
  {heartbeat = (_progress: Record<string, number>) => {}, source, maxExpanded = (source?.provider === 'github' ? 2 : 1) * 1024 ** 3, mode = 'index'}: DecodeOptions & {mode?:'index'|'count'} = {}) {
  const hash = createHash('sha256');
  const rawLineLimit = source?.provider === 'github' && source.stream === 'pull_requests' ? maxPullRequestBytes : maxRecordBytes;
  async function* compressedChunks() {
    const input = store.read ? store.read(key, {maxBytes: 256 * 1024 * 1024, ...(source?.provider === 'linear' && mode === 'index' && {bufferedRanges: true})}) : [await store.get(key, {maxBytes: 256 * 1024 * 1024})];
    let compressed = 0;
    for await (const bytes of input) {
      if (!bytes) throw new Error('Source object is not available');
      compressed += bytes.length;
      if (compressed > 256 * 1024 * 1024) invalidRecord('Source exceeds compressed limit');
      hash.update(bytes); yield bytes;
    }
  }
  let parts: Uint8Array[] = []; let lineBytes = 0, expanded = 0, records = 0;
  const decoder = new TextDecoder('utf-8', {fatal: true});
  function append(bytes: Uint8Array) {
    lineBytes += bytes.length;
    if (lineBytes > rawLineLimit) invalidRecord('Airbyte line exceeds supported size');
    if (bytes.length) parts.push(bytes);
  }
  async function flushLine() {
    const oversized = lineBytes > maxRecordBytes;
    const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts, lineBytes);
    parts = []; lineBytes = 0;
    await line(decoder.decode(bytes), oversized);
  }
  async function line(value: string, oversized: boolean) {
    if (!value.trim()) {
      if (oversized) invalidRecord('Airbyte line exceeds supported size');
      return;
    }
    let envelope: AirbyteEnvelope<T>;
    try {envelope = JSON.parse(value) as AirbyteEnvelope<T>;} catch {invalidRecord('Invalid Airbyte JSON');}
    if (!envelope?._airbyte_data || typeof envelope._airbyte_data !== 'object' || Array.isArray(envelope._airbyte_data)) invalidRecord('Invalid Airbyte envelope');
    if (oversized) {
      // PR summaries, reviews and entity counts do not consume the changed-file
      // patches. The original compressed bytes still feed the receipt digest.
      const data = envelope._airbyte_data as T & {files?: unknown};
      if (!Array.isArray(data.files)) invalidRecord('Airbyte line exceeds supported size');
      delete data.files;
      let retained: string;
      try {retained = JSON.stringify(envelope);} catch {invalidRecord('Airbyte line exceeds supported size');}
      if (Buffer.byteLength(retained) > maxRecordBytes) invalidRecord('Airbyte line exceeds supported size');
    }
    if (mode !== 'count') {
      if (!Number.isSafeInteger(envelope._airbyte_extracted_at) || envelope._airbyte_extracted_at < 0) invalidRecord('Invalid Airbyte envelope');
      if (envelope._airbyte_meta?.changes?.length) invalidRecord('Airbyte record contains lossy source changes');
    }
    await consume(envelope); records++;
    if (records % 100 === 0) heartbeat({records});
  }
  try {
    // Own the entire stream lifetime: a validation/consumer failure must close
    // the source and gunzip before this operation rejects, including async cleanup.
    await pipeline(compressedChunks(), createGunzip(), async output => {
      for await (const bytes of output) {
        expanded += bytes.length;
        if (expanded > maxExpanded) invalidRecord('Expanded source exceeds limit');
        // Scan each decompressed byte once. Large ignored diffs can make a JSONL
        // record several MiB; rescanning/concatenating its prefix on every 16 KiB
        // gunzip chunk makes decoding quadratic in record size.
        let start = 0, end;
        while ((end = bytes.indexOf(10, start)) >= 0) {
          append(bytes.subarray(start, end)); await flushLine(); start = end + 1;
        }
        append(bytes.subarray(start));
      }
      if (lineBytes) await flushLine();
    });
  } catch (error) {
    if (['Z_DATA_ERROR', 'Z_BUF_ERROR', 'ERR_ENCODING_INVALID_ENCODED_DATA'].includes(errorMetadata(error).code || '')) invalidRecord('Invalid gzip or UTF-8 source');
    throw error;
  }
  return {sha256: hash.digest('hex'), records};
}
