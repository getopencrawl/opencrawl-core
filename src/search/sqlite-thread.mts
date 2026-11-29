import {Worker} from 'node:worker_threads';
import type {Corpus, DocumentItem, QueryBody, SearchDocument} from './types.mjs';
import type {TenantPrincipal} from '../sessions/types.mjs';
import {fail} from './realm-format.mjs';

export interface SqliteSpec {
  endpoint: string; tenantId?: string; environment?: string; generation?: string; index?: string;
}
export type SqliteCall =
  | {op: 'ensureIndex'}
  | {op: 'refresh'; principal: TenantPrincipal}
  | {op: 'search'; corpus: Corpus; principal: TenantPrincipal; body: QueryBody; createIfMissing: boolean}
  | {op: 'mget'; corpus: Corpus; principal: TenantPrincipal; ids: string[]}
  | {op: 'bulk'; corpus: Corpus; principal: TenantPrincipal; items: DocumentItem[]}
  | {op: 'delete'; corpus: Corpus; principal: TenantPrincipal; ids: string[]}
  | {op: 'byQuery'; corpus: Corpus; principal: TenantPrincipal; operation: 'update' | 'delete'; query: unknown; mutation?: unknown}
  | {op: 'update'; corpus: Corpus; principal: TenantPrincipal; id: string; update: {patch?: Record<string, unknown>; script?: unknown; upsert: SearchDocument}};
interface PackedError {message: string; status?: number; permanent?: boolean; writeOutcome?: string; code?: string}
interface WorkerMessage {id: number; ok: boolean; result?: unknown; error?: PackedError}
interface Pending {
  id: number; resolve: (value: unknown) => void; reject: (error: unknown) => void; gate: () => void;
  timer?: ReturnType<typeof setTimeout>; callerSettled: boolean; done: boolean;
}

const cancelBuffer = new SharedArrayBuffer(4);
const cancelFlag = new Int32Array(cancelBuffer);
const pending = new Map<number, Pending>();
let active: Worker | undefined;
let tail: Promise<void> = Promise.resolve();
let nextId = 0;

function restore(error: PackedError | undefined): Error {
  return Object.assign(new Error(error?.message || 'SQLite search failed'), {
    ...(typeof error?.status === 'number' ? {status: error.status} : {}),
    ...(error?.permanent ? {permanent: true} : {}),
    ...(error?.writeOutcome ? {writeOutcome: error.writeOutcome} : {}),
    ...(error?.code ? {code: error.code} : {}),
  });
}
function complete(job: Pending, deliver: () => void) {
  if (job.done) return;
  job.done = true;
  pending.delete(job.id);
  if (job.timer) clearTimeout(job.timer);
  if (!job.callerSettled) {job.callerSettled = true; deliver();}
  if (pending.size === 0) active?.unref();
  job.gate();
}
function loseWorker(error: Error) {
  active = undefined;
  for (const job of [...pending.values()]) complete(job, () => job.reject(error));
}
function onMessage(message: WorkerMessage) {
  if (!message || typeof message.id !== 'number') return;
  const job = pending.get(message.id);
  if (!job) return;
  complete(job, () => message.ok ? job.resolve(message.result) : job.reject(restore(message.error)));
}
function ensureWorker(): Worker {
  if (active) return active;
  // Do not inherit --eval/--input-type. Child processes in the SQLite tests start
  // that way, and a worker that inherits it exits before it can open the database.
  const worker = new Worker(new URL('./sqlite-worker.mjs', import.meta.url), {workerData: {cancel: cancelBuffer}, execArgv: []});
  worker.on('message', onMessage);
  worker.on('error', error => loseWorker(error instanceof Error ? error : new Error('SQLite thread failed')));
  worker.on('exit', code => {if (pending.size || code !== 0) loseWorker(new Error('SQLite thread exited')); else if (active === worker) active = undefined;});
  worker.unref();
  active = worker;
  return worker;
}

/** One SQLite thread per process. terminate() can leave SQLite's mutex held,
 * so a timeout only sets the shared cancel flag and waits for the statement to unwind. */
export function sqliteCall<T>(spec: SqliteSpec, call: SqliteCall, timeoutMs: number | null): Promise<T> {
  if (timeoutMs !== null && timeoutMs <= 0) return Promise.reject(fail('SQLite search exceeded timeout'));
  const id = ++nextId;
  return new Promise<T>((resolve, reject) => {
    tail = tail.catch(() => undefined).then(() => new Promise<void>(gate => {
      const job: Pending = {id, resolve: value => resolve(value as T), reject, gate, callerSettled: false, done: false};
      try {
        const worker = ensureWorker();
        worker.ref();
        Atomics.store(cancelFlag, 0, 0);
        pending.set(id, job);
        if (timeoutMs !== null) job.timer = setTimeout(() => {
          Atomics.store(cancelFlag, 0, 1);
          if (!job.callerSettled) {job.callerSettled = true; job.reject(fail('SQLite search exceeded timeout'));}
        }, timeoutMs);
        worker.postMessage({id, spec, call});
      } catch (error) {
        pending.delete(id);
        if (!job.callerSettled) {job.callerSettled = true; reject(error instanceof Error ? error : new Error('SQLite search failed'));}
        gate();
      }
    }));
  });
}
