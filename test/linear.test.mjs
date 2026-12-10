import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gzipSync} from 'node:zlib';
import {randomUUID} from 'node:crypto';
import {createLinearAccess, LINEAR_API} from '../dist/src/integrations/linear-access.mjs';
import {LINEAR_STREAMS, LINEAR_KINDS, LINEAR_QUERIES, linearRecordPath, linearQueryStream} from '../dist/src/integrations/linear-upstream.mjs';
import {createProviderCatalog} from '../dist/src/integrations/providers.mjs';
import {connectorManifest} from '../dist/src/integrations/manifests.mjs';
import {createComposioOAuth} from '../dist/src/integrations/composio.mjs';
import {normalizeLinear, linearResourceId} from '../dist/src/connectors/linear.mjs';
import {runConnectorSegment} from '../dist/src/connectors/workflow.mjs';
import {createConnectorPipeline} from '../dist/src/connectors/pipeline.mjs';
import {createConnectorSearch} from '../dist/src/connectors/search.mjs';
import {createConnectorResolver} from '../dist/src/integrations/resolver.mjs';
import {createWorkspaceSearch} from '../dist/src/search/workspace.mjs';
import {realmIndex} from '../dist/src/search/realm.mjs';

const uuid=n=>String(n).padStart(8,'0')+'-1111-4111-8111-111111111111';
const tenantId='org_linear', connectionId='int_'+'a'.repeat(26),workspaceId=uuid(100),teamId=uuid(101),issueId=uuid(1),at=Date.parse('2026-11-17T00:00:00Z');
const binding={tenantId,connectionId,workspaceId,provider:'linear',access:'workspace-global',rawPrefix:`raw/v1/source=linear/workspace=${workspaceId}/connection=${connectionId}/`};
const record={tenantId,userId:'user_admin',integrationId:connectionId,provider:'linear',environment:'selfhost',scope:'team',status:'active',workspace:workspaceId,connectedAccountId:'ca_linear',s3Prefix:binding.rawPrefix.slice(0,-1),s3Bucket:'test'};
const queryFor=stream=>[...LINEAR_QUERIES].find(([,name])=>name===stream)[0];
function fixture(){
  const team={id:teamId,name:'Engineering',visibility:'public',organization:{id:workspaceId}};
  const issue={id:issueId,identifier:'ENG-42',title:'Shared issue',description:'Complete issue description',url:'https://linear.app/example/issue/ENG-42',updatedAt:new Date(at).toISOString(),trashed:null,team,state:{name:'In Progress',type:'started'},assignee:{name:'Avery'},priorityLabel:'High'};
  const project={id:uuid(7),name:'Launch project',content:'Project rationale and plans',url:'https://linear.app/example/project/launch',updatedAt:issue.updatedAt,trashed:null,teams:{nodes:[team],pageInfo:{hasNextPage:false}},status:{name:'Started'},lead:{name:'Morgan'}};
  const initiative={id:uuid(17),name:'Company initiative',visibility:'public',trashed:null,organization:{id:workspaceId},url:'https://linear.app/example/initiative/growth'};
  const rows=Object.fromEntries(LINEAR_STREAMS.map((stream,i)=>[stream,{id:uuid(i+1),name:stream+' record',updatedAt:issue.updatedAt}]));
  rows.issues=issue;rows.projects=project;rows.initiatives=initiative;
  Object.assign(rows.comments,{body:'Complete comment body',issue,user:{name:'Taylor'},url:issue.url+'#comment'});
  rows.teams=team;Object.assign(rows.cycles,{team});Object.assign(rows.issue_labels,{team});Object.assign(rows.workflow_states,{team});
  for(const stream of ['project_updates','project_milestones'])Object.assign(rows[stream],{project,user:{name:'Alex'},body:'Project status narrative'});
  Object.assign(rows.attachments,{issue,title:'Design attachment',url:'https://example.com/design'});
  Object.assign(rows.issue_relations,{issue,relatedIssue:{...issue,id:uuid(200),identifier:'ENG-43',title:'Release'},type:'blocks'});
  Object.assign(rows.customer_needs,{issue,project:null,customer:{name:'Acme'}});
  Object.assign(rows.initiative_to_projects,{initiative,project});
  Object.assign(rows.issue_history,{issueId,fromTitle:'Old title',toTitle:'Shared issue'});
  const state={rows,organization:workspaceId,errors:false,hasNextPage:false},calls=[];
  async function request(input){
    calls.push(input);assert.equal(input.endpoint,LINEAR_API);assert.equal(input.method,'POST');
    const {query,variables={}}=input.body;
    if(state.errors)return {status:200,data:{data:{partial:true},errors:[{extensions:{code:'INTERNAL_SERVER_ERROR'}}]}};
    if(query.includes('OpenCrawlOrganization')||query.includes('OpenCrawlAccount'))return {status:200,data:{data:{organization:{id:state.organization,name:'Example'}}}};
    if(query.includes('OpenCrawlAccess')){
      const data={organization:{id:state.organization}},errors=[];
      for(const match of query.matchAll(/r(\d+): (\w+)\(id: \$id(\d+)\)/g)){
        const value=Object.values(rows).find(r=>r?.id===variables['id'+match[3]]);
        if(value)data['r'+match[1]]=value;else errors.push({path:['r'+match[1]],extensions:{code:'ENTITY_NOT_FOUND'}});
      }
      return {status:200,data:errors.length?{data:null,errors}:{data}};
    }
    if(query.includes('OpenCrawlHistoryAccess'))return {status:200,data:{data:{organization:{id:state.organization},r0:{...issue,history:{nodes:[{id:rows.issue_history.id}],pageInfo:{hasNextPage:false}}}}}};
    if(query.includes('ocScopeId:'))return {status:200,data:{data:{organization:{id:state.organization},issue:{
      ocScopeId:issue.id,ocScopeTrashed:issue.trashed,ocScopeTeam:issue.team,
      history:{nodes:[rows.issue_history],pageInfo:{hasNextPage:state.hasNextPage,endCursor:'next'}},
    }}}};
    const stream=linearQueryStream(query);assert.ok(stream,'unexpected query '+query);
    const data={},path=linearRecordPath(stream);let current=data;
    for(const part of path.slice(0,-1))current=current[part]??={};
    current.nodes=rows[stream]?[rows[stream]]:[];current.pageInfo={hasNextPage:state.hasNextPage,endCursor:'next'};
    return {status:200,data};
  }
  return {state,calls,request,access:createLinearAccess({tenantId,connectionId,workspaceId,request})};
}

