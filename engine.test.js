import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync,gzipSync } from 'node:zlib'
import * as zlib from 'node:zlib'
import { decodeContainer, encodeContainer } from './container.js'
import { decodeSession,frameSpans } from './sessionlog.js'
import { projectKey } from './workspace.js'
import { makeEngine,MAX_PAYLOAD } from './engine.js'
import { createHandler } from './index.js'

const roots = where => ({home:where,profile:path.join(where,'profiles','desktop'),agents:path.join(where,'.agents'),deliverables:path.join(where,'migration-deliverables')})
const ctx = {pluginManager:{listBundles:async()=>[],listPlugins:async()=>[]}}
async function fixture(t) {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-migrate-test-'))
 t.after(()=>fs.rm(tmp,{recursive:true,force:true}))
 const a=roots(path.join(tmp,'a'));const b=roots(path.join(tmp,'b'))
 for(const r of [a,b])await fs.mkdir(path.join(r.agents,'skills','portable'),{recursive:true})
 return [a,b]
}
const skill = r=>path.join(r.agents,'skills','portable','SKILL.md')
const put=(r,value)=>fs.writeFile(skill(r),value)

test('round trip, no preflight writes, explicit conflict choices and backup',async t=>{
 const [a,b]=await fixture(t);await put(a,'---\nname: portable\ndescription: test\n---\nsource');await put(b,'local')
 const from=makeEngine(ctx,a),to=makeEngine(ctx,b)
 const inv=await from.inventory();assert.equal(inv.categories.find(x=>x.id==='skills').count,1)
 const backup=await from.exportArchive(['skills']);const bundle=await to.unpack(backup.data)
 let plan=await to.preview(bundle);assert.equal(plan.public.counts.conflict,1);assert.equal(plan.public.blocked.length,0);assert.equal(await fs.readFile(skill(b),'utf8'),'local')
 assert.equal((await to.apply(bundle,plan.rows,{},false)).skipped,1)
 const id=plan.public.conflicts[0].id
 const kept=await to.apply(bundle,plan.rows,{[id]:'local'},false);assert.equal(kept.skipped,1)
 await put(b,'changed');await assert.rejects(to.apply(bundle,plan.rows,{[id]:'incoming'},false),/状态已变化/)
 plan=await to.preview(bundle);const result=await to.apply(bundle,plan.rows,{[id]:'incoming'},false)
 assert.equal(result.applied,1);assert.ok(result.rollbackId);assert.match(await fs.readFile(skill(b),'utf8'),/source$/)
 const original=path.join(b.home,result.rollbackId,'agents','skills','portable','SKILL.md');assert.equal(await fs.readFile(original,'utf8'),'changed')
 assert.equal((await to.preview(bundle)).public.counts.same,1)
})

test('unsafe targets and tampered payload are rejected',async t=>{
 const [a,b]=await fixture(t);await put(a,'safe');const from=makeEngine(ctx,a),to=makeEngine(ctx,b)
 const {data}=await from.exportArchive(['skills']);
 // Re-encode a v2 archive with the manifest or the payload bytes mutated.
 // Entries are mutated in place so the encoder stamps the final offsets on the
 // very objects that end up in the manifest.
 const rebuild=async(mutate)=>{
  const {manifest,payload}=await decodeContainer(data,MAX_PAYLOAD)
  const next=structuredClone(manifest)
  const bytes=next.entries.map(e=>Buffer.from(payload.subarray(e.offset,e.offset+e.length)))
  await mutate(next,bytes)
  return encodeContainer(next,next.entries.map((e,i)=>({entry:e,bytes:bytes[i]})))
 }
 await assert.rejects(to.unpack(await rebuild(m=>{m.entries[0].relative='../outside'})),/路径/)
 await assert.rejects(to.unpack(await rebuild((m,b)=>{b[0][0]^=0xff})),/校验/)
 await assert.rejects(to.unpack(await rebuild((m,b)=>{m.entries.push({...m.entries[0]});b.push(b[0])})),/重复/)
})

