import {realmResponse} from './realm-fixture.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';
import {MockActivityEnvironment} from '@temporalio/testing';
import {connectorActivities} from '../dist/src/connectors/temporal/worker.mjs';
import {normalizeSlackFile,textChunks} from '../dist/src/connectors/slack-files.mjs';
import {createConnectorPipeline} from '../dist/src/connectors/pipeline.mjs';
import {createConnectorSearch} from '../dist/src/connectors/search.mjs';
import {normalizeSlack} from '../dist/src/connectors/slack.mjs';
import {receiptKey} from '../dist/src/connectors/scope.mjs';
const binding={tenantId:'tenant-a',connectionId:'conn',workspaceId:'T123',provider:'slack',access:'team-public',rawPrefix:'raw/v1/source=slack/workspace=T123/connection=conn/'};
const key=binding.rawPrefix+'stream=file_documents/date=2026-11-05/sync=1/files.jsonl.gz';
function fixture(text='full body '.repeat(20000)+'FINAL DOCUMENT TEXT') {
 const bytes=Buffer.from(text),sha=createHash('sha256').update(bytes).digest('hex');
 const envelope={_airbyte_extracted_at:1000,_airbyte_data:{format_version:1,id:'F123',channel_id:'C123',available:true,media_type:'text/markdown',title:'Document',content_sha256:sha,content_bytes:bytes.length,content_key:binding.rawPrefix+'files/sha256/'+sha+'.bin'}};
 const objects=new Map([[envelope._airbyte_data.content_key,bytes],[key,gzipSync(JSON.stringify(envelope)+'\n')]]);
 const store={get:async k=>objects.get(k),put:async(k,v)=>objects.set(k,v)};
 return {envelope,objects,store};
}
test('full Unicode file coverage reconstructs exactly across bounded, overlapping chunks',async()=>{
 const text='🦉é全 '.repeat(80000)+'END';const parts=textChunks(text);
 assert.equal(parts.map(p=>p.text.slice(p.overlap)).join(''),text);
 for(const p of parts){assert.equal(p.text.slice(p.overlap),text.slice(p.start,p.end));assert.ok(p.text.isWellFormed());assert.ok(Buffer.byteLength(p.text)<132*1024);}
 const f=fixture(text),n=await normalizeSlackFile(binding,f.envelope,key,{store:f.store});
 assert.equal(n.chunks.map(c=>c.document.text.slice(c.document.partOverlap)).join(''),text);
 assert.equal(n.manifest.document.chunkCount,n.chunks.length);
 assert.ok(n.chunks.every(c=>c.document.parentId==='C123:F123'&&c.document.resourceVersion===n.manifest.document.resourceVersion));
});
test('file content references reject foreign scope, corruption, lossy records, and unsupported bytes',async()=>{
 const f=fixture();for(const changes of [{content_key:'other/secret'},{content_sha256:'0'.repeat(64)},{content_bytes:1}]){
  await assert.rejects(normalizeSlackFile(binding,{...f.envelope,_airbyte_data:{...f.envelope._airbyte_data,...changes}},key,{store:f.store}));
 }
 await assert.rejects(normalizeSlackFile(binding,{...f.envelope,_airbyte_meta:{changes:[{}]}},key,{store:f.store}));
 await assert.rejects(normalizeSlackFile(binding,f.envelope,key,{store:{get:async()=>Buffer.alloc(f.envelope._airbyte_data.content_bytes)}}),/checksum/);
 const unsupported=fixture('binary\x00control');unsupported.envelope._airbyte_data.media_type='application/octet-stream';
 await assert.rejects(normalizeSlackFile(binding,unsupported.envelope,key,{store:unsupported.store}),/extraction failed/);
});
test('durable Slack indexing retains unsupported originals and keeps storage failures retryable',async()=>{
 const f=fixture(Buffer.from([0x50,0x4b,0x03,0x04,0xff])), original=f.objects.get(f.envelope._airbyte_data.content_key);
 const env=new MockActivityEnvironment(), writes=[];
 const search={identity:'slack-format-test',ensureIndex:async()=>{},putDocuments:async(_principal,_binding,batch)=>writes.push(...batch)};
 const activity=connectorActivities({resolve:async()=>({binding,search,store:f.store})}).processObject;
 for(const mediaType of ['application/zip','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/octet-stream']){
   f.envelope._airbyte_data.media_type=mediaType;
   f.objects.set(key,gzipSync(JSON.stringify(f.envelope)+'\n'));
   await assert.rejects(env.run(activity,{key}),error=>error.type==='InvalidConnectorInput'&&error.nonRetryable===true&&error.message.includes('unsupported format'));
   assert.equal(f.objects.has(receiptKey(binding,search.identity,key)),false);
   assert.deepEqual(f.objects.get(f.envelope._airbyte_data.content_key),original);
 }
 assert.deepEqual(writes,[]);
 const get=f.store.get;
 f.store.get=async k=>{if(k===f.envelope._airbyte_data.content_key)throw new Error('temporary object store failure');return get(k);};
 await assert.rejects(env.run(activity,{key}),error=>error.message==='temporary object store failure'&&!error.nonRetryable);
});
test('failed chunk writes never publish a manifest or receipt; retry publishes all chunks first',async()=>{
 const f=fixture();let fail=true;const writes=[];
 const search={identity:'test',putDocuments:async(_,__,docs)=>{writes.push(...docs);if(fail)throw Error('bulk failure');}};
 const pipeline=createConnectorPipeline({binding,store:f.store,search});
 await assert.rejects(pipeline.processObject({key}),/bulk failure/);
 assert.ok(writes.every(d=>d.document.kind==='file_chunk'));assert.equal(f.objects.has(receiptKey(binding,'test',key)),false);
 fail=false;writes.length=0;assert.equal((await pipeline.processObject({key})).records,1);
 assert.equal(writes.at(-1).document.kind,'file');assert.ok(writes.slice(0,-1).every(d=>d.document.kind==='file_chunk'));
 const receipt=JSON.parse(f.objects.get(receiptKey(binding,'test',key)));assert.equal(receipt.sourceRecords,1);assert.equal(receipt.records,1);
 const n=await normalizeSlackFile(binding,{...f.envelope,_airbyte_data:{...f.envelope._airbyte_data,available:false}},key,{store:f.store});
 assert.equal(n.manifest.document.available,false);assert.equal(n.chunks.length,0);
});
test('file chunks require a current available unsuppressed manifest AND a public channel',async()=>{
 const f=fixture(),n=await normalizeSlackFile(binding,f.envelope,key,{store:f.store});
 const channel=normalizeSlack(binding,'channels',{_airbyte_extracted_at:1000,_airbyte_data:{id:'C123',is_private:false}},key);
 let manifest={...n.manifest.document},publicChannel=true,found=true;
 const hit=n.chunks[0];
 const search=createConnectorSearch({endpoint:'http://localhost:9200',index:'test',tenantId:binding.tenantId,fetch:async(url,options)=>{
  if(url.pathname.endsWith('/_search'))return realmResponse('connector',{hits:{hits:[{_id:hit.id,_source:hit.document,_score:1}]}});
  const ids=JSON.parse(options.body).ids;
  const documents=new Map([
   ['connector:'+channel.id,{_id:channel.id,found:true,_source:{...channel.document,publicChannel}}],
   ['connector:'+n.manifest.id,{_id:n.manifest.id,found,_source:manifest}],
  ]);
  return realmResponse('connector',{docs:ids.map(id=>{assert.ok(documents.has(id),'unexpected metadata ID');return documents.get(id);})});
 }});
 const run=()=>search.search({tenantId:binding.tenantId},[binding],{query:'full body'});
 assert.equal((await run()).hits.length,1);
 for(const changes of [{available:false},{deleted:true},{resourceVersion:'new'},{resourceVersion:undefined}]){
  manifest={...n.manifest.document,...changes};assert.equal((await run()).hits.length,0);
 }
 manifest={...n.manifest.document};publicChannel=false;assert.equal((await run()).hits.length,0);
 publicChannel=true;found=false;assert.equal((await run()).hits.length,0);
 found=true;manifest.tenantId='other';await assert.rejects(run(),/scope/);
});
test('new file revisions have different immutable chunk IDs, so late old writes cannot replace current text',async()=>{
 const a=fixture('old'),b=fixture('new');const old=await normalizeSlackFile(binding,a.envelope,key,{store:a.store}),fresh=await normalizeSlackFile(binding,b.envelope,key,{store:b.store});
 assert.equal(old.manifest.id,fresh.manifest.id);assert.notEqual(old.chunks[0].id,fresh.chunks[0].id);
});