test('all upstream streams and operations survive the OAuth transport adapter',async()=>{
  const upstream=JSON.parse(await readFile(new URL('../src/integrations/upstream/linear/manifest.json',import.meta.url),'utf8'));
  const manifest=connectorManifest('linear');assert.equal(LINEAR_STREAMS.length,20);
  assert.deepEqual(manifest.streams,upstream.streams);assert.deepEqual(manifest.schemas,upstream.schemas);
  assert.deepEqual(manifest.definitions.incremental_sync_updated_at,upstream.definitions.incremental_sync_updated_at);
  for(const name of LINEAR_STREAMS){
    const a=structuredClone(manifest.definitions.streams[name]),b=structuredClone(upstream.definitions.streams[name]);
    if(a.retriever?.requester){a.retriever.requester.path=b.retriever.requester.path;a.retriever.requester.request_headers=b.retriever.requester.request_headers;}
    assert.deepEqual(a,b,name+' changed beyond transport');
  }
  const provider=createProviderCatalog({linear:{name:'Linear',manifest}},{linearPublicAccess:true}).linear;
  assert.equal(provider.streams.filter(s=>s.syncMode==='incremental_append').length,14);
  assert.deepEqual(provider.streams.map(s=>s.name),LINEAR_STREAMS);
  assert.equal(provider.authConfig.credentials.scopes,'read');assert.equal(provider.authConfig.name,'OpenCrawl Linear full user read');
  for(const enabled of [true,false]){
    const account=await provider.account(async()=>({status:200,data:{data:{organization:{id:workspaceId,name:'Test',customersEnabled:enabled}}}}));
    const selected=provider.streamsFor({settings:account.settings});assert.equal(selected.length,enabled?20:18);
    assert.equal(selected.some(s=>s.name==='customers'),enabled);assert.equal(selected.some(s=>s.name==='customer_needs'),enabled);
    assert.ok(selected.some(s=>s.name==='customer_statuses'));
  }
  await assert.rejects(provider.account(async()=>({status:200,data:{data:{organization:{id:workspaceId,name:'Test'}}}})),/feature availability/);
});

test('all twenty record types have real access policies and retain their content',async()=>{
  const f=fixture();
  for(const stream of LINEAR_STREAMS){
    const data=f.state.rows[stream],id=linearResourceId(stream,data),context=(await f.access.describeMany([id])).get(id);
    assert.ok(context,stream+' is not supported by access checks');
    const docs=normalizeLinear(binding,stream,{_airbyte_data:data,_airbyte_extracted_at:at},'test',context);
    assert.equal(docs.at(-1).document.kind,LINEAR_KINDS[stream]);assert.equal(docs.at(-1).document.sourceId,id);
    assert.ok(docs.some(d=>[d.document.title,d.document.text].join('\n').includes(data.description||data.content||data.body||data.title||data.name||data.fromTitle)),stream);
  }
  const context=(await f.access.describeMany(['issue:'+issueId])).get('issue:'+issueId);
  assert.ok(context.lines.includes('Status: In Progress'));assert.ok(context.lines.includes('Assignee: Avery'));
});

test('private, restricted, foreign, deleted and ambiguous resources fail closed without hiding valid peers',async()=>{
  for(const visibility of ['private','restricted',undefined]){
    const f=fixture();f.state.rows.issues.team.visibility=visibility;
    for(const stream of ['issues','comments','teams','cycles','workflow_states','issue_labels','projects','project_updates','project_milestones','attachments','issue_relations','customer_needs','initiative_to_projects','issue_history'])assert.equal(await f.access.inspect(linearResourceId(stream,f.state.rows[stream])),false,stream);
  }
  const f=fixture();f.state.rows.projects.teams.pageInfo.hasNextPage=true;assert.equal(await f.access.inspect('project:'+f.state.rows.projects.id),false);
  f.state.rows.initiatives.visibility='private';assert.equal(await f.access.inspect('initiative:'+f.state.rows.initiatives.id),false);
  f.state.rows.issues.trashed=true;assert.equal(await f.access.inspect('issue:'+issueId),false);
  f.state.rows.issues.trashed=null;
  const id=linearResourceId('comments',f.state.rows.comments);delete f.state.rows.comments;
  const visible=await f.access.describeMany([id,'issue:'+issueId]);assert.equal(visible.size,1);assert.ok(visible.has('issue:'+issueId));
  f.state.organization=uuid(999);await assert.rejects(f.access.inspect('issue:'+issueId),/workspace changed/);
});

