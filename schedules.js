import path from 'node:path'
import { stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { projectKey } from './workspace.js'

// DSH 0.2.2-rc.5 only: schedule.create() always arms the task. Insert a validated
// paused row into the already-open authoritative domain instead. Never open a
// second domain, patch its backing file, or call create/edit/run as a fallback.
export const SCHEDULE_RUNTIME = '0.2.2-rc.5'
const get = (ctx,key) => ctx.get?.(key) ?? ctx[key]
const keys = {
 after:['afterSeconds'], at:[], every:['everySeconds'], daily:['time','timeZone'],
 weekly:['time','timeZone','weekdays'], cron:['expression','timeZone'], rrule:['rrule'],
}
const object = o => o && typeof o==='object' && !Array.isArray(o)
const text = (x,n) => typeof x==='string' && x.trim().length>0 && x.length<=n
const id = x => typeof x==='string' && /^[a-zA-Z0-9_-]{1,180}$/.test(x)
const instant = x => typeof x==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x) && Number.isFinite(Date.parse(x)) && new Date(x).toISOString()===x
const only = (o,allowed) => object(o)&&Object.keys(o).every(k=>allowed.includes(k))
const own = (o,k) => Object.hasOwn(o,k)
const count = x => Number.isSafeInteger(x)&&x>0
const portablePath = s => text(s,1000)&&/^(?:[A-Za-z]:[\\/]|\/[^/]|\/$)/.test(s)&&!/[\x00-\x1f]/.test(s)&&!s.split(/[\\/]+/).some(x=>x==='.'||x==='..')
const targetKey = current => `schedule-${createHash('sha256').update('dsh-asset-migration:schedule/v1:'+current).digest('hex')}`

export function validateScheduleAsset(a) {
 const v=a.value,r=v?.record,t=v?.target
 if(a.kind!=='virtual'||!only(v,['record','target'])||!object(r)||!own(keys,r.kind)||!id(r.id)||a.key!==r.id||a.label!==r.title||!text(r.title,120)||!text(r.prompt,128*1024)||!instant(r.scheduledAt)||!only(r,['id','kind','title','prompt','scheduledAt',...keys[r.kind]])||!object(t))throw Error('自动化任务格式无效')
 const timing = keys[r.kind].every(k=>k==='weekdays'?Array.isArray(r[k])&&r[k].length>=1&&r[k].length<=7&&r[k].every(d=>Number.isInteger(d)&&d>=1&&d<=7):k.endsWith('Seconds')?count(r[k]):text(r[k],8192))
 if(!timing)throw Error('自动化任务定时规则无效')
 if(t.kind==='session'&&only(t,['kind','sessionId'])&&id(t.sessionId))return
 if((t.kind==='new'||t.kind==='new_once')&&only(t,t.kind==='new'?['kind','create']:['kind','sessionId','create'])&&(t.kind==='new'||id(t.sessionId))&&only(t.create,['cwd','agentPreset'])&&(!own(t.create,'cwd')||portablePath(t.create.cwd))&&(!own(t.create,'agentPreset')||text(t.create.agentPreset,256)))return
 throw Error('自动化任务执行目标无效')
}

export async function scanSchedules(ctx) {
 const service=get(ctx,'schedule')
 if(!service?.catalog)return {items:[],notes:[]}
 try {
  const items=[], notes=[]
  for(const task of await service.catalog()) {
   if(task.status==='ended')continue
   try {
    const {id,kind,title,prompt,scheduledAt,target}=task
    if(!own(keys,kind))throw Error()
    const record={id,kind,title,prompt,scheduledAt,...Object.fromEntries(keys[kind].map(k=>[k,task[k]]))}
    const dest=target.kind==='session'?{kind:'session',sessionId:target.sessionId}:{kind:target.kind,...(target.kind==='new_once'?{sessionId:target.sessionId}:{}),create:{...target.create}}
    const item={kind:'virtual',category:'schedules',key:id,label:title,value:{record,target:dest}}
    validateScheduleAsset(item); items.push(item)
   } catch { notes.push(`跳过不可移植的自动化任务：${String(task.title??'').slice(0,120)}`) }
  }
  return {items,notes}
 } catch {return {items:[],notes:['无法读取本机自动化任务目录。']}}
}

