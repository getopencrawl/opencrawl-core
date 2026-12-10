import {test} from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {setImmediate} from 'node:timers/promises';
import {readRecords} from '../dist/src/connectors/records.mjs';

const envelope = text => ({_airbyte_extracted_at: 1, _airbyte_data: {text}});
function store(bytes) {return {async *read() {for (let i = 0; i < bytes.length; i += 37) yield bytes.subarray(i, i + 37);}};}
test('large JSONL records preserve Unicode across gzip chunks, blank lines and an unterminated final line', async () => {
  const rows = [envelope('🌍é'.repeat(900000)), envelope('last line')];
  const compressed = gzipSync(rows.map(JSON.stringify).join('\n\n'));
  const seen = [], result = await readRecords(store(compressed), 'fixture', row => seen.push(row));
  assert.deepEqual(seen, rows); assert.equal(result.records, 2);
  assert.equal(result.sha256, createHash('sha256').update(compressed).digest('hex'));
});
test('oversized lines fail before consumption, both with and without a terminating newline', async () => {
  for (const suffix of ['', '\n']) {
    const compressed = gzipSync(JSON.stringify(envelope('x'.repeat(16 * 1024 * 1024))) + suffix);
    await assert.rejects(readRecords(store(compressed), 'fixture', () => assert.fail('oversized row consumed')), /line exceeds/);
  }
});
test('GitHub PR indexing and counting reach later rows after a large changed-file list', async () => {
  const source = {provider: 'github', stream: 'pull_requests'};
  const base = {repository: 'owner/repo', number: 17, body: 'Review the docs', reviews: [{id: 4, body: 'Looks good'}]};
  const first = {_airbyte_extracted_at: 1, _airbyte_data: {...base, files: [{patch: 'x'.repeat(17 * 1024 ** 2)}]}};
  const next = {_airbyte_extracted_at: 2, _airbyte_data: {repository: 'owner/repo', number: 18, files: []}};
  const compressed = gzipSync(JSON.stringify(first) + '\n' + JSON.stringify(next));
  for (const mode of ['index', 'count']) {
    const rows = [];
    const result = await readRecords(store(compressed), 'fixture', row => rows.push(row), {source, mode});
    assert.deepEqual(rows, [{_airbyte_extracted_at: 1, _airbyte_data: base}, next]);
    assert.deepEqual(result, {sha256: createHash('sha256').update(compressed).digest('hex'), records: 2});
  }
});
test('only the GitHub PR file list qualifies for the larger raw line limit', async () => {
  const source = {provider: 'github', stream: 'pull_requests'};
  const big = 'x'.repeat(16 * 1024 ** 2);
  const row = (_airbyte_data, meta = {}) => gzipSync(JSON.stringify({_airbyte_extracted_at: 1, _airbyte_data, _airbyte_meta: meta}));
  const validList = row({files: [{patch: big}]});
  const cases = [
    [validList, {provider: 'github', stream: 'issues'}, /line exceeds/],
    [validList, {provider: 'slack', stream: 'pull_requests'}, /line exceeds/],
    [row({files: [], body: big}), source, /line exceeds/],
    [row({files: big}), source, /line exceeds/],
    [row({files: [big, big]}), source, /line exceeds/],
    [row({files: [big]}, {changes: ['lossy']}), source, /lossy source changes/],
  ];
  for (const [bytes, scope, expected] of cases) {
    await assert.rejects(readRecords(store(bytes), 'fixture', () => assert.fail('invalid row consumed'), {source: scope}), expected);
  }
});
test('invalid UTF-8 at the end of a line fails closed', async () => {
  const compressed = gzipSync(Buffer.concat([Buffer.from('{"_airbyte_data":{"text":"'), Buffer.from([0xc3]), Buffer.from('"},"_airbyte_extracted_at":1}\n')]));
  await assert.rejects(readRecords(store(compressed), 'fixture', () => assert.fail('invalid UTF-8 consumed')), /UTF-8/);
});


test('decoder failures finish upstream cancellation before rejecting and leave no background reads', async () => {
  const consumerError = new Error('Consumer rejected record');
  const invalidUtf8 = Buffer.concat([Buffer.from('{"_airbyte_data":{"text":"'), Buffer.from([0xc3]), Buffer.from('"},"_airbyte_extracted_at":1}\n')]);
  const cases = [
    {bytes: gzipSync(JSON.stringify(envelope('valid')) + '\n'), consume: () => {throw consumerError;}, error: e => e === consumerError},
    {bytes: gzipSync(invalidUtf8), error: /UTF-8/},
    {bytes: gzipSync(JSON.stringify(envelope('x'.repeat(200))) + '\n'), options: {maxExpanded: 100}, error: /Expanded source exceeds/},
    {bytes: Buffer.from('invalid gzip stream'), error: /Invalid gzip/},
  ];
  for (const fixture of cases) {
    let closed = false, reads = 0;
    const trailing = gzipSync(JSON.stringify(envelope('unread')) + '\n');
    const activeStore = {async *read() {
      try {
        yield fixture.bytes;
        for (let i = 0; i < 1000; i++) {await setImmediate(); reads++; yield trailing;}
      } finally {
        // Real adapters may await body cancellation or release a network lease.
        await setImmediate(); closed = true;
      }
    }};
    await assert.rejects(readRecords(activeStore, 'fixture', fixture.consume || (() => assert.fail('invalid source consumed')), fixture.options), fixture.error);
    assert.equal(closed, true, 'source cleanup must finish before rejection');
    assert.ok(reads < 1000, 'a failed consumer must cancel the remaining source');
    const stoppedAt = reads;
    await setImmediate(); await setImmediate();
    assert.equal(reads, stoppedAt, 'no source work may escape the rejected operation');
  }
});

test('Linear indexing closes the scoped HTTP body before processing rows and preserves the archive checksum', async () => {
  const {createObjectStore} = await import('../dist/src/sessions/s3-store.mjs');
  const rows = Array.from({length: 2255}, (_, id) => envelope('history-' + id));
  const bytes = gzipSync(rows.map(JSON.stringify).join('\n'));
  let requests = 0, closed = false, count = 0;
  const archive = createObjectStore({bucket: 'archive', credentials: {accessKeyId: 'a', secretAccessKey: 's'}, fetch: async (url, {headers}) => {
    assert.equal(new URL(url).pathname, '/history.gz');
    assert.equal(headers.range, 'bytes=0-4194303'); requests++;
    let offset = 0;
    const body = new ReadableStream({pull(controller) {
      if (offset === bytes.length) {closed = true; controller.close(); return;}
      const end = Math.min(bytes.length, offset + 301); controller.enqueue(bytes.subarray(offset, end)); offset = end;
    }});
    return new Response(body, {status: 206, headers: {'content-range': `bytes 0-${bytes.length - 1}/${bytes.length}`}});
  }});
  const result = await readRecords(archive, 'history.gz', async value => {
    assert.equal(closed, true); assert.deepEqual(value, rows[count++]);
    if (count % 100 === 0) await setImmediate();
  }, {source: {provider: 'linear', stream: 'issue_history'}});
  assert.equal(requests, 1); assert.equal(result.records, rows.length);
  assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
});