test('Linear INPUT_ERROR for a missing initiative link excludes only that link; other input failures remain errors',async()=>{
  const f=fixture(),present=linearResourceId('initiative_to_projects',f.state.rows.initiative_to_projects),missing='initiative_to_project:'+uuid(900);
  let error={message:'Entity not found: InitiativeToProject',extensions:{code:'INPUT_ERROR'}};
  const access=createLinearAccess({tenantId,connectionId,workspaceId,request:async input=>{
    const variables=input.body.variables||{},alias=Object.keys(variables).find(k=>variables[k]===uuid(900));
    if(alias)return {status:200,data:{data:null,errors:[{...error,path:['r'+alias.slice(2)]}]}};
    return f.request(input);
  }});
  assert.deepEqual([...await access.describeMany([missing,present])].map(([id])=>id),[present]);
  for(const invalid of [
    {message:'Invalid query argument',extensions:{code:'INPUT_ERROR'}},
    {message:'Entity not found: Project',extensions:{code:'INPUT_ERROR'}},
    {message:'Entity not found: InitiativeToProject',extensions:{code:'INTERNAL_SERVER_ERROR'}},
  ]){error=invalid;await assert.rejects(access.describeMany([missing,present]),/Linear access failed/);}
});

test('small Linear project team lists share one bounded request', async () => {
  const f = fixture(), ids = [];
  for (let i = 0; i < 20; i++) {
    const id = uuid(300 + i);
    f.state.rows['project' + i] = {...f.state.rows.projects, id};
    ids.push('project:' + id);
  }
  assert.equal((await f.access.describeMany(ids)).size, 20);
  const queries = f.calls.filter(c => c.body.query.includes('OpenCrawlAccess'));
  assert.equal(f.calls.length, 1);
  assert.equal(queries.length, 1);
  assert.match(queries[0].body.query, /teams\(first: \$teamLimit, includeArchived: true\)/);
  assert.equal(queries[0].body.variables.teamLimit, 4);
  assert.equal(Object.keys(queries[0].body.variables).length, 21);
});

test('truncated Linear projects and dependent resources require a fresh full proof', async () => {
  const f = fixture(), team = f.state.rows.teams;
  const kinds = ['project', 'project_update', 'project_milestone', 'customer_need', 'initiative_to_project', 'project', 'project'];
  const ids = kinds.map((kind, i) => kind + ':' + uuid(500 + i));
  const refetched = [];
  const access = createLinearAccess({tenantId, connectionId, workspaceId, request: async input => {
    const {query, variables} = input.body;
    if (!query.includes('OpenCrawlAccess')) return f.request(input);
    const limit = variables.teamLimit;
    assert.ok(limit === 4 || limit === 250);
    const data = {organization:{id:workspaceId}}, indexes = [];
    for (const [key, id] of Object.entries(variables).filter(([key]) => /^id\d+$/.test(key))) {
      const i = ids.findIndex(sourceId => sourceId.endsWith(':' + id));
      assert.ok(i >= 0);
      indexes.push(i);
      const nodes = Array(4).fill(team);
      if (limit === 250) nodes.push(i === 1 ? {...team, visibility: 'private'} :
        i === 2 ? {...team, organization: {id: uuid(999)}} : team);
      const project = {...f.state.rows.projects, id: kinds[i] === 'project' ? id : uuid(7),
        name: limit === 250 ? 'Current project' : 'Earlier name',
        trashed: limit === 250 && i === 5,
        teams: {nodes, pageInfo: {hasNextPage: limit === 4 || i === 6}}};
      const resource = kinds[i] === 'project' ? project : {id, project,
        issue: f.state.rows.issues, initiative: f.state.rows.initiatives};
      data['r' + key.slice(2)] = limit === 250 && i === 4 ? null : resource;
    }
    if (limit === 250) refetched.push(indexes);
    return {status: 200, data: {data}};
  }});
  const allowed = await access.describeMany(ids);
  assert.deepEqual([...allowed.keys()], [ids[0], ids[3]]);
  assert.equal(allowed.get(ids[0]).title, 'Current project');
  assert.ok(allowed.get(ids[3]).lines.includes('Project: Current project'));
  assert.deepEqual(refetched, [[0, 1, 2, 3, 4], [5, 6]]);
});

