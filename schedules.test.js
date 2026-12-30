import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeEngine } from './engine.js'
import { SCHEDULE_RUNTIME, validateScheduleAsset } from './schedules.js'
import { projectKey } from './workspace.js'

const base={id:'schedule-old',kind:'daily',title:'Daily note',prompt:'Summarize my notes',scheduledAt:'2030-01-01T01:00:00.000Z',time:'09:00:00.000',timeZone:'Asia/Shanghai'}
const mockSchema={parse(row){assert.equal(row.status,'paused');return row}}
let nativeSchema
if(process.versions.electron&&process.env.DSH_INSTALL_DIR) {
 const mod=await import(pathToFileURL(path.join(path.dirname(process.env.DSH_INSTALL_DIR),'dsh-schedule','lib','index.js')).href)
 nativeSchema=mod.scheduleDomain.tables.tasks.valueSchema
}

test('automation round trip writes paused only; maps workspace, preserves rule, skips repeats',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'dsh-schedule-migration-'));t.after(()=>rm(dir,{recursive:true,force:true}))
 const old=path.join(dir,'old'),cwd=path.join(dir,'new');await mkdir(cwd); const canonical=await realpath(cwd)
 const roots={home:dir,profile:dir,agents:path.join(dir,'agents')}
 const source={...base,target:{kind:'new',create:{cwd:old,agentPreset:'daily'}},status:'active',lastDelivery:{private:'not exported'}}
 const done={...source,id:'schedule-done',status:'ended'}
 const rows=new Map(),events=[]
 const ctx={schedule:{catalog:async()=>[]},storageDomain:{get:()=>({table:()=>({get:id=>rows.get(id),put:async(id,row)=>{assert.equal(row.status,'paused');rows.set(id,row)}})})},emit:e=>events.push(e)}
 const from=makeEngine({schedule:{catalog:async()=>[source,done]}},roots)
 const to=makeEngine(ctx,roots,{dshVersion:SCHEDULE_RUNTIME,scheduleSchema:nativeSchema??mockSchema})
 const inventory=await from.inventory();assert.equal(inventory.categories.find(c=>c.id==='schedules').count,1)
 const backup=await from.exportArchive([],['schedules:'+base.id]);const bundle=await to.unpack(backup.data)
 assert.deepEqual(bundle.items[0].value.record,base)
 assert.equal(bundle.items[0].value.status,undefined);assert.equal(bundle.items[0].value.lastDelivery,undefined)
 const first=await to.preview(bundle);assert.match(first.public.schedules[0].check,/工作区不存在/)
 const plan=await to.preview(bundle,{[projectKey(old)]:cwd});assert.equal(plan.public.schedules[0].zone,'Asia/Shanghai');assert.equal(plan.public.schedules[0].cwd,canonical);assert.equal(plan.public.schedules[0].status,'new');assert.equal(rows.size,0)
 const result=await to.apply(plan.bundle,plan.rows,{},false);assert.equal(result.pausedSchedules,1);assert.equal(rows.size,1)
 const row=[...rows.values()][0];assert.equal(row.status,'paused');assert.equal(row.pendingDelivery,undefined);assert.equal(row.lastDelivery,undefined);assert.deepEqual(row.deliveryHistory.records,[]);assert.deepEqual(row.target.create.destination,{kind:'directory',cwd:canonical});assert.equal(row.target.create.cwd,undefined);assert.deepEqual(events,['schedule/changed'])
 assert.equal((await to.preview(bundle)).public.counts.same,1)
 rows.set(base.id,source);const duplicate=await to.preview(bundle);assert.equal((await to.apply(duplicate.bundle,duplicate.rows,{},false)).pausedSchedules,0);assert.equal(rows.get(base.id),source)
 // The gate is the installed schema, not a hardcoded DSH version string.
 const laterCtx={...ctx,storageDomain:{get:()=>({table:()=>({get:()=>undefined,put:async()=>{}})})}}
 const later=await makeEngine(laterCtx,roots,{dshVersion:'0.4.0-rc.99',scheduleSchema:nativeSchema??mockSchema}).preview(bundle)
 assert.equal(later.public.counts.new,1)
 const unavailable=await makeEngine(ctx,roots,{dshVersion:SCHEDULE_RUNTIME}).preview(bundle)
 assert.equal(unavailable.public.blocked[0].reasonCode,'schedule-unavailable')
})

