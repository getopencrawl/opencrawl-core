import test from 'node:test';
import assert from 'node:assert/strict';
import {createSessionIngest} from '../dist/src/sessions/ingest.mjs';
import {createSessionPipeline} from '../dist/src/sessions/indexer.mjs';
import {createControls} from '../dist/src/sessions/controls.mjs';
import {createPrivacyPreferences,redactPrivacyText,reviewSessionPrompts} from '../dist/src/sessions/privacy.mjs';
import {memorySessionStore} from './session-store-fixture.mjs';

test('personal privacy rules, full message bodies, retry, and manual sharing',async()=>{
  const store=memorySessionStore(),prefix='capture',owner={tenantId:'org_dog',userId:'user_one'};
  const other={...owner,userId:'user_two'}, outside={...owner,tenantId:'org_else'};
  const preferences=createPrivacyPreferences(store,prefix,p=>p.tenantId===owner.tenantId&&!p.owner);
  assert.equal((await preferences.read(owner)).enabled,true);
  await preferences.change(owner,{...await preferences.read(owner),rules:'Keep my mobile private'});
  assert.equal((await preferences.read(other)).rules,'');
  await assert.rejects(preferences.read(outside),{status:404});
  const seen=[],documents=new Map(),controls=createControls({store,prefix});
  let retry=false;
  const pipeline=createSessionPipeline({store,prefix,principal:owner,privacy:{preferences,version:'test',score:async(body,rules)=>{
    assert.equal(rules,'Keep my mobile private');seen.push(body);
    if(retry)throw Error('Temporary provider outage');
    return Array.isArray(body)?0.8:0.1;
  }},search:{identity:'test',ensureIndex:async()=>{},putDocuments:async docs=>docs.forEach(d=>documents.set(d.id,d.document)),applySessionControl:async(_owner,key,c)=>{for(const doc of documents.values())if(doc.sessionId===key.sessionId)doc.private=c.visibility==='private';}}});
  let key;
  const ingest=createSessionIngest({store,prefix,privacy:preferences,scheduleIndexing:async value=>{key=value;}});
  const session={harness:'codex',sessionId:'test-session',installationId:'test-installation'};
  async function capture(id,body,overrides={}){
    const result=await ingest.putBatch(owner,{schemaVersion:1,owner,...session,origin:'cli',captureMode:'live',attachments:[],events:[{id,kind:'message',data:{role:'user',content:body}}],...overrides});
    return {...session,batchId:result.batchId,userId:owner.userId};
  }
  const safe=await capture('first','  fix the bug  ');
  assert.equal(await ingest.getBatch(other,safe),null);
  await pipeline.processObject({key});
  assert.ok(await ingest.getBatch(other,safe));
  const full=[{type:'input_text',text:'<send_user_message_question_reply>private phone</send_user_message_question_reply>'}];
  const sensitive=await capture('second',full);
  retry=true;await assert.rejects(pipeline.processObject({key}),/outage/);
  assert.equal(await ingest.getBatch(other,sensitive),null);
  retry=false;await pipeline.processObject({key});
  assert.deepEqual(seen,['  fix the bug  ',full,full]);
  assert.equal(await ingest.getBatch(other,safe),null);
  assert.ok([...documents.values()].every(d=>d.private));
  await controls.update(owner,'sessions',session.harness,session.sessionId,()=>({visibility:'team',visibilitySource:'manual',deletedAt:null}));
  const shared=await capture('third',full);
  await pipeline.processObject({key});
  assert.equal(seen.length,3);
  assert.ok(await ingest.getBatch(other,shared));
});
test('deterministic masking preserves escaped prose and masks escaped credentials',()=>{
  assert.equal(redactPrivacyText('a\\_b ctxt\\_secret\\_Synthetic0123'),'a\\_b [REDACTED]');
  assert.equal(redactPrivacyText('short-literal','password'),'[REDACTED]');
});

