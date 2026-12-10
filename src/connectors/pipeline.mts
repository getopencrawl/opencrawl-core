import {createHash, randomUUID} from 'node:crypto';
import type {PipelineOptions, DocumentItem, AirbyteEnvelope, SlackFileRecord, SlackRecord, GitHubRecord} from './types.mjs';
import {authorize, indexingReceiptPrefix, objectStream, receiptKey, selectedObject, validateBinding} from './scope.mjs';
import {documentTextVersion, UnsupportedDocumentFormat} from './document-text.mjs';
import {normalizeSlackFile} from './slack-files.mjs';
import {normalizeSlack} from './slack.mjs';
import {normalizeGitHub} from './github.mjs';
import {normalizeLinear, linearResourceId} from './linear.mjs';
import {readRecords} from './records.mjs';
import {createWorkspacePipeline} from './workspace-pipeline.mjs';
import {pipelineVersion} from './scope.mjs';


const visibilityCursor = 'linear-visibility:';
const visibilityIntervalMs = 60 * 60 * 1000;

/** One fixed authorized connection, one scoped bucket adapter, one scoped index. */
export function createConnectorPipeline({binding, store, search, linear, checkActive = async () => {}, heartbeat = () => {}}: PipelineOptions,
  {listPendingOnly = false, startVisibility}: {listPendingOnly?: boolean; startVisibility?: (cursor: string) => Promise<void>} = {}) {
  validateBinding(binding);
  if(binding.provider==='linear'&&!linear)throw new Error('Linear permission adapter required for indexing');
  if (['granola', 'circleback', 'notion'].includes(binding.provider)) return createWorkspacePipeline({binding, store, search, checkActive, heartbeat});
  const principal = {tenantId: binding.tenantId};
  const receiptPrefix = indexingReceiptPrefix(binding, search.identity);
  const visibilityInputKey = receiptPrefix + 'linear-visibility-input';
  const visibilityReceiptKey = receiptPrefix + 'linear-visibility.json';
  // Format decisions are scoped to this extractor and index. A matching archive
  // digest is required because an operator may replace bytes under a source key.
  const unsupportedKey = (receipt: string) => receiptPrefix + 'unsupported/' + documentTextVersion + '/' + receipt.slice(receiptPrefix.length);
  async function needsIndexing(key: string) {
    const receipt = receiptKey(binding, search.identity, key);
    if (await store.get(receipt, {maxBytes: 8192})) return false;
    if (binding.provider !== 'slack' || objectStream(binding, key) !== 'file_documents') return true;
    const decision = await store.get(unsupportedKey(receipt), {maxBytes: 128});
    if (!decision || !/^[a-f0-9]{64}$/.test(decision.toString())) return true;
    // Oversized or unreadable sources take the ordinary durable activity path.
    const raw = await store.get(key, {maxBytes: 128 * 1024});
    return !raw || createHash('sha256').update(raw).digest('hex') !== decision.toString();
  }
  async function active() { authorize(principal, binding); await checkActive(binding); }
  return {
    async listPage({cursor}: {cursor?: string | null} = {}) {
      await active();
      if (binding.provider === 'linear' && cursor?.startsWith(visibilityCursor)) {
        if (!search.listLinearResources || !search.setLinearAvailability) throw new Error('Linear index reconciliation unavailable');
        // An idle five-minute index poll only reads the receipts. New source files or an
        // hour without a successful sweep also cover removals that emit no incremental rows.
        let [generation, after = ''] = cursor.slice(visibilityCursor.length).split('/');
        if (!generation) {
          generation = (await store.get(visibilityInputKey, {maxBytes: 128}))?.toString() || 'initial';
          const saved = await store.get(visibilityReceiptKey, {maxBytes: 1024});
          if (saved) {
            const receipt = JSON.parse(saved.toString()) as {generation: string; completedAt: number};
            const age = Date.now() - receipt.completedAt;
            if (receipt.generation === generation && age >= 0 && age < visibilityIntervalMs) return {keys: [], cursor: null, ignored: 0};
          }
        }
        if (startVisibility) {
          await active();
          await startVisibility(visibilityCursor + generation + '/' + after);
          return {keys: [], cursor: null, ignored: 0};
        }
        const page = await search.listLinearResources(principal, binding, after);
        if (page.resources.length) {
          const visible = await linear!.describeMany(page.resources.map(resource => resource.sourceId));
          for (const available of [false, true]) {
            const changed = page.resources.filter(resource => resource.available !== available && visible.has(resource.sourceId) === available);
            if (changed.length) {
              await active();
              await search.setLinearAvailability(principal, binding, changed, available);
            }
          }
        }
        if (!page.after) {
          await active();
          await store.put(visibilityReceiptKey, Buffer.from(JSON.stringify({generation, completedAt: Date.now()})), 'application/json');
        }
        return {keys: [], cursor: page.after ? visibilityCursor + generation + '/' + page.after : null, ignored: 0};
      }
      const page = await store.listPage(binding.rawPrefix, {continuationToken: cursor, maxKeys: 100});
      const keys = page.keys.filter(key => selectedObject(binding, key));
      const next = page.nextToken || (binding.provider === 'linear' ? visibilityCursor : null);
      const ignored = page.keys.length - keys.length;
      if (!listPendingOnly || !keys.length) return {keys, cursor: next, ignored};

      const pending: string[] = [];
      for (let start = 0; start < keys.length; start += 8) {
        const group = keys.slice(start, start + 8);
        const checks = await Promise.allSettled(group.map(needsIndexing));
        for (const [i, check] of checks.entries()) {
          if (check.status === 'rejected' || check.value) pending.push(group[i]);
        }
      }
      await active();
      return {keys: pending, cursor: next, ignored};
    },
    async processObject({key}: {key: string}) {
      await active();
      const stream = objectStream(binding, key);
      const receipt = receiptKey(binding, search.identity, key);
      if (await store.get(receipt, {maxBytes: 8192})) return {status: 'already-indexed', records: 0};
      let batch: DocumentItem[] = []; let records = 0, batchBytes = 0;
      let unsupported: UnsupportedDocumentFormat | undefined;
      let linearRows: AirbyteEnvelope[] = [], linearBytes = 0;
      async function flush() {
        if (!batch.length) return;
        await active();
        await search.putDocuments(principal, binding, batch);
        records += batch.length; batch = []; batchBytes = 0;
        heartbeat({records});
      }
      async function enqueue(normalized: DocumentItem) {
        const bytes = Buffer.byteLength(JSON.stringify(normalized));
        if (batch.length >= 100 || batchBytes + bytes > 1024 * 1024) await flush();
        if (binding.provider !== 'slack' && !normalized.document.parentId && batch.some(d => d.document.parentId)) await flush();
        batch.push(normalized); batchBytes += bytes;
      }
      async function flushLinear() {
        if(!linearRows.length)return;
        await active();
        const contexts=await linear!.describeMany(linearRows.map(envelope=>linearResourceId(stream,envelope._airbyte_data)));
        for(const envelope of linearRows){
          const id=linearResourceId(stream,envelope._airbyte_data),context=contexts.get(id);
          if(!context)continue;
          const documents=normalizeLinear(binding,stream,envelope,key,context);
          for(const normalized of documents)await enqueue(normalized);
        }
        await flush();
        linearRows=[];linearBytes=0;
      }
      const result = await readRecords(store, key, async envelope => {
        if (unsupported) throw unsupported; // Only a verified single-row archive can be skipped.
        if(binding.provider==='linear'){
          linearResourceId(stream,envelope._airbyte_data);
          const bytes=Buffer.byteLength(JSON.stringify(envelope));
          if(linearRows.length>=100||linearBytes+bytes>1024*1024)await flushLinear();
          linearRows.push(envelope);linearBytes+=bytes;return;
        }
        if(binding.provider==='slack' && stream==='file_documents') {
          await flush();
          const file=await normalizeSlackFile(binding,envelope as AirbyteEnvelope<SlackFileRecord>,key,{store}).catch(error => {
            if (!(error instanceof UnsupportedDocumentFormat) || records) throw error;
            unsupported = error;
            return null;
          });
          if (!file) return;
          // Publish the manifest only after every immutable chunk has committed.
          for(let offset=0;offset<file.chunks.length;offset+=8) {
            await active();await search.putDocuments(principal,binding,file.chunks.slice(offset,offset+8));
            heartbeat({records, fileChunks:Math.min(offset+8,file.chunks.length)});
          }
          await active();await search.putDocuments(principal,binding,[file.manifest]);
          records++;heartbeat({records});return;
        }
        const documents = binding.provider === 'slack' ? [normalizeSlack(binding, stream, envelope as AirbyteEnvelope<SlackRecord>, key)] : normalizeGitHub(binding, stream, envelope as AirbyteEnvelope<GitHubRecord>, key);
        for (const normalized of documents) await enqueue(normalized);
      }, {heartbeat, source: {provider: binding.provider, stream}});
      if (unsupported) {
        await active();
        await store.put(unsupportedKey(receipt), Buffer.from(result.sha256), 'text/plain');
        throw unsupported;
      }
      await flush();
      await flushLinear();
      await active();
      if (binding.provider === 'linear') await store.put(visibilityInputKey, Buffer.from(randomUUID()), 'text/plain');
      // Only acknowledge after every bulk item succeeded. Partial writes replay safely.
      await store.put(receipt, Buffer.from(JSON.stringify({pipeline: pipelineVersion(binding), key, sha256: result.sha256, sourceRecords: result.records, records})), 'application/json');
      return {status: 'indexed', records};
    },
  };
}