test('scheduled scans skip only the same previously rejected Slack file bytes in the same source and realm', async () => {
 const f=fixture(Buffer.from([0x50,0x4b,3,4,0xff])), env=new MockActivityEnvironment();
 f.envelope._airbyte_data.media_type='application/zip';
 const raw=gzipSync(JSON.stringify(f.envelope)+'\n'), blob=f.envelope._airbyte_data.content_key;
 f.objects.set(key,raw);f.store.listPage=async()=>({keys:[key],nextToken:null});
 let realm='first', blobReads=0, failRead=false, revoked=false;
 const get=f.store.get;
 f.store.get=async (k,options)=>{
   if(k===blob)blobReads++;
   if(k===key && options?.maxBytes===128*1024 && failRead)throw Error('temporary source read failure');
   return get(k);
 };
 const worker=connectorActivities({resolve:async()=>({binding,store:f.store,search:{identity:realm,ensureIndex:async()=>{}}})});
 const list=async()=> (await env.run(worker.listPage,{})).keys;
 const reject=()=>assert.rejects(env.run(worker.processObject,{key}),e=>e.type==='InvalidConnectorInput'&&e.nonRetryable);
 assert.deepEqual(await list(),[key]);await reject();
 assert.equal(blobReads,1);assert.deepEqual(await list(),[]);assert.deepEqual(await list(),[]);assert.equal(blobReads,1);
 assert.equal(f.objects.has(receiptKey(binding,realm,key)),false);
 assert.equal([...f.objects.keys()].filter(k=>k.includes('/unsupported/')).length,1);
 failRead=true;assert.deepEqual(await list(),[key]);failRead=false;
 realm='second';assert.deepEqual(await list(),[key]);realm='first';
 f.objects.set(key,gzipSync(JSON.stringify({...f.envelope,_airbyte_data:{...f.envelope._airbyte_data,available:false}})+'\n'));
 assert.deepEqual(await list(),[key]);
 f.objects.set(key,raw);
 const rawGet=f.store.get;
 f.store.get=async (...args)=>{const result=await rawGet(...args);if(args[0]===key)revoked=true;return result;};
 const changing=connectorActivities({resolve:async()=>({binding,store:f.store,search:{identity:revoked?'revoked':'first',ensureIndex:async()=>{}}})});
 await assert.rejects(env.run(changing.listPage,{}),e=>e.type==='InvalidConnectorInput'&&e.nonRetryable);
});

