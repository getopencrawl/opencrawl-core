import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {Worker, bundleWorkflowCode} from '@temporalio/worker';
import {connectorScheduleId, ensureConnectorSchedule} from '../dist/src/connectors/temporal/client.mjs';
import {setImmediate as tick, setTimeout as delay} from 'node:timers/promises';
import {MockActivityEnvironment, TestWorkflowEnvironment} from '@temporalio/testing';
import {gzipSync} from 'node:zlib';
import {createLinearAccess, LinearRateLimit} from '../dist/src/integrations/linear-access.mjs';
import {connectorActivities} from '../dist/src/connectors/temporal/worker.mjs';
import {createConnectorPipeline} from '../dist/src/connectors/pipeline.mjs';
import {indexingReceiptPrefix, pipelineVersion, receiptKey} from '../dist/src/connectors/scope.mjs';
import {runConnectorSegment} from '../dist/src/connectors/workflow.mjs';

function fixture(provider = 'github') {
  const binding = {tenantId:'team', connectionId:'connection', workspaceId:'workspace', provider,
    access:provider === 'slack' ? 'team-public' : 'workspace-global',
    rawPrefix:`raw/v1/source=${provider}/workspace=workspace/connection=connection/`};
  const stream = provider === 'slack' ? 'channel_messages' : 'issues';
  const keys = Array.from({length:100}, (_,i) => binding.rawPrefix + `stream=${stream}/date=2026-11-10/sync=one/${i}.jsonl.gz`);
  const saved = new Map(), search = {identity:'realm', ensureIndex:async () => {}};
  const store = {bucket:'bucket', get:async key => saved.get(key) ?? null, put:async (key,value) => saved.set(key, value),
    listPage:async () => ({keys, nextToken:null})};
  function record(key, identity = search.identity) {
    saved.set(receiptKey(binding,identity,key), Buffer.from(JSON.stringify({key, pipeline:pipelineVersion(binding),sha256:'a'.repeat(64),sourceRecords:2,records:2})));
  }
  return {binding, store, search, keys, record};
}

test('the native connector scan schedules only missing files and preserves standalone listing, order and read limits', async () => {
  const h=fixture(), {keys,store}=h;
  const missing=keys[42],unreadable=keys[80],receipt=key=>receiptKey(h.binding,h.search.identity,key);
  keys.filter(key=>key!==missing).forEach(key=>h.record(key));
  h.record(missing,'foreign-realm');
  const baseGet=store.get;
  let reads=0,active=0,peak=0;
  store.get=async (key,options)=>{
    assert.equal(options.maxBytes,8192);reads++;peak=Math.max(peak,++active);
    try{await tick();if(key===receipt(unreadable))throw Error('Temporary store failure');
      return await baseGet(key,options);
    }finally{active--;}
  };
  const env=new MockActivityEnvironment(),worker=connectorActivities({resolve:async()=>h}),scheduled=[];
  const result=await runConnectorSegment({},{
    listPage:input=>env.run(worker.listPage,input),processObject:async({key})=>{scheduled.push(key);return {records:0};},
  });
  assert.equal(result.failed,0);assert.deepEqual(scheduled,[missing,unreadable]);
  assert.equal(reads,100);assert(peak>=2&&peak<=8);assert.equal(active,0);
  assert.deepEqual((await createConnectorPipeline(h).listPage()).keys,keys);assert.equal(reads,100);
});

test('a page of successful writes keeps its continuation and checks revocation before returning work', async () => {
  const h=fixture('slack'),env=new MockActivityEnvironment();
  h.keys.forEach(key=>h.record(key));h.store.listPage=async()=>({keys:h.keys.slice(0,3),nextToken:'another-page'});
  let revoked=false;const worker=connectorActivities({resolve:async()=>revoked?{...h,search:{...h.search,identity:'revoked-realm'}}:h});
  assert.deepEqual(await env.run(worker.listPage,{}),{keys:[],cursor:'another-page',ignored:0});
  const get=h.store.get;h.store.get=async (...args)=>{revoked=true;return get(...args);};
  await assert.rejects(env.run(worker.listPage,{}),e=>e.type==='InvalidConnectorInput'&&e.nonRetryable);
  revoked=false;h.store.listPage=async()=>({keys:[h.keys[0].replace('connection=connection','connection=foreign')],nextToken:null});
  await assert.rejects(env.run(worker.listPage,{}),e=>e.type==='InvalidConnectorInput'&&e.nonRetryable);
});