test('source transport permits only upstream reads, rejects partial data and preserves filtered page cursors',async()=>{
  const f=fixture(),input={endpoint:LINEAR_API,method:'POST',body:{query:queryFor('issues'),variables:{orderBy:'updatedAt',filter:{updatedAt:{gte:'1970-01-01T00:00:00Z'}}}}};
  const result=await f.access.read(input);assert.equal(result.data.data.issues.nodes.length,1);
  f.state.rows.issues.team.visibility='private';f.state.hasNextPage=true;
  const excluded=await f.access.read(input);assert.equal(excluded.data.data.issues.nodes.length,0);assert.equal(excluded.data.data.issues.pageInfo.endCursor,'next');
  for(const body of [{query:'mutation { issueDelete(id:"x") { success } }'},{query:queryFor('issues'),variables:{filter:{team:{id:{eq:teamId}}}}},{query:queryFor('issues')+' query Steal { viewer { email } }'}])await assert.rejects(f.access.read({...input,body}));
  f.state.errors=true;await assert.rejects(f.access.read(input),/read failed/);
});

test('throttled Linear source and permission reads return no rows and preserve only retry headers', async t => {
  for (const [targetQuery, stream] of [
    ['OpenCrawlOrganization', 'issues'],
    ['OpenCrawlAccess', 'issues'],
    ['ocScopeId:', 'issue_history'],
    [queryFor('issues'), 'issues'],
  ]) {
    for (const status of [429, 200]) await t.test(`${targetQuery === queryFor('issues') ? 'source page' : targetQuery} with HTTP ${status}`, async () => {
      const f = fixture();
      let throttled = 0;
      const access = createLinearAccess({tenantId, connectionId, workspaceId, request: async input => {
        if (!input.body.query.includes(targetQuery)) return f.request(input);
        throttled++;
        return {
          status,
          headers: {'Retry-After': '60', 'X-RateLimit-Requests-Reset': '1800000000', 'Set-Cookie': 'private', Authorization: 'private'},
          data: status === 429 ? null : {data: {privateRow: true}, errors: [
            {message: 'provider detail', extensions: {code: 'ENTITY_NOT_FOUND'}},
            {extensions: {code: 'RATELIMITED'}},
          ]},
        };
      }});
      const variables = stream === 'issue_history' ? {issueId} : {};
      const result = await access.read({endpoint: LINEAR_API, method: 'POST', body: {query: queryFor(stream), variables}});
      assert.equal(throttled, 1);
      assert.equal(result.status, 429);
      assert.deepEqual(result.headers, {'Retry-After': '60', 'X-RateLimit-Requests-Reset': '1800000000'});
      assert.deepEqual(result.data, {data: null, errors: [{message: 'Linear rate limit exceeded', extensions: {code: 'RATELIMITED'}}]});
    });
  }
});

test('source capabilities cannot cross connections or survive disconnect',async()=>{
  const f=fixture(),active={...record};
  const oauth=createComposioOAuth({apiKey:'operator-key',organizationId:tenantId,proxyUrl:'https://operator.example',proxyKey:Buffer.alloc(32,3),registry:{list:async()=>[active]},fetch:async(url,options)=>{
    const proxy=JSON.parse(options.body);return Response.json(await f.request({endpoint:proxy.endpoint,method:proxy.method,body:proxy.body}));
  }});
  const provider=createProviderCatalog({linear:{name:'Linear'}},{linearPublicAccess:true}).linear,config=await oauth.sourceConfiguration(active,provider);
  const input={endpoint:LINEAR_API,method:'POST',body:{query:queryFor('issues')}};
  assert.equal((await oauth.proxyCredential(config.connected_account_id,config.credential_proxy_api_key,config.user_id,input)).data.data.issues.nodes.length,1);
  await assert.rejects(oauth.proxyCredential('ca_other',config.credential_proxy_api_key,config.user_id,input));
  active.status='disconnected';await assert.rejects(oauth.proxyCredential(config.connected_account_id,config.credential_proxy_api_key,config.user_id,input));
});