test('mixed archives, parser errors, damaged gzip and failed disposition writes remain pending', async () => {
 const f=fixture(Buffer.from([0x50,0x4b,3,4,0xff])), env=new MockActivityEnvironment();
 f.envelope._airbyte_data.media_type='application/zip';
 const row=JSON.stringify(f.envelope),supported=JSON.stringify({...f.envelope,_airbyte_data:{...f.envelope._airbyte_data,available:false}});
 f.store.listPage=async()=>({keys:[key],nextToken:null});
 const search={identity:'mixed',ensureIndex:async()=>{},putDocuments:async()=>{}};
 const worker=connectorActivities({resolve:async()=>({binding,store:f.store,search})});
 const sources=[gzipSync(row+'\n'+supported),gzipSync(supported+'\n'+row),gzipSync(row).subarray(0,-3),
   gzipSync(JSON.stringify({...f.envelope,_airbyte_data:{...f.envelope._airbyte_data,media_type:'application/pdf'}}))];
 for(const raw of sources){
   f.objects.set(key,raw);await assert.rejects(env.run(worker.processObject,{key}));
   assert.deepEqual((await env.run(worker.listPage,{})).keys,[key]);
   assert.equal([...f.objects.keys()].some(k=>k.includes('/unsupported/')),false);
   assert.equal(f.objects.has(receiptKey(binding,search.identity,key)),false);
 }
 f.objects.set(key,gzipSync(row));
 f.store.put=async()=>{throw Error('temporary outcome write failure');};
 await assert.rejects(env.run(worker.processObject,{key}),e=>e.message==='temporary outcome write failure'&&!e.nonRetryable);
 assert.deepEqual((await env.run(worker.listPage,{})).keys,[key]);
});