test('completed Linear files still lead to the live visibility sweep',async()=>{
  const h=fixture('linear'),env=new MockActivityEnvironment();let sweeps=0;
  h.store.listPage=async()=>({keys:[h.keys[0]],nextToken:null});h.record(h.keys[0]);
  h.search.listLinearResources=async()=>{sweeps++;return {resources:[],after:null};};
  h.search.setLinearAvailability=async()=>assert.fail('no changes');
  const worker=connectorActivities({resolve:async()=>({...h,linear:{describeMany:async()=>assert.fail('no resources')}})});
  const page=await env.run(worker.listPage,{});
  assert.deepEqual(page,{keys:[],cursor:'linear-visibility:',ignored:0});
  assert.deepEqual(await env.run(worker.listPage,{cursor:page.cursor}),{keys:[],cursor:null,ignored:0});assert.equal(sweeps,1);
});

test('Linear object and visibility activities retain the provider retry delay without a successful receipt',async()=>{
  const h=fixture('linear'), env=new MockActivityEnvironment();
  const id='00000001-1111-4111-8111-111111111111', key=h.keys[0];
  const linear=createLinearAccess({tenantId:h.binding.tenantId,connectionId:h.binding.connectionId,workspaceId:id,
    request:async()=>({status:200,data:{data:null,errors:[{extensions:{code:'RATELIMITED'}}]},headers:{'Retry-After':'3600'}})});
  await h.store.put(key,gzipSync(JSON.stringify({_airbyte_extracted_at:1,_airbyte_data:{id}})));
  h.search.listLinearResources=async()=>({resources:[{sourceId:'issue:'+id,available:true,resourceVersion:'v'}],after:null});
  h.search.setLinearAvailability=async()=>assert.fail('a throttled page must not change availability');
  h.store.put=async()=>assert.fail('a throttled operation must not issue a receipt');
  const worker=connectorActivities({resolve:async()=>({...h,linear})});
  for(const [activity,input] of [[worker.processObject,{key}],[worker.listPage,{cursor:'linear-visibility:'}]]){
    await assert.rejects(env.run(activity,input),error=>
      error.type==='LinearRateLimited'&&error.nextRetryDelay===3600000&&!error.nonRetryable);
  }
  const at=Date.parse('2026-12-10T09:00:00Z');
  assert.equal(new LinearRateLimit({'Retry-After':'Thu, 10 Dec 2026 09:02:00 GMT'}).retryAfterMs(at),120000);
  for(const hint of ['0','-1','no date','Infinity','9999999999999999999999']){
    assert.equal(new LinearRateLimit({'retry-after':hint}).retryAfterMs(at),undefined);
  }
});

test('scheduled Linear visibility hands off only an active scope, with a retryable start and no early receipt', async () => {
  const h = fixture('linear');
  const reference = {tenantId:h.binding.tenantId, connectionId:h.binding.connectionId, userId:'owner', generation:'v6'};
  const schedule = connectorScheduleId(reference, reference.generation);
  const cursor = 'linear-visibility:older-generation/existing-page';
  const calls = [];
  let rejectStart = true, revoked = false;
  const client = {withAbortSignal:(_signal, run) => run(), workflow:{start:async (type, options) => {
    calls.push({type, options});
    if (rejectStart) throw Error('Temporal unavailable');
  }}};
  const scheduled = new MockActivityEnvironment({workflowType:'indexConnectorV1', taskQueue:'indexing',
    workflowExecution:{workflowId:schedule + '-2026-12-10T12:00:00Z', runId:'test'}}, {client});
  const prefix = indexingReceiptPrefix(h.binding, h.search.identity);
  const linear = {describeMany:async () => assert.fail('no provider reads on dispatch')};
  let scans = 0;
  h.search.listLinearResources = async () => { scans++; return {resources:[], after:null}; };
  h.search.setLinearAvailability = async () => assert.fail('no changed resources');
  const worker = connectorActivities({resolve:async input => ({...h, binding:{...h.binding, tenantId:input.tenantId}, linear, search:revoked ? {...h.search, identity:'revoked'} : h.search})});
  const input = {...reference, cursor, failed:2};
  await assert.rejects(scheduled.run(worker.listPage, input), /Temporal unavailable/);
  rejectStart = false;
  assert.equal((await scheduled.run(worker.listPage, input)).cursor, null);
  assert.deepEqual(calls, Array(2).fill({type:'indexConnectorV1', options:{
    taskQueue:'indexing', workflowId:'linear-visibility-' + schedule, workflowIdConflictPolicy:'USE_EXISTING',
    workflowIdReusePolicy:'ALLOW_DUPLICATE', args:[{...reference, cursor}],
  }}));
  assert.equal(await h.store.get(prefix + 'linear-visibility.json'), null);
  assert.equal(scans, 0);

  // The same connection ID in another tenant must never dispatch this schedule's sweep.
  await scheduled.run(worker.listPage, {...input, tenantId:'another-tenant'});
  assert.equal(scans, 1);
  assert.equal(calls.length, 2);

  const read = h.store.get;
  h.store.get = async (...args) => { revoked = true; return read(...args); };
  await assert.rejects(scheduled.run(worker.listPage, {...reference, cursor:'linear-visibility:'}),
    error => error.type === 'InvalidConnectorInput' && error.nonRetryable);
  assert.equal(calls.length, 2);
});