test('partial privacy scores resume only within the same source, event, policy and rule revision',async()=>{
  const store=memorySessionStore(),preferences=createPrivacyPreferences(store,'capture',()=>true);
  const owner={tenantId:'org_one',userId:'user_one'};
  let unavailable=true,firstCalls=0;
  const reviewer={preferences,version:'policy-1',async score(body,rules,checkpoint){
    const first=await checkpoint(body.first,async()=>{firstCalls++;return [0.1];});
    const last=await checkpoint(body.last,async()=>{
      if(unavailable)throw Error('Temporarily unavailable');
      return [0.9];
    });
    return Math.max(...first,...last);
  }};
  const run=(principal=owner,id='same')=>reviewSessionPrompts(reviewer,principal,{events:[
    {kind:'message',id,data:{role:'user',content:{first:'part one',last:'part two'}}},
  ]},'capture/'+principal.tenantId+'/'+principal.userId+'/session/batch.json',store);
  await assert.rejects(run(),/Temporarily unavailable/);
  assert.equal(store.data.size,1);
  const [[key,value]]=store.data;
  assert.match(key,/\/privacy\/[a-f0-9]{64}\/chunks\/[a-f0-9]{64}\.json$/);
  assert.deepEqual(JSON.parse(value),{signals:[0.1]});
  unavailable=false;
  assert.equal(await run(),true);
  assert.equal(firstCalls,1);
  for(const principal of [{...owner,tenantId:'org_two'},{...owner,userId:'user_two'}])assert.equal(await run(principal),true);
  assert.equal(await run(owner,'different'),true);
  await preferences.change(owner,{...await preferences.read(owner),rules:'New rules'});
  assert.equal(await run(),true);
  reviewer.version='policy-2';
  assert.equal(await run(),true);
  assert.equal(firstCalls,6);
});

test('a malformed checkpoint from a concurrent writer cannot clear privacy review',async()=>{
  const store=memorySessionStore(),owner={tenantId:'org_one',userId:'user_one'};
  const reviewer={preferences:createPrivacyPreferences(store,'capture',()=>true),version:'v',score:async(_body,_rules,checkpoint)=>Math.max(...await checkpoint('piece',async()=>[0]))};
  store.compareAndSet=async key=>{assert.match(key,/\/chunks\//);await store.put(key,Buffer.from('{"signals":[null]}'));return false;};
  const run=()=>reviewSessionPrompts(reviewer,owner,{events:[{id:'a',kind:'message',data:{role:'user',content:'message'}}]},'capture/session/batch',store);
  await assert.rejects(run(),/Invalid session privacy score/);
  await assert.rejects(run(),/Invalid session privacy score/);
  assert.equal(store.data.size,1);
});

test('a withdrawal or cancellation between portions stops new provider calls',async()=>{
  for(const withdrawal of [true,false]){
    const store=memorySessionStore(),owner={tenantId:'org_one',userId:'user_one'};
    const preferences=createPrivacyPreferences(store,'capture',()=>true);
    let calls=0,cancelled=false;
    const reviewer={preferences,version:'v',async score(_body,_rules,checkpoint){
      await checkpoint('first',async()=>{calls++;return [0];});
      if(withdrawal)await preferences.change(owner,{...await preferences.read(owner),enabled:false});
      else cancelled=true;
      return Math.max(...await checkpoint('second',async()=>{calls++;return [0];}));
    }};
    const batch={events:[{id:'one',kind:'message',data:{role:'user',content:'long content'}}]};
    await assert.rejects(reviewSessionPrompts(reviewer,owner,batch,'capture/session/batch',store,async()=>{
      if(cancelled)throw Error('Activity cancelled');
    }),withdrawal?/preference changed/:/cancelled/);
    assert.equal(calls,1);
    assert.equal([...store.data.keys()].filter(key=>key.includes('/privacy/')&&!key.includes('/chunks/')).length,0);
  }
});
