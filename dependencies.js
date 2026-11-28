// Passive inventories only: never query a model endpoint or start an MCP process.
const safeId = s => typeof s==='string' && /^[a-z0-9][a-z0-9._:@/-]{0,95}$/i.test(s) && !/^sk[-_]/i.test(s) && !s.includes('://')
const ids = rows => Array.isArray(rows) ? rows : []
const read = (ctx,key) => ctx.get?.(key) ?? ctx[key]
function mcp(ctx) { return read(ctx,'mcpManager')?.list() }
async function presets(ctx) { return read(ctx,'agentPresets')?.list() }
export async function scanDependencies(ctx) {
 const items=[]
 const add=(type,id)=>{if(safeId(id))items.push({kind:'virtual',category:'dependencies',key:`${type}:${id}`,label:`${type==='mcp'?'MCP':'Agent 预设'}：${id}`,value:{type,id}})}
 try { for(const r of ids(await presets(ctx))) if(typeof r?.id==='string')add('preset',r.id) } catch {}
 try { for(const r of ids(mcp(ctx))) if(r.configured===true || r.status?.state==='connected')add('mcp',r.name) } catch {}
 return items.slice(0,300)
}
export function validateDependency(a) {
 const v=a.value
 if(!v || typeof v!=='object' || Array.isArray(v) || Object.keys(v).length!==2 || !['mcp','preset'].includes(v.type) || !safeId(v.id) || a.key!==`${v.type}:${v.id}`) throw Error('依赖清单条目无效')
}
export async function checkDependencies(ctx,items) {
 let p,m
 if(items.some(a=>a.value.type==='preset'))try {p=await presets(ctx)}catch{}
 if(items.some(a=>a.value.type==='mcp'))try {m=mcp(ctx)}catch{}
 return items.map(a=>{
  const {id,type}=a.value
  const list=type==='mcp'?m:p
  let status='unknown'
  if(Array.isArray(list)){
   const r=list.find(r=>(type==='mcp'?r.name:r.id)===id)
   status=!r?'missing':type==='mcp'?(r.status?.state==='connected'?'present':'check'):(r.broken?'check':'present')
  }
  return {id:a.key,name:id,type,status}
 })
}
export function modelRoute(ctx, provider) {
 try {
  const rows=read(ctx,'llm')?.listProviders()
  return Array.isArray(rows)?(rows.some(r=>r.id===provider)?'registered':'missing'):'unknown'
 } catch {return 'unknown'}
}