for(const engine of ['sqlite','opensearch'])test(`${engine}: upstream records through authenticated search/fetch, edits, replay and revocation`,{skip:engine==='opensearch'&&!process.env.OPENCRAWL_TEST_OPENSEARCH_URL},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'opencrawl-linear-test-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const index=realmIndex('test','linear-'+randomUUID());
  const search=createConnectorSearch({tenantId,index,endpoint:engine==='sqlite'?pathToFileURL(join(dir,'search.sqlite')).href.replace('file:','sqlite:'):process.env.OPENCRAWL_TEST_OPENSEARCH_URL});await search.ensureIndex();
  if(engine==='opensearch')t.after(()=>fetch(process.env.OPENCRAWL_TEST_OPENSEARCH_URL+'/'+index,{method:'DELETE'}));
  const f=fixture();f.state.rows.issues.description='A long readable paragraph.\n'.repeat(400)+'distinctive tailword';
  const objects=new Map(),store={get:async key=>objects.get(key)||null,put:async(key,value)=>{objects.set(key,value);},listPage:async prefix=>({keys:[...objects.keys()].filter(key=>key.startsWith(prefix))})};
  assert.throws(()=>createConnectorPipeline({binding,store,search}),/permission adapter/);
  const pipeline=createConnectorPipeline({binding,store,search,linear:f.access});
  // The source selects only parent IDs; live permission responses include richer parents.
  const put=async(stream,name)=>{const key=binding.rawPrefix+`stream=${stream}/date=2026-11-17/sync=test/${name}.jsonl.gz`;const data=structuredClone(f.state.rows[stream]);for(const parent of ['issue','project','team','state','assignee','user','lead'])if(data[parent]){data[parent+'Id']=data[parent].id;delete data[parent];}objects.set(key,gzipSync(JSON.stringify({_airbyte_extracted_at:at,_airbyte_data:data})+'\n'));await pipeline.processObject({key});await search.refresh();return key;};
  const key=await put('issues','first');await put('comments','first');await put('projects','first');await put('project_updates','first');
  assert.equal((await pipeline.processObject({key})).status,'already-indexed');
  const active={...record},registry={get:async()=>active,listTenant:async()=>[active]};
  const reconcile=async()=>{const result=await runConnectorSegment({},pipeline);assert.equal(result.failed,0);assert.equal(result.cursor,null);};
  const resolver=createConnectorResolver({environment:'selfhost',generation:'v1',registry,storage:async()=>store,search:()=>search,linearAccess:()=>{throw new Error('Reads must use only the workspace index');}});
  const principal={tenantId,userId:'user_member'},workspace=createWorkspaceSearch({connectors:resolver});
  const beforeReads=f.calls.length;
  const result=await workspace.search(principal,{query:'tailword',source:'connectors'});assert.equal(result.results.length,1);
  const found=result.results[0];assert.match((await workspace.fetch(principal,{id:found.id})).text,/tailword/);
  assert.equal((await resolver.search(principal,{query:'Project rationale'})).hits.length,1);
  assert.equal((await search.search(principal,[binding],{query:'tailword'})).hits.length,1);
  assert.equal(f.calls.length,beforeReads);
  const foreign={tenantId:'org_other',userId:'user_other'};
  await assert.rejects(workspace.fetch(foreign,{id:found.id}));
  await assert.rejects(search.search(foreign,[binding],{query:'tailword',raw:true}));
  // A valid second tenant with an active Linear connection to the same upstream organization.
  const otherRecord={...record,tenantId:foreign.tenantId};
  const otherSearch=createConnectorSearch({tenantId:foreign.tenantId,index,endpoint:engine==='sqlite'?pathToFileURL(join(dir,'other.sqlite')).href.replace('file:','sqlite:'):process.env.OPENCRAWL_TEST_OPENSEARCH_URL});
  const otherResolver=createConnectorResolver({environment:'selfhost',generation:'v1',registry:{get:async()=>otherRecord,listTenant:async()=>[otherRecord]},storage:async()=>store,search:()=>otherSearch});
  const otherWorkspace=createWorkspaceSearch({connectors:otherResolver});
  assert.equal((await otherWorkspace.search(foreign,{query:'tailword',source:'connectors'})).results.length,0);
  await assert.rejects(otherWorkspace.fetch(foreign,{id:found.id}));
  f.state.rows.issues.team.visibility='restricted';
  f.state.errors=true;
  await assert.rejects(reconcile());
  assert.match((await workspace.fetch(principal,{id:found.id})).text,/tailword/);
  f.state.errors=false;
  await reconcile();
  assert.equal((await resolver.search(principal,{query:'tailword'})).hits.length,0);
  assert.equal((await resolver.search(principal,{query:'Project rationale',raw:true})).responses.flatMap(r=>r.hits.hits).length,0);
  await assert.rejects(workspace.fetch(principal,{id:found.id}));
  const callsAfterSweep=f.calls.length;await reconcile();assert.equal(f.calls.length,callsAfterSweep);
  f.state.rows.issues.team.visibility='public';
  // Even when there are no new raw objects the next hourly sweep picks up the change.
  const completionKey=[...objects.keys()].find(key=>key.endsWith('/linear-visibility.json'));
  const receipt=JSON.parse(objects.get(completionKey));
  objects.set(completionKey,Buffer.from(JSON.stringify({...receipt,completedAt:0})));
  await reconcile();
  assert.match((await workspace.fetch(principal,{id:found.id})).text,/tailword/);
  f.state.rows.issues.description='Shorter replacement';f.state.rows.issues.updatedAt=new Date(at+1000).toISOString();await put('issues','edited');
  const callsAfterEdit=f.calls.length;await reconcile();assert.ok(f.calls.length>callsAfterEdit);
  assert.equal((await resolver.search(principal,{query:'tailword'})).hits.length,0);assert.equal((await resolver.search(principal,{query:'Shorter replacement'})).hits.length,1);
  await assert.rejects(resolver.search({tenantId:'org_other',userId:'user_other'},{query:'replacement'}));
  // Reconcile across a full page of parents and resume from the immutable index ID.
  const users=Array.from({length:101},(_,i)=>{
    const data={id:uuid(500+i),name:'Indexed user '+i};
    f.state.rows['user'+i]=data;
    return normalizeLinear(binding,'users',{_airbyte_data:data,_airbyte_extracted_at:at},'fixture',{lines:[]})[0];
  });
  await search.putDocuments(principal,binding,users.slice(0,100));
  await search.putDocuments(principal,binding,users.slice(100));
  await search.refresh();
  delete f.state.rows.user100;
  objects.set(completionKey,Buffer.from(JSON.stringify({...receipt,completedAt:0})));
  await reconcile();
  assert.equal((await search.search(principal,[binding],{id:users[100].id})).hits.length,0);
  assert.equal((await search.search(principal,[binding],{id:users[99].id})).hits.length,1);
  active.status='disconnected';await assert.rejects(workspace.fetch(principal,{id:found.id}));
});