export function scheduleWorkspace(a) {
 const cwd=a.category==='schedules'?a.value.target.create?.cwd:null
 return cwd?{id:projectKey(cwd),cwd}:null
}
export function mapSchedule(a,mappings) {
 const w=scheduleWorkspace(a), cwd=w&&mappings.get(w.id)
 return cwd&&cwd!==w.cwd?{...a,value:{...a.value,target:{...a.value.target,create:{...a.value.target.create,cwd}}}}:a
}

export async function scheduleAdapter(ctx,runtime,schema) {
 if(runtime!==SCHEDULE_RUNTIME||typeof schema?.parse!=='function')return null
 const service=get(ctx,'schedule'), storage=get(ctx,'storageDomain')
 if(!service?.catalog||!storage?.get)return null
 try {
  await service.catalog()
  const table=storage.get('schedule')?.table('tasks')
  if(!table?.get||!table?.put)return null
  return {table,schema}
 } catch {return null}
}

export function scheduleRow(adapter,a,runtime=SCHEDULE_RUNTIME) {
 if(!adapter) return runtime && runtime!==SCHEDULE_RUNTIME
  ? {status:'blocked',reasonCode:'schedule-version',reason:`目标 DSH ${runtime} 未通过暂停导入验证（已验证 ${SCHEDULE_RUNTIME}）。`}
  : {status:'blocked',reasonCode:'schedule-unavailable',reason:'目标 DSH 的暂停导入接口不可用；为防止任务误运行，未导入。'}
 if(adapter.table.get(a.key)||adapter.table.get(targetKey(a.key)))return {status:'same',reason:'本机已有同标识任务，未覆盖'}
 try {adapter.schema.parse(pausedRow(a))} catch {return {status:'blocked',reasonCode:'schedule-rule',reason:'目标 DSH 无法识别此定时规则'}}
 return {status:'new'}
}

export async function scheduleDetails(a,row,ctx,availableSessions) {
 const {record:r,target:t}=a.value
 const cwd=t.create?.cwd
 let check=''
 if(row.status==='new') {
  if(cwd&&(!path.isAbsolute(cwd)||!(await stat(cwd).catch(()=>null))?.isDirectory()))check='工作区不存在或属于另一平台，请映射或在启用前修改。'
  if(t.kind==='session'&&!availableSessions.has(encodeURIComponent(t.sessionId))) {
   const service=get(ctx,'sessionPersistence')
   const header=await Promise.resolve().then(()=>service?.stat?.(t.sessionId)).catch(()=>null)
   if(!header || header.header?.delegationDepth>0 || header.header?.origin==='subagent')check='未确认关联会话在本机可用；请同时迁移会话或在启用前更换执行目标。'
  }
  if(['after','at'].includes(r.kind)&&Date.parse(r.scheduledAt)<=Date.now())check=[check,'原定时间已过；启用前请设定新时间。'].filter(Boolean).join(' ')
 }
 const zone=r.timeZone??(/^DTSTART;TZID=([^:;]+):/m.exec(r.rrule??'')?.[1])??'UTC'
 return {id:a.key,title:r.title,status:row.status,zone,rule:r.rrule??r.expression??(r.weekdays?`${r.weekdays.join(', ')} · ${r.time}`:r.time)??(r.everySeconds?`${r.everySeconds}s`:r.scheduledAt),target:t.kind,cwd,sessionId:t.sessionId,preset:t.create?.agentPreset,check:row.reason??check}
}

function pausedRow(a) {
 const key=targetKey(a.key), now=new Date().toISOString(), target=a.value.target
 return {record:{...a.value.record,id:key},target,involvedSessionIds:target.kind==='new'?[]:[target.sessionId],status:'paused',createdAt:now,updatedAt:now,deliveryHistory:{records:[],earlierRecordsUnavailable:false,earlierRecordsPruned:false}}
}

export async function applySchedule(ctx,adapter,a) {
 validateScheduleAsset(a)
 const decision=scheduleRow(adapter,a)
 if(decision.status!=='new')return {applied:false,warning:decision.reason}
 const row=adapter.schema.parse(pausedRow(a))
 if(row.status!=='paused')throw Error('暂停状态校验失败')
 // Only these fields cross the durable boundary. Paused is created in one
 // write; no delivery receipts, pending delivery, or input status is accepted.
 await adapter.table.put(row.record.id,row)
 try {ctx.emit?.('schedule/changed')} catch {}
 return {applied:true}
}