test('fetch transport coordinates chunked export and import',async t=>{
 const [a,b]=await fixture(t);await put(a,'safe')
 const h1=createHandler(makeEngine(ctx,a)),h2=createHandler(makeEngine(ctx,b)); t.after(()=>{h1.dispose();h2.dispose()})
 const call=async (h,payload)=>{const r=await h.handle(payload);assert.equal(r.ok,true,r.error?.message);return r.value}
 const badMethod=await h1.fetch(new Request('http://x/api/asset-migration',{method:'GET'}));assert.equal(badMethod.status,405)
 const badBody=await h1.fetch(new Request('http://x/api/asset-migration',{method:'POST',headers:{'content-type':'application/json'},body:'not json'}));assert.equal(badBody.status,400)
 const e=await call(h1,{action:'export',categories:['skills']});const payload=await call(h1,{action:'read',token:e.token,offset:0});assert.equal(payload.nextOffset,e.size)
 const viaFetch=await h1.fetch(new Request('http://x/api/asset-migration',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'read',token:e.token,offset:0})}));assert.equal(viaFetch.status,200)
 const q=await call(h2,{action:'begin',size:e.size});await call(h2,{action:'upload',token:q.token,offset:0,data:payload.data});
 const pre=await call(h2,{action:'preview',token:q.token});assert.equal(pre.counts.new,1)
 const newest=await call(h2,{action:'preview',token:q.token});
 const request={action:'apply',token:q.token,choices:{},allowPlugins:false};
 assert.equal((await h2.handle({...request,previewId:pre.previewId,trust:true})).ok,false);
 assert.equal((await h2.handle({...request,previewId:newest.previewId})).ok,false);
 const res=await call(h2,{...request,previewId:newest.previewId,trust:true});assert.equal(res.applied,1);assert.equal(await fs.readFile(skill(b),'utf8'),'safe')
})

for (const compressed of [false,true]) test(`reopen a v4 workspace after mapping (zstd=${compressed})`,{skip:compressed&&!zlib.zstdCompressSync},async t=>{
 const [a,b]=await fixture(t); const old=path.join(a.home,'old-project'), next=path.join(b.home,'new-project'); await fs.mkdir(next)
 const session='test-session', name='session.v4.jsonl'+(compressed?'.zstd':'')
 const source=path.join(a.home,'sessions',projectKey(old),session,name)
 await fs.mkdir(path.dirname(source),{recursive:true})
 const header=Buffer.from(JSON.stringify({type:'session',version:4,id:session,cwd:old})+'\n'), event=Buffer.from('{"type":"test","text":"historical"}\n')
 const tail=compressed?zlib.zstdCompressSync(event):event
 await fs.writeFile(source,Buffer.concat([compressed?zlib.zstdCompressSync(header):header,tail]))
 const from=makeEngine(ctx,a,{dshVersion:'0.2.2-rc.5'}), to=makeEngine(ctx,b,{dshVersion:'0.2.3'})
 const archive=await from.exportArchive(['sessions']);const bundle=await to.unpack(archive.data)
 const mapping={[projectKey(old)]:next}; const plan=await to.preview(bundle,mapping)
 assert.equal(plan.public.relocated,1);assert.equal(plan.public.counts.new,1);assert.match(plan.public.warnings.join('\n'),/0\.2\.3/)
 assert.equal((await to.apply(plan.bundle,plan.rows,{},false)).applied,1)
 const canonical=await fs.realpath(next); const dest=path.join(b.home,'sessions',projectKey(canonical),session,name);const data=await fs.readFile(dest)
 // The restored log may be re-framed (header frame + one record frame), so the
 // assertions are about content plus the two invariants DSH's reader enforces.
 const restored=compressed?await decodeSession(data):data
 const lines=restored.toString().split(String.fromCharCode(10)).filter(Boolean)
 assert.equal(JSON.parse(lines[0]).cwd,canonical)
 assert.equal(lines.at(-1),event.toString().trim())
 if(compressed) {
  const [first]=frameSpans(data)
  const header=await zlib.zstdDecompressSync(data.subarray(first[0],first[1]))
  assert.equal(header.indexOf(10),header.length-1,'first frame must be exactly one header line')
 }
 const duplicate=await to.preview(bundle);assert.equal(duplicate.public.counts.blocked,1);assert.equal(duplicate.public.blocked.length,1);assert.ok(duplicate.public.blocked[0].reason)
 assert.equal((await to.preview(bundle,mapping)).public.counts.same,1)
})