test('history access checks twenty parents in one bounded request and keeps child IDs scoped to their parent', async () => {
  const base = fixture(), parents = Array.from({length:20}, (_, i) => uuid(300+i)), shared = uuid(500), excluded = uuid(501);
  const counts = [];
  const access = createLinearAccess({tenantId,connectionId,workspaceId,request: async input => {
    if (input.body.query.includes('OpenCrawlOrganization')) return base.request(input);
    const {query,variables} = input.body, ids = Object.keys(variables).filter(k=>/^id\d+$/.test(k));
    counts.push(ids.length);
    const data = {organization:{id:workspaceId}};
    for (let i=0;i<ids.length;i++) {
      assert.ok(query.includes(`r${i}: issue(id: $id${i})`));
      assert.ok(query.includes(`history(first: 12, after: $after${i}, includeArchived: true)`));
      const id=variables['id'+i];
      const visible=id!==parents[0], organization=id===parents[1]?uuid(999):workspaceId;
      data['r'+i]={...base.state.rows.issues,id,team:{...base.state.rows.teams,visibility:visible?'public':'private',organization:{id:organization}},
        history:{nodes:[{id:shared}],pageInfo:{hasNextPage:false}}};
    }
    return {status:200,data:{data}};
  }});
  const sources=parents.flatMap(id=>[shared,excluded].map(child=>`issue_history:${id}:${child}`));
  const result=await access.describeMany(sources);
  assert.deepEqual(counts,[20]);
  assert.deepEqual([...result.keys()],parents.slice(2).map(id=>`issue_history:${id}:${shared}`));
  assert.equal(base.calls.length,0);
});

test('history access retains separate cursors, drops revoked results and retries unaffected aliases after a missing parent',async()=>{
  const base=fixture(),[first,second,missing]=[601,602,603].map(uuid),[a,b]=[604,605].map(uuid);
  const seen=[];
  const access=createLinearAccess({tenantId,connectionId,workspaceId,request:async input=>{
    if(input.body.query.includes('OpenCrawlOrganization'))return base.request(input);
    const v=input.body.variables;
    const ids=Object.keys(v).filter(k=>/^id\d+$/.test(k)).map(k=>v[k]);
    seen.push(ids);
    if(ids.includes(missing))return {status:200,data:{errors:[{path:['r2'],extensions:{code:'ENTITY_NOT_FOUND'}}],data:null}};
    const data={organization:{id:workspaceId}};
    for(const [i,id] of ids.entries()){
      const full=input.body.query.includes('history(first: 250,'),privateNow=id===first&&full;
      assert.equal(v['after'+i],null);
      data['r'+i]={...base.state.rows.issues,id,team:{...base.state.rows.teams,visibility:privateNow?'private':'public'},history:{
        nodes:full?[{id:a},{id:b}]:[{id:a}],pageInfo:{hasNextPage:!full,endCursor:'after-'+id}}};
    }
    return {status:200,data:{data}};
  }});
  const sources=[first,second,missing].flatMap(id=>[a,b].map(child=>`issue_history:${id}:${child}`));
  assert.deepEqual([...(await access.describeMany(sources)).keys()],[a,b].map(child=>`issue_history:${second}:${child}`));
  assert.deepEqual(seen,[[first,second,missing],[first,second],[first,second]]);
});

test('history access fails on incomplete, misbound, nested, and cycling provider responses',async()=>{
  const base=fixture(),wanted=`issue_history:${issueId}:${uuid(701)}`;
  for(const [response,expected] of [
    [{data:{}},/Incomplete/],
    [{data:{r0:{...base.state.rows.issues,id:uuid(700)}}},/Incomplete/],
    [{data:null,errors:[{path:['r0','history'],extensions:{code:'ENTITY_NOT_FOUND'}}]},/history access failed/],
    [{data:null,errors:[{path:['r9'],extensions:{code:'ENTITY_NOT_FOUND'}}]},/history access failed/],
    [{data:{r0:{...base.state.rows.issues,history:{nodes:[],pageInfo:{hasNextPage:true,endCursor:'repeat'}}}}},/did not advance/],
  ]){
    const access=createLinearAccess({tenantId,connectionId,workspaceId,request:async input=>input.body.query.includes('OpenCrawlOrganization')?base.request(input):{status:200,data:{...response,data:response.data?{organization:{id:workspaceId},...response.data}:null}}});
    await assert.rejects(access.describeMany([wanted]),expected);
  }
});