test('real Temporal: the next scheduled Linear poll indexes new files during an active permission scan', {
  skip: process.env.OPENCRAWL_TEST_TEMPORAL !== '1', timeout: 100000,
}, async t => {
  const executable = process.env.OPENCRAWL_TEST_TEMPORAL_BIN;
  const env = await TestWorkflowEnvironment.createLocal(executable ? {server:{executable:{type:'existing-path', path:executable}}} : {});
  t.after(() => env.teardown());
  const h = fixture('linear'), objects = [], writes = [];
  const key = h.keys[0], id = '00000001-1111-4111-8111-111111111111';
  const reference = {tenantId:h.binding.tenantId, connectionId:h.binding.connectionId, userId:'owner'};
  const scoped = {...h, linear:{describeMany:async ids => new Map(ids.map(sourceId => [sourceId, {lines:['visible']}]))}};
  h.store.listPage = async () => ({keys:[...objects], nextToken:null});
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let scans = 0;
  h.search.listLinearResources = async () => {
    if (++scans === 1) { entered.resolve(); await release.promise; }
    return {resources:[], after:null};
  };
  h.search.setLinearAvailability = async () => assert.fail('no changed resources');
  h.search.putDocuments = async (principal, binding, documents) => {
    assert.equal(principal.tenantId, reference.tenantId); assert.deepEqual(binding, h.binding);
    writes.push(...documents);
  };
  const activities = connectorActivities({resolve:async input => {
    assert.equal(input.tenantId, reference.tenantId); assert.equal(input.connectionId, reference.connectionId);
    assert.equal(input.userId, reference.userId); return scoped;
  }});
  const taskQueue = 'linear-visibility-test';
  const workflowBundle = await bundleWorkflowCode({workflowsPath:fileURLToPath(new URL('./fixtures/indexing-workflows.cjs',import.meta.url))});
  const worker = await Worker.create({connection:env.nativeConnection, taskQueue, activities, workflowBundle});
  await worker.runUntil(async () => {
    const scheduleId = await ensureConnectorSchedule(env.client, {reference, taskQueue, generation:'v6'});
    const schedule = env.client.schedule.getHandle(scheduleId);
    const prefix = indexingReceiptPrefix(h.binding, h.search.identity);
    const sweep = env.client.workflow.getHandle('linear-visibility-' + scheduleId);
    async function recentRun(previous) {
      for (let i = 0; i < 150; i++) {
        const action = (await schedule.describe()).info.recentActions.at(-1)?.action.workflow;
        if (action && action.workflowId !== previous) return env.client.workflow.getHandle(action.workflowId, action.firstExecutionRunId);
        await delay(100);
      }
      assert.fail('native schedule did not start the next poll');
    }
    async function nextPoll(previous) {
      // Schedule action IDs include the scheduled second. Wait for the scheduler
      // to observe completion before triggering the next distinct instant.
      for (let i = 0; i < 150; i++) {
        const {info} = await schedule.describe();
        if (!info.runningActions.length && Date.now() - info.recentActions.at(-1).takenAt.getTime() > 1200) {
          await schedule.trigger();
          return recentRun(previous.workflowId);
        }
        await delay(100);
      }
      assert.fail('previous schedule action did not close');
    }
    try {
      const first = await recentRun();
      await entered.promise;
      await first.result();
      const firstSweep = await sweep.describe();
      assert.equal(firstSweep.status.name, 'RUNNING');
      await h.store.put(key, gzipSync(JSON.stringify({_airbyte_extracted_at:1,_airbyte_data:{id,title:'new issue'}})));
      objects.push(key);
      const second = await nextPoll(first);
      await second.result();
      const receipt = JSON.parse(await h.store.get(receiptKey(h.binding, h.search.identity, key)));
      assert.equal(receipt.sourceRecords, 1); assert.equal(receipt.records, writes.length); assert.ok(writes.length);
      assert.equal((await sweep.describe()).runId, firstSweep.runId);
      assert.equal(scans, 1);
      assert.equal(await h.store.get(prefix + 'linear-visibility.json'), null);
      release.resolve();
      await sweep.result();
      assert.equal(JSON.parse(await h.store.get(prefix + 'linear-visibility.json')).generation, 'initial');
      const nextGeneration = (await h.store.get(prefix + 'linear-visibility-input')).toString();
      await (await nextPoll(second)).result();
      await sweep.result();
      assert.equal(JSON.parse(await h.store.get(prefix + 'linear-visibility.json')).generation, nextGeneration);
      assert.equal(scans, 2); assert.equal(writes.length, receipt.records);
    } finally { release.resolve(); await schedule.delete(); }
  });
});