test('automation export resolves workspaceId to cwd and import restores a workspace destination',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'dsh-schedule-workspace-'));t.after(()=>rm(dir,{recursive:true,force:true}))
 const cwd=path.join(dir,'new');await mkdir(cwd);const canonical=await realpath(cwd)
 const roots={home:dir,profile:dir,agents:path.join(dir,'agents')}
 const source={...base,target:{kind:'new',create:{workspaceId:'ws-1',agentPreset:'daily'}},status:'active'}
 const from=makeEngine({schedule:{catalog:async()=>[source]},workspaceRegistry:{list:()=>[{id:'ws-1',defaultEnvironmentId:'env-1'}],environments:{mainDirectory:id=>{assert.equal(id,'env-1');return dir}}}},roots)
 const inventory=await from.inventory();assert.equal(inventory.categories.find(c=>c.id==='schedules').count,1)
 const backup=await from.exportArchive([],['schedules:'+base.id]);const bundle=await from.unpack(backup.data)
 assert.deepEqual(bundle.items[0].value.target.create,{cwd:dir,agentPreset:'daily'})
 const rows=new Map()
 const ctx={schedule:{catalog:async()=>[]},storageDomain:{get:()=>({table:()=>({get:id=>rows.get(id),put:async(id,row)=>{rows.set(id,row)}})})},emit:()=>{},workspaceRegistry:{findByMainDirectory:async p=>{assert.equal(p,canonical);return [{id:'ws-local'}]}}}
 const to=makeEngine(ctx,roots,{dshVersion:SCHEDULE_RUNTIME,scheduleSchema:nativeSchema??mockSchema})
 const plan=await to.preview(bundle,{[projectKey(dir)]:cwd});assert.equal(plan.public.schedules[0].status,'new')
 const result=await to.apply(plan.bundle,plan.rows,{},false);assert.equal(result.pausedSchedules,1)
 const row=[...rows.values()][0];assert.deepEqual(row.target.create,{destination:{kind:'workspace',workspaceId:'ws-local'},agentPreset:'daily'})
 rows.clear()
 const toDir=makeEngine({...ctx,workspaceRegistry:{findByMainDirectory:async()=>[]}},roots,{dshVersion:SCHEDULE_RUNTIME,scheduleSchema:nativeSchema??mockSchema})
 const plan2=await toDir.preview(bundle,{[projectKey(dir)]:cwd});const result2=await toDir.apply(plan2.bundle,plan2.rows,{},false);assert.equal(result2.pausedSchedules,1)
 assert.deepEqual([...rows.values()][0].target.create,{destination:{kind:'directory',cwd:canonical},agentPreset:'daily'})
})

test('schedule export skips a task whose workspace no longer resolves',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'dsh-schedule-orphan-'));t.after(()=>rm(dir,{recursive:true,force:true}))
 const roots={home:dir,profile:dir,agents:path.join(dir,'agents')}
 const source={...base,target:{kind:'new',create:{workspaceId:'gone'}}}
 const from=makeEngine({schedule:{catalog:async()=>[source]},workspaceRegistry:{get:()=>undefined}},roots)
 const inventory=await from.inventory()
 assert.equal(inventory.categories.find(c=>c.id==='schedules').count,0)
 assert.ok(inventory.warnings.some(w=>w.includes('跳过不可移植的自动化任务')))
})

test('automation assets reject execution state and fields outside the allowlist',()=>{
 const a={kind:'virtual',category:'schedules',key:base.id,label:base.title,value:{record:base,target:{kind:'new',create:{}}}}
 assert.doesNotThrow(()=>validateScheduleAsset(a))
 for(const value of [{...a.value,status:'active'},{...a.value,record:{...base,pendingDelivery:{}}},{...a.value,target:{kind:'new',create:{cwd:'../unsafe'}}}]) assert.throws(()=>validateScheduleAsset({...a,value}),/自动化任务/)
})