test('Linear archive imports bound search writes and publish chunked resources after their passages',async()=>{
  const key=binding.rawPrefix+'stream=issues/date=2026-11-17/sync=test/bulk.jsonl.gz';
  const rows=Array.from({length:210},(_,i)=>({_airbyte_extracted_at:at,_airbyte_data:{
    id:uuid(1000+i),title:'Issue '+i,description:i===100?'A full paragraph about this issue.\n'.repeat(500):'One paragraph.',
  }}));
  const splitId='issue:'+rows[100]._airbyte_data.id,deniedId='issue:'+rows[50]._airbyte_data.id;
  const objects=new Map([[key,gzipSync(rows.map(row=>JSON.stringify(row)).join('\n')+'\n')]]);
  const store={get:async k=>objects.get(k),put:async(k,value)=>objects.set(k,value)};
  const reads=[],writes=[];
  const linear={describeMany:async ids=>{
    reads.push(ids.length);
    return new Map(ids.filter(id=>id!==deniedId).map(id=>[id,{lines:[]}]));
  }};
  let fail=true;
  const search={identity:'test-linear-bulk',putDocuments:async(principal,declared,items)=>{
    assert.equal(principal.tenantId,tenantId);assert.equal(declared,binding);
    assert.ok(items.length>0&&items.length<=100);
    if(fail&&items.some(i=>i.document.sourceId===splitId))throw Error('write interrupted');
    writes.push(items);
  }};
  const pipeline=createConnectorPipeline({binding,store,search,linear});
  await assert.rejects(pipeline.processObject({key}),/write interrupted/);
  assert.equal(objects.size,1);
  fail=false;writes.length=0;reads.length=0;
  const result=await pipeline.processObject({key}),items=writes.flat().map(i=>i.document);
  const parents=items.filter(d=>!d.parentId),parent=parents.find(d=>d.sourceId===splitId);
  assert.deepEqual(parents.map(d=>d.sourceId),rows.map(row=>'issue:'+row._airbyte_data.id).filter(id=>id!==deniedId));
  assert.ok(parent.chunkCount>1);
  const children=items.filter(d=>d.parentId===splitId);
  assert.equal(children.length,parent.chunkCount);
  const firstParent=writes.findIndex(group=>group.some(i=>i.document.sourceId===splitId));
  assert.ok(writes.slice(0,firstParent).flat().filter(i=>i.document.parentId===splitId).length===children.length);
  assert.equal(result.records,items.length);
  assert.deepEqual(reads,[100,100,10]);
  assert.ok(writes.length<=6,'expected at most six search writes, saw '+writes.length);
  assert.equal((await pipeline.processObject({key})).status,'already-indexed');
});

test('deep Linear histories use independent cursors in groups of at most five',async()=>{
  const base=fixture(), parents=Array.from({length:23},(_,i)=>uuid(810+i)), child=uuid(850);
  const calls=[];
  const access=createLinearAccess({tenantId,connectionId,workspaceId,request:async input=>{
    const {query,variables}=input.body;
    if(query.includes('OpenCrawlOrganization'))return base.request(input);
    const ids=Object.keys(variables).filter(k=>/^id\d+$/.test(k)).map(k=>variables[k]);
    const initial=query.includes('history(first: 12,'), data={organization:{id:workspaceId}}, sizes=[];
    assert.ok(ids.length<=(initial?20:5));
    for(const [i,id] of ids.entries()){
      const last=String(variables['after'+i]).startsWith('deep-');
      const size=initial?12:250;
      sizes.push(size);
      assert.ok(query.includes(`history(first: ${size}, after: $after${i}, includeArchived: true)`));
      assert.equal(variables['after'+i],last?'deep-'+id:null);
      data['r'+i]={...base.state.rows.issues,id,history:{nodes:last?[{id:child}]:[],
        pageInfo:{hasNextPage:!last,endCursor:last?null:(initial?'next-':'deep-')+id}}};
    }
    assert.ok(sizes.reduce((sum,n)=>sum+n,0)<=1250);
    calls.push(sizes);
    return {status:200,data:{data}};
  }});
  const ids=parents.map(id=>`issue_history:${id}:${child}`);
  assert.deepEqual(new Set((await access.describeMany(ids)).keys()),new Set(ids));
  assert.deepEqual(calls.slice(0,2).map(sizes=>sizes.length),[20,3]);
  assert.equal(calls.flat().filter(n=>n===12).length,23);
  assert.equal(calls.flat().filter(n=>n===250).length,46);
});

test('history grants survive regrouping when a shallow cursor skips IDs, and use fresh membership on restart',async()=>{
  const base=fixture(),children=Array.from({length:14},(_,i)=>uuid(900+i));
  const sources=children.map(id=>`issue_history:${issueId}:${id}`);
  const access=createLinearAccess({tenantId,connectionId,workspaceId,request:async({body:{query,variables}})=>{
    const shallow=query.includes('history(first: 12,'),after=variables.after0;
    const ids=shallow?children.slice(0,12):after===null?children.slice(1):[];
    return {status:200,data:{data:{organization:{id:workspaceId},r0:{...base.state.rows.issues,
      history:{nodes:ids.map(id=>({id})),pageInfo:{hasNextPage:shallow,endCursor:'shallow-cursor'}}}}}};
  }});
  assert.deepEqual([...(await access.describeMany(sources)).keys()],sources.slice(1));
  for(const id of sources.slice(12))assert.equal(await access.inspect(id),true);
});

