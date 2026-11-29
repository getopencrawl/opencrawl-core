import {parentPort, workerData} from 'node:worker_threads';
import {createSqliteRealm} from './sqlite.mjs';
import type {SqliteCall, SqliteSpec} from './sqlite-thread.mjs';

interface SqliteThreadState {__opencrawlSqliteWorker?: boolean; __opencrawlSqliteCancel?: Int32Array}
const state = globalThis as typeof globalThis & SqliteThreadState;
state.__opencrawlSqliteWorker = true;
state.__opencrawlSqliteCancel = new Int32Array((workerData as {cancel: SharedArrayBuffer}).cancel);

interface Job {id: number; spec: SqliteSpec; call: SqliteCall}
function pack(error: unknown) {
  const value = error as {message?: unknown; status?: unknown; permanent?: unknown; writeOutcome?: unknown; code?: unknown};
  return {
    message: typeof value?.message === 'string' && value.message ? value.message : 'SQLite search failed',
    status: typeof value?.status === 'number' ? value.status : undefined,
    permanent: value?.permanent === true,
    writeOutcome: typeof value?.writeOutcome === 'string' ? value.writeOutcome : undefined,
    code: typeof value?.code === 'string' ? value.code : undefined,
  };
}
async function run(spec: SqliteSpec, call: SqliteCall) {
  const realm = createSqliteRealm(spec);
  switch (call.op) {
    case 'ensureIndex': return realm.ensureIndex();
    case 'refresh': return realm.refresh(call.principal);
    case 'search': return realm.collection(call.corpus).search(call.principal, call.body, {createIfMissing: call.createIfMissing});
    case 'mget': return realm.collection(call.corpus).mget(call.principal, call.ids);
    case 'bulk': return realm.collection(call.corpus).bulk(call.principal, call.items);
    case 'delete': return realm.collection(call.corpus).delete(call.principal, call.ids);
    case 'byQuery': return realm.collection(call.corpus).byQuery(call.principal, call.operation, call.query, call.mutation);
    case 'update': return realm.collection(call.corpus).update(call.principal, call.id, call.update);
    default: {const unreachable: never = call; return unreachable;}
  }
}
if (!parentPort) throw new Error('SQLite thread requires a parent port');
parentPort.on('message', (job: Job) => {
  void run(job.spec, job.call).then(
    result => parentPort?.postMessage({id: job.id, ok: true, result}),
    error => parentPort?.postMessage({id: job.id, ok: false, error: pack(error)}),
  );
});
