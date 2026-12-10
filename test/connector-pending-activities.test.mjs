import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {MockActivityEnvironment} from '@temporalio/testing';
import {gzipSync} from 'node:zlib';
import {createLinearAccess, LinearRateLimit} from '../dist/src/integrations/linear-access.mjs';
import {connectorActivities} from '../dist/src/connectors/temporal/worker.mjs';
import {createConnectorPipeline} from '../dist/src/connectors/pipeline.mjs';
import {pipelineVersion, receiptKey} from '../dist/src/connectors/scope.mjs';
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