test('shallow Linear source histories preserve complete pages and recheck truncated pages',async()=>{
  const f=fixture(), variables={issueId}, input={endpoint:LINEAR_API,method:'POST',body:{query:queryFor('issue_history'),variables}};
  const sizes=[], short=[{id:uuid(880)}], full=Array.from({length:12},(_,i)=>({id:uuid(880+i)}));
  let truncated=false, revoke=false, malformed=false, throttle=false;
  const access=createLinearAccess({tenantId,connectionId,workspaceId,request:async request=>{
    const {query}=request.body;
    if(query.includes('OpenCrawlOrganization'))return f.request(request);
    assert.deepEqual(request.body.variables,variables);
    const size=Number(/first: (\d+)/.exec(query)[1]);sizes.push(size);
    const probe=size===8;
    if(!probe&&throttle)return {status:429,headers:{'Retry-After':'60'},data:null};
    const allowed=probe||!revoke;
    return {status:200,data:{data:{organization:{id:workspaceId},issue:{ocScopeId:issueId,ocScopeTrashed:false,
      ocScopeTeam:{...f.state.rows.teams,visibility:allowed?'public':'private'},
      history:{nodes:probe?short:full,pageInfo:malformed?{}:{hasNextPage:probe&&truncated,endCursor:probe?'short':'full'}}}}}};
  }});
  const history=async()=>(await access.read(input)).data.data.issue.history;
  assert.deepEqual(await history(),{nodes:short,pageInfo:{hasNextPage:false,endCursor:'short'}});
  assert.deepEqual(sizes.splice(0),[8]);
  truncated=true;
  assert.deepEqual(await history(),{nodes:full,pageInfo:{hasNextPage:false,endCursor:'full'}});
  assert.deepEqual(sizes.splice(0),[8,50]);
  revoke=true;assert.deepEqual((await history()).nodes,[]);
  assert.deepEqual(sizes.splice(0),[8,50]);
  throttle=true;const denied=await access.read(input);
  assert.equal(denied.status,429);assert.equal(denied.data.data,null);
  malformed=true;await assert.rejects(history(),/Invalid Linear issue history page/);
});

test('Airbyte history pages authorize their own issue and return only the upstream page',async()=>{
  const f=fixture(), query=queryFor('issue_history'), input={endpoint:LINEAR_API,method:'POST',body:{query,variables:{issueId,after:'cursor'}}};
  f.state.hasNextPage=true;
  const read=()=>f.access.read(input);
  const publicPage=await read();
  assert.deepEqual(publicPage.data,{data:{issue:{history:{nodes:[f.state.rows.issue_history],pageInfo:{hasNextPage:true,endCursor:'next'}}}}});
  assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].body.query.trim().slice(0,query.length-1),query.slice(0,-1));
  assert.deepEqual(f.calls[0].body.variables,input.body.variables);
  f.state.rows.issues.team.visibility='private';
  const denied=await read();
  assert.deepEqual(denied.data.data.issue.history,{nodes:[],pageInfo:{hasNextPage:true,endCursor:'next'}});
  f.state.rows.issues.team.visibility='public';
  f.state.rows.issues.team.organization={id:uuid(999)};
  assert.deepEqual((await read()).data.data.issue.history.nodes,[]);
  await assert.rejects(f.access.read({...input,body:{query,variables:{issueId:uuid(980)}}}),/Invalid Linear issue history page/);
  await assert.rejects(f.access.read({...input,body:{query:f.calls[0].body.query,variables:{issueId}}}),/Unsupported Linear source request/);
});

test('every Linear history page and permission batch verifies the organization before returning data',async()=>{
  const f=fixture(), stream='issue_history', query=queryFor(stream), historyId=linearResourceId(stream,f.state.rows[stream]);
  for(const organization of [undefined,uuid(999)]){
    f.state.organization=organization;
    await assert.rejects(f.access.describeMany([historyId]),/workspace changed/);
    await assert.rejects(f.access.describeMany(['user:'+f.state.rows.users.id]),/workspace changed/);
    await assert.rejects(f.access.describeMany(['user:'+uuid(998)]),/workspace changed/);
    await assert.rejects(f.access.read({endpoint:LINEAR_API,method:'POST',body:{query,variables:{issueId}}}),/workspace changed/);
  }
  f.state.organization=workspaceId;
  f.state.hasNextPage=true;
  const access=createLinearAccess({tenantId,connectionId,workspaceId,request:async input=>{
    if(input.body.query.includes('first: 50'))f.state.organization=uuid(999);
    return f.request(input);
  }});
  await assert.rejects(access.read({endpoint:LINEAR_API,method:'POST',body:{query,variables:{issueId}}}),/workspace changed/);
  const failed=createLinearAccess({tenantId,connectionId,workspaceId,request:async input=>{
    if(input.body.query.includes('OpenCrawlOrganization'))return f.request(input);
    return {status:200,data:{data:null,errors:[{message:'upstream failure'}]}};
  }});
  const input={endpoint:LINEAR_API,method:'POST',body:{query,variables:{issueId}}};
  await assert.rejects(failed.read(input),/workspace changed/);
  f.state.organization=workspaceId;
  assert.deepEqual((await failed.read(input)).data,{data:null,errors:[{message:'upstream failure'}]});
});