test('workspace registration, inert instruction copy and passive dependency checks round trip',async t=>{
 const [a,b]=await fixture(t), old=path.join(a.home,'source'), dest=path.join(b.home,'project'); await fs.mkdir(old);await fs.mkdir(dest)
 const sourceText='a private instruction from the old project';await fs.writeFile(path.join(old,'AGENTS.md'),sourceText);await fs.writeFile(path.join(dest,'AGENTS.md'),'local instruction')
 const canonical=await fs.realpath(dest), local=new Map();let saved=0
 const from=makeEngine({workspaceRegistry:{list:()=>[{path:old,title:'My Project'}]},mcpManager:{list:()=>[{name:'notes',configured:true,status:{state:'waiting-credentials'},command:'not-in-backup'}]},agentPresets:{list:async()=>[{id:'custom',broken:false}]},agentDefaultModel:{currentSelection:()=>({provider:'custom-provider',model:'my-model'})}},a)
 const to=makeEngine({workspaceRegistry:{resolveByPath:async p=>local.get(p),create:async(p,title)=>{local.set(p,title)}},mcpManager:{list:()=>[]},agentPresets:{list:async()=>[{id:'custom',broken:true}]},llm:{listProviders:()=>[]},agentDefaultModel:{currentSelection:()=>({provider:'local',model:'local-model'}),saveSelection:async()=>{saved++}}},b)
 const backup=await from.exportArchive(['workspaces','instructions','dependencies','models']); const unpacked=await to.unpack(backup.data)
 assert.equal(unpacked.items.length,5);assert.ok(!JSON.stringify(unpacked).includes('not-in-backup'))
 const initial=await to.preview(unpacked);assert.equal(initial.public.registrations[0].status,'blocked')
 const plan=await to.preview(unpacked,{[projectKey(old)]:dest})
 assert.deepEqual(plan.public.registrations.map(r=>[r.title,r.target,r.status]),[['My Project',canonical,'new']]); assert.equal(local.size,0)
 assert.equal(plan.public.models[0].status,'missing');assert.deepEqual(Object.fromEntries(plan.public.dependencies.map(r=>[r.type,r.status])),{mcp:'missing',preset:'check'})
 assert.ok(!JSON.stringify(plan.public).includes(sourceText))
 await assert.rejects(fs.stat(path.join(b.home,'migration-instruction-review')), {code:'ENOENT'})
 const result=await to.apply(plan.bundle,plan.rows,{'models:default':'incoming'},false);assert.equal(result.applied,2);assert.equal(saved,0);assert.equal(local.get(canonical),'My Project');assert.equal(result.dependencies.length,2)
 const review=path.join(b.home,'migration-instruction-review');const [file]=await fs.readdir(review);assert.match(file,/AGENTS\.md\.review\.txt$/);assert.equal(await fs.readFile(path.join(review,file),'utf8'),sourceText)
 assert.equal(await fs.readFile(path.join(dest,'AGENTS.md'),'utf8'),'local instruction')
 local.set(canonical,'Local project title');const again=await to.preview(unpacked,{[projectKey(old)]:dest});assert.equal(again.public.registrations[0].status,'same');assert.equal((await to.apply(again.bundle,again.rows,{},false)).applied,0);assert.equal(local.get(canonical),'Local project title')
})
