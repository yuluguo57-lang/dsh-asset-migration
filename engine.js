import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { gunzip } from 'node:zlib'
import { promisify } from 'node:util'
const decompress = promisify(gunzip)
import { encodeContainer, decodeContainer, isV2 } from './container.js'
import { repackSession, encodeSession, sessionDigest } from './sessionlog.js'
import { scanFiles, validateFile } from './files.js'
import { scanVirtual, validateVirtual, applyVirtual } from './virtual.js'
import { validateScheduleAsset, scanSchedules, scheduleWorkspace, mapSchedule, scheduleAdapter, scheduleRow, scheduleDetails, applySchedule } from './schedules.js'
import { scanWorkspaceAssets, validateWorkspaceAsset, workspaceRegistrationRow, applyWorkspaceAsset } from './workspace-registry.js'
import { scanDependencies, validateDependency, checkDependencies, modelRoute } from './dependencies.js'
import { scanProjectInstructions, validateProjectInstructions, stageProjectInstructions } from './project-instructions.js'
import { scanMemory, validateMemory, reconnectGuidance } from './memory.js'
import { listSourceWorkspaces, validateMapping, transformSessionItems, relocateSessionHeader } from './workspace.js'
import { sanitizeBuffer, isTextBuffer, backfillText, retainedPlaceholderCounts } from './privacy.js'
import { scanMemoryDb, snapshotSqlite, defaultMemoryDbPath, withSnapshots, drainSnapshotWarnings } from './memory-db.js'
import { SnapshotStore, defaultBackupRoot, MAX_ITEM } from './backup.js'

export const MAX_ARCHIVE = 128 * 1024 * 1024
// The v2 container stores session logs as decoded JSONL (see ./sessionlog.js),
// so the inflated payload is several times the on-disk size by design.
const MAX_PAYLOAD = 512 * 1024 * 1024
export { MAX_PAYLOAD }
const MAX_FILE = 64 * 1024 * 1024
const MAX_ENTRIES = 12000
const SESSION_ARCHIVE = /^sessions\/[^/]+\/[^/]+\/session\.v\d+\.jsonl\.zstd$/
export const categories = [
 ['plugins','已安装插件','注册表插件的版本和启用状态；本地或非注册表来源须手动重装'],
 ['workspaces','工作区列表','恢复侧栏中的工作区名称和登记；需指定新机上已有的目录，不复制项目内容'],
 ['dependencies','使用依赖清单','仅记录 MCP 服务和 Agent 预设的标识；不复制命令、配置或凭据'],
 ['instructions','工作区指导文件','已登记工作区根目录的 AGENTS.md / CLAUDE.md；只导入为待审阅的文本副本'],
 ['sessions','对话记录','DSH 会话存档；旧工作区路径可能需重新映射'],
 ['attachments','对话附件','本地附件对象；建议与对话一起迁移'],
 ['deliverables','产出文件','已识别且仍存在的产出；不扫描整个工作区'],
 ['skills','自定义 Skill','可识别的本地 Skill；只导入可信备份'],
 ['settings','操作与界面配置','已验证可移植的用户设置'],
 ['models','模型与接口配置','默认模型选择；不迁移接口配置、API Key 或登录态'],
 ['appearance','背景与外观素材','聊天背景和受支持的自定义媒体'],
 ['schedules','自动化任务','迁移未结束的任务定义；恢复后一律暂停，不迁移执行记录'],
 ['memory','长期记忆','仅备份重连线索，不复制记忆库，也不修改目标配置'],
 ['memory-db','记忆数据库（可选）','SQLite 一致快照；默认不恢复，勾选后才会写入目标 DSH'],
]
const warnings = ['备份未加密；对话、Skill、指导文件和其他文件可能含私人内容或你曾手动录入的密钥。请仅在可信设备之间传输。','不会打包独立凭据、登录态、缓存或运行时。Hindsight 需单独连接同一服务。','导入会话前请停止生成中的对话；完成后建议重启 DSH。不同工作区路径下，会话和文件引用可能需要手工对齐。']
const has = (o,k) => Object.hasOwn(o,k)
const hash = b => createHash('sha256').update(b).digest('hex')
const pkg = o => o && typeof o === 'object' && !Array.isArray(o)
const stable = v => JSON.stringify(v, (_,x) => pkg(x) ? Object.fromEntries(Object.entries(x).sort(([a],[b]) => a.localeCompare(b,'en'))) : x)
const idOf = a => `${a.category}:${a.key}`
const keyOf = a => idOf(a).normalize('NFC').toLowerCase()
const absent = async (p) => { try { return await fs.lstat(p) } catch(e) { if(e.code==='ENOENT') return null; throw e } }
function safeSegments(relative) {
 if(typeof relative!=='string' || !relative || relative.length>800 || relative.includes('\\')) throw Error('不安全的相对路径')
 const parts=relative.split('/')
 for(const s of parts) if(!s || s==='.' || s==='..' || /[<>:"|?*\x00-\x1f]/.test(s) || /[. ]$/.test(s) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(s)) throw Error('不安全的文件路径')
 return parts
}
async function safePath(root,relative,create=false) {
 const parts=safeSegments(relative)
 if(!path.isAbsolute(root)) throw Error('无效的资产根目录')
 const parsed=path.parse(root)
 const all=[...root.slice(parsed.root.length).split(path.sep).filter(Boolean),...parts]
 let p=parsed.root
 for(let i=0;i<all.length;i++) {
   p=path.join(p,all[i]); const st=await absent(p)
   if(!st) {
     if(create && i<all.length-1) { await fs.mkdir(p,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e}); const again=await fs.lstat(p); if(!again.isDirectory()||again.isSymbolicLink()) throw Error('拒绝链接路径') }
   } else if(st.isSymbolicLink() || (i<all.length-1 && !st.isDirectory()) || (i===all.length-1 && (!st.isFile()||st.nlink>1))) throw Error('拒绝链接或非普通文件')
 }
 return p
}
function fileEntry(a) {
 if(!pkg(a) || typeof a.key!=='string' || a.key.length>850 || typeof a.label!=='string' || a.label.length>900) throw Error('资产清单无效')
 if(!categories.some(([id])=>id===a.category)) throw Error('未知资产类别')
 if(a.kind==='file') {
  safeSegments(a.relative);
  if(!validateFile({category:a.category,key:a.key,label:a.label,relative:a.relative,root:a.root}))throw Error('资产目标不在可迁移白名单内')
 }
 else if(a.kind==='virtual') {
  if(a.category==='schedules')validateScheduleAsset(a); else if(a.category==='workspaces')validateWorkspaceAsset(a); else if(a.category==='dependencies')validateDependency(a); else if(a.category==='instructions')validateProjectInstructions(a); else validateVirtual(a)
 }
 else throw Error('未知资产类型')
 return a
}
function clean(a) {
 const {kind,category,key,label}=a
 return kind==='file'?{kind,category,key,label,relative:a.relative,root:a.root}:{kind,category,key,label,value:a.value}
}
async function regular(p,limit=MAX_FILE) {
 const b=await absent(p)
 if(!b) return null
 if(!b.isFile()||b.isSymbolicLink()||b.nlink>1||b.size>limit) throw Error('文件不是普通文件，或过大')
 const flags=await import('node:fs').then(x=>x.constants)
 const file=await fs.open(p,flags.O_RDONLY | (process.platform==='win32'?0:flags.O_NOFOLLOW))
 try {
  const st=await file.stat(); const current=await absent(p); if(!st.isFile()||st.nlink>1||st.size>limit||!current?.isFile()||current.isSymbolicLink()||st.size!==b.size||st.mtimeMs!==b.mtimeMs||(process.platform!=='win32'&&(st.ino!==b.ino||st.dev!==b.dev))) throw Error('文件在读取前发生变化')
  const bytes=Buffer.alloc(st.size); let offset=0
  while(offset<bytes.length) { const r=await file.read(bytes,offset,bytes.length-offset,offset); if(!r.bytesRead)throw Error('文件在读取时发生变化'); offset+=r.bytesRead }
  const after=await file.stat(); if(after.size!==st.size||after.mtimeMs!==st.mtimeMs)throw Error('文件在读取时发生变化'); return bytes
 } finally { await file.close() }
}
async function replace(p,bytes,expected) {
 const temp=path.join(path.dirname(p),`.asset-${randomUUID()}.tmp`)
 try {
  await fs.writeFile(temp,bytes,{flag:'wx',mode:0o600})
  const old=await regular(p); if((old===null?null:hash(old))!==expected)throw Error('目标在预检后发生变化，请重新预检')
  if(expected===null) await fs.copyFile(temp,p,(await import('node:fs')).constants.COPYFILE_EXCL)
  else await fs.rename(temp,p)
 } finally { await fs.rm(temp,{force:true}).catch(()=>{}) }
}

export function makeEngine(ctx,roots,{dshVersion='',memoryConfigPath,scheduleSchema,backupRoot,backupEnabled=true}={}) {
 async function findDeliverables() {
  const service=ctx.get?.('sessionQuery') ?? ctx.sessionQuery
  if(!service) return {items:[],notes:['当前 DSH 未提供会话查询接口；无法自动识别工作区产出。']}
  const result=new Map(); const notes=[]
  let records;try {records=await service.listSessions()} catch {return {items:[],notes:['无法读取会话索引；工作区产出未被盘点。']}}
  if(records.length>200)notes.push('只盘点最近 200 条会话中的工作区产出。')
  for(const r of records.slice(0,200)) {
   if(!/^[a-zA-Z0-9_-]{4,150}$/.test(r.header?.id??'')||!r.header?.cwd||!path.isAbsolute(r.header.cwd))continue
   try {
    const s=await service.readSession(r.header.id)
    for(const e of s.events) if(e.type==='deliverables/presented'&&Array.isArray(e.data?.files)) {
     for(const f of e.data.files) {
      if(typeof f.path!=='string'||!path.isAbsolute(f.path))continue
      const original=path.relative(r.header.cwd,f.path).split(path.sep).join('/')
      const segments=safeSegments(original)
      if(segments.some(x=>x.startsWith('.')||/^(node_modules|credentials?|secrets?|private[-_]?keys?)$/i.test(x)))continue
      const relative=`${r.header.id}/${hash(original).slice(0,12)}-${segments.at(-1)}`
      const a={category:'deliverables',root:'deliverables',relative,key:`deliverables-${hash(`deliverables/${relative}`.normalize('NFC')).slice(0,24)}`,label:segments.at(-1),kind:'file',sourceRoot:r.header.cwd,sourceRelative:original}
      try {fileEntry(a); const st=await absent(await safePath(a.sourceRoot,original));if(st?.isFile())result.set(keyOf(a),a)}catch{}
     }
    }
   } catch {notes.push('有会话未能完全读取，部分产出可能未列出。')}
  }
  return {items:[...result.values()],notes:[...new Set(notes)]}
 }
 const sourcePath = a => a.sourceRoot ? safePath(a.sourceRoot,a.sourceRelative) : safePath(roots[a.root],a.relative)
 async function catalog(includeDeliverables=true,includeMemory=true,includeSchedules=true,includeWorkspaces=true,includeDependencies=true,includeInstructions=true,includeMemoryDb=true) {
  const files=await scanFiles(roots,ctx)
  const virtual=await scanVirtual(ctx,roots)
  const found=includeDeliverables?await findDeliverables():{items:[],notes:[]}
  const memory=includeMemory ? await scanMemory(roots,{configPath:memoryConfigPath}) : {items:[],notes:[]};
   const memdb=includeMemoryDb ? await scanMemoryDb(roots) : {items:[],notes:[]};
  const tasks=includeSchedules?await scanSchedules(ctx):{items:[],notes:[]}
   const workspaceAssets=includeWorkspaces||includeInstructions?scanWorkspaceAssets(ctx):[]
   const instructions=includeInstructions?await scanProjectInstructions(workspaceAssets.map(a=>a.value.cwd)):{items:[],notes:[]}
   const items=[], notes=[...found.notes,...memory.notes,...memdb.notes,...tasks.notes,...instructions.notes]; const seen=new Set()
  for(const a of [...files.map(x=>({...x,kind:'file'})),...found.items,...memory.items,...memdb.items,...tasks.items,...(includeWorkspaces?workspaceAssets:[]),...(includeDependencies?await scanDependencies(ctx):[]),...instructions.items.map(x=>({...x,kind:'virtual'})),...virtual.map(x=>({...x,kind:'virtual'}))]) {
   try { fileEntry(a); if(seen.has(keyOf(a)))throw Error('资产标识重复'); seen.add(keyOf(a));
    if(a.kind==='file') { const st=await absent(await sourcePath(a)); if(!st || st.size>MAX_FILE)throw Error('文件不可用或超过单件 64 MiB 限制'); a.bytes=st.size }
    else a.bytes=Buffer.byteLength(stable(a.value));
    items.push(a)
   } catch { notes.push(`跳过不可移植或超限的资产：${a.label}`) }
  }
  // Appearance media is mostly photographs: solid compression cannot shrink it,
  // while only the image referenced by chat-wallpaper.json is actually shown.
  // Flag the one in use so the UI can offer the small-but-faithful choice.
  if(items.some(a=>a.category==='appearance')) {
   const config=items.find(a=>a.category==='appearance'&&a.kind==='file'&&a.relative==='chat-wallpaper.json')
   let active=null
   if(config) try { const cfg=JSON.parse((await regular(await sourcePath(config)))?.toString('utf8')??'{}'); if(typeof cfg.image==='string'&&cfg.image) active=cfg.image.split(/[\\/]/).at(-1) } catch {}
   for(const a of items) if(a.category==='appearance') a.inUse=a.relative==='chat-wallpaper.json'||(!!active&&a.relative===`chat-wallpaper/${active}`)
  }
  return {items,notes}
 }
 const source = () => ({createdAt:new Date().toISOString(),platform:process.platform,profile:path.basename(roots.profile),dshVersion})
 async function inventory() {
  const {items,notes}=await catalog()
  return {categories:categories.map(([id,label,description])=>{ const selected=items.filter(a=>a.category===id); return {id,label,description,count:selected.length,bytes:selected.reduce((sum,a)=>sum+a.bytes,0),unavailable:!selected.length,items:selected.map(a=>({id:idOf(a),label:a.label,bytes:a.bytes,inUse:a.inUse===true}))} }),warnings:[...warnings,...notes.slice(0,30)],maxArchiveBytes:MAX_ARCHIVE}
 }
 async function exportArchive(ids,itemIds,opts={}) {
  return withSnapshots(() => exportArchiveInner(ids,itemIds,opts))
 }
 // Shared by the export packer and the local snapshot writer: both need the
 // same "read each selected asset, sanitise the copy, re-frame sessions" work,
 // and neither may differ from the other or a snapshot would restore to
 // something the export path cannot read.
 async function collectParts(selected, opts={}) {
  const rows=[], notes=[]; let total=0, payloadBytes=0
  for(const a of selected) {
   const row=clean(a)
   if(a.kind==='file') {
    let bytes
    if(a.snapshot==='sqlite') {
     const snap=await snapshotSqlite(defaultMemoryDbPath(roots.home))
     if(!snap){notes.push('记忆数据库一致快照失败：'+a.label);continue}
     try { bytes=await regular(snap.path) } catch(e) { notes.push('记忆数据库快照不可读：'+a.label+'（'+(e.code??e.message)+'）'); continue }
    } else {
     try { bytes=await regular(await sourcePath(a)) } catch(e) { notes.push(`文件发生变化或不可读：${a.label}（${e.code??e.message}）`); continue }
    }
    if(!bytes){notes.push(`文件消失：${a.label}`);continue}
    total+=bytes.length
    let stored=bytes; row.digest=hash(bytes)
     // Additive opt-in: sanitise the IN-PACK copy only; the source is untouched.
     if(opts.sanitize===true && a.category!=='memory-db' && isTextBuffer(bytes)) {
      const sr=sanitizeBuffer(bytes, a.root+'/'+a.relative)
      for(const w of sr.warnings) if(notes.length<30) notes.push(w)
      if(sr.redactions>0){stored=sr.bytes;row.digest=hash(stored);row.sanitized=true;row.redactions=sr.redactions}
     }
    if(a.category==='sessions'&&SESSION_ARCHIVE.test(a.relative)) {
     // Session logs are stored as their decoded JSONL and re-framed on import:
     // the frames are an append-only artefact, and collapsing them before the
     // solid compression step is where most of the size saving comes from.
     const repacked=await repackSession(bytes)
     if(repacked.ok){
      stored=repacked.plaintext
      // The payload carries the decoded JSONL, so two identities are needed:
      // `payloadDigest` verifies the stored bytes, `digest` identifies the file
      // as it is written on disk (the re-framed log).
      row.payloadDigest=repacked.digest; row.digest=hash(repacked.stored); row.encoding='session-jsonl'
     } else notes.push(`会话按原始字节备份：${a.label}（${repacked.reason}）`)
    }
    payloadBytes+=stored.length; rows.push({entry:row,bytes:stored,a})
   } else { total+=a.bytes; payloadBytes+=a.bytes; rows.push({entry:row,a}) }
   if(total>MAX_ARCHIVE)throw Error('本次选择太大，请分批导出')
  }
  return {rows, notes, total, payloadBytes}
 }
 // Selection is shared by export and snapshot: both accept whole categories or
 // individual ids, and both must resolve to the same asset set or a snapshot
 // would capture a different picture than the pack the same click would produce.
 async function selectAssets(ids, itemIds, hint) {
  if(!Array.isArray(ids)||ids.some(x=>!categories.some(([id])=>id===x)) || (itemIds!==undefined&&!Array.isArray(itemIds)))throw Error('无效的'+hint+'选择')
  const picked = a => ids.includes(a.category)||itemIds?.includes(idOf(a));
  const selected=(await catalog(picked({category:'deliverables',key:''}) || itemIds?.some(x=>typeof x==='string'&&x.startsWith('deliverables:')), picked({category:'memory',key:'memory:hindsight-reconnect'}), ids.includes('schedules') || itemIds?.some(x=>typeof x==='string'&&x.startsWith('schedules:')), ids.includes('workspaces') || itemIds?.some(x=>typeof x==='string'&&x.startsWith('workspaces:')), ids.includes('dependencies') || itemIds?.some(x=>typeof x==='string'&&x.startsWith('dependencies:')), ids.includes('instructions') || itemIds?.some(x=>typeof x==='string'&&x.startsWith('instructions:')), ids.includes('memory-db') || itemIds?.some(x=>typeof x==='string'&&x.startsWith('memory-db:')))).items.filter(picked)
  if(!selected.length)throw Error('请至少选择一项'+(hint==='导出'?'可迁移资产':'要备份的资产'))
  return selected
 }
 async function exportArchiveInner(ids,itemIds,opts) {
  const selected=await selectAssets(ids,itemIds,'导出')
  if(selected.length>MAX_ENTRIES||selected.reduce((sum,a)=>sum+a.bytes,0)>MAX_ARCHIVE)throw Error('本次选择太大，请分批导出')
  const {rows,notes,total,payloadBytes}=await collectParts(selected,opts)
  if(payloadBytes>MAX_PAYLOAD)throw Error('本次选择的解包体积超过上限，请分批导出')
  for(const w of drainSnapshotWarnings()) if(notes.length<30) notes.push('记忆数据库快照失败：'+w.error)
  if(!rows.length)throw Error(notes.at(-1)??'所选资产已不可用，请刷新盘点')
  const created=source()
  const entries=rows.map(x=>x.entry)
  const parts=rows.filter(x=>x.bytes).map(({entry,bytes})=>({entry,bytes}))
  const data=await encodeContainer({format:'dsh-asset-migration',version:2,source:created,entries,notices:notes.slice(0,30)},parts)
  if(data.length>MAX_ARCHIVE)throw Error('压缩包超过 128 MiB，请分批导出')
  return {data,filename:`DSH-${created.createdAt.slice(0,10)}.dshpack`,warnings:[...warnings,...notes.slice(0,30)],sourceBytes:total}
 }
 async function unpack(data, onProgress) {
  if(!Buffer.isBuffer(data)||!data.length)throw Error('备份文件为空')
  if(isV2(data))return unpackV2(data, onProgress)
  return unpackLegacy(data)
 }
 async function unpackV2(data, onProgress) {
  const {manifest,payload,manifestEnd}=await decodeContainer(data,MAX_PAYLOAD)
  if(manifest?.format!=='dsh-asset-migration'||manifest.version!==2||!pkg(manifest.source)||!Array.isArray(manifest.entries)||!manifest.entries.length||manifest.entries.length>MAX_ENTRIES)throw Error('不是受支持的 DSH 资产备份')
  // Map every entry to its slice of the payload, then verify sizes and digests.
  const slices=new Map()
  for(const a of manifest.entries) {
   fileEntry(a)
   if(a.kind!=='file')continue
   if(!Number.isSafeInteger(a.offset)||!Number.isSafeInteger(a.length)||a.offset<manifestEnd||a.length<=0||a.offset+a.length>payload.length)throw Error('备份条目定位无效')
   slices.set(a.key,payload.subarray(a.offset,a.offset+a.length))
  }
  const selected=new Set(), paths=new Set(); let bytes=0
  // FIX (host OOM / exit 0xE0000008): the original code ran encodeSession() for
  // every session concurrently via Promise.all. Each encodeSession allocates a
  // zstd compression window (windowLog 27 => 128 MiB); with dozens of sessions
  // this commits several GiB at once and the Electron host is killed with
  // kOomExceptionCode (3758096392). Process entries one at a time so at most a
  // single compression window is live. Verification and digests are unchanged.
  const items=[]; const sanitizeNotes=[]; let unpacked=0; const totalEntries=manifest.entries.length
  for(const a of manifest.entries) {
   if(onProgress && (unpacked % 4 === 0 || unpacked === totalEntries)) onProgress(unpacked, totalEntries)
   unpacked++
   const k=keyOf(a); if(selected.has(k))throw Error('备份有重复资产'); selected.add(k)
   const row=clean(a)
   if(a.kind==='file') {
    const dest=`${a.root}/${a.relative}`.normalize('NFC').toLowerCase(); if(paths.has(dest))throw Error('备份有重复目标路径'); paths.add(dest)
    const stored=slices.get(a.key); if(!stored||typeof a.digest!=='string')throw Error('备份文件无效')
    if(a.encoding==='session-jsonl') {
     if(!SESSION_ARCHIVE.test(a.relative))throw Error('会话编码与文件不匹配')
     if(stored.length>MAX_PAYLOAD)throw Error('会话超出上限')
     if(typeof a.payloadDigest!=='string'||hash(stored)!==a.payloadDigest)throw Error('备份文件校验失败')
     // Re-frame into the append-only log DSH appends to, and prove it decodes.
     let frame
     try { frame=await encodeSession(stored) } catch(e) { throw Error(`会话无法重建（${e.message}）`) }
     row.bytes=frame; row.digest=hash(frame); row.payloadDigest=a.payloadDigest; row.encoding='session-jsonl'
     bytes+=stored.length
    } else {
     if(stored.length>MAX_FILE||hash(stored)!==a.digest)throw Error('备份文件校验失败')
     row.bytes=stored; row.digest=a.digest; bytes+=stored.length
       // Additive: backfill only the two auto-restorable placeholders on the target.
       if(a.sanitized===true) {
        const ext=path.extname(a.relative).toLowerCase()
        const json=['.json','.jsonl','.ndjson'].includes(ext)
        const orig=stored.toString('utf8')
        const bf=backfillText(orig, undefined, undefined, {json})
        // Never let backfill break a structured file: validate before writing.
        let safe=true
        if(bf.backfilled>0 && json) {
         try {
          if(ext==='.json') JSON.parse(bf.text)
          else for(const line of bf.text.split(/\r?\n/)) if(line.trim()) JSON.parse(line)
         } catch(e) { safe=false; if(sanitizeNotes.length<20) sanitizeNotes.push('回填后结构校验失败，保留占位符：'+a.relative) }
        }
        if(bf.backfilled>0 && safe){row.bytes=Buffer.from(bf.text,'utf8');row.digest=hash(row.bytes)}
        for(const [ph,n] of retainedPlaceholderCounts(row.bytes.toString('utf8'))) if(sanitizeNotes.length<20) sanitizeNotes.push(n+' 处占位符无法自动回填（'+ph+'）')
       }
    }
   } else { row.digest=hash(stable(a.value)); bytes+=Buffer.byteLength(stable(a.value)) }
   if(bytes>MAX_PAYLOAD)throw Error('解包后的资产超过上限')
   items.push(row)
  }
  if(onProgress) onProgress(totalEntries, totalEntries)
  const src=Object.fromEntries(['createdAt','platform','profile','dshVersion'].map(k=>[k,typeof manifest.source[k]==='string'?manifest.source[k].slice(0,100):'']))
  const baseNotices=Array.isArray(manifest.notices)?manifest.notices.slice(0,30).filter(x=>typeof x==='string').map(x=>x.slice(0,300)):[]
  return {source:src,items,notices:[...baseNotices,...sanitizeNotes].slice(0,30)}
 }
 async function unpackLegacy(data) {
  const doc=JSON.parse(await decompress(data,{maxOutputLength:MAX_PAYLOAD}))
  if(doc?.format!=='dsh-asset-migration'||doc.version!==1||!pkg(doc.source)||!Array.isArray(doc.entries)||!doc.entries.length||doc.entries.length>MAX_ENTRIES)throw Error('不是受支持的 DSH 资产备份')
  const selected=new Set(); const paths=new Set(); let bytes=0
  const items=doc.entries.map(a=>{
   fileEntry(a); const k=keyOf(a); if(selected.has(k))throw Error('备份有重复资产'); selected.add(k)
   const row=clean(a)
   if(a.kind==='file') {
    const dest=`${a.root}/${a.relative}`.normalize('NFC').toLowerCase(); if(paths.has(dest))throw Error('备份有重复目标路径'); paths.add(dest)
    if(typeof a.data!=='string'||a.data.length>Math.ceil(MAX_FILE/3)*4||typeof a.digest!=='string')throw Error('备份文件无效')
    row.bytes=Buffer.from(a.data,'base64'); if(row.bytes.length>MAX_FILE||row.bytes.toString('base64')!==a.data||hash(row.bytes)!==a.digest)throw Error('备份文件校验失败'); row.digest=a.digest; bytes+=row.bytes.length
   } else { row.digest=hash(stable(a.value)); bytes+=Buffer.byteLength(stable(a.value)) }
   if(bytes>MAX_PAYLOAD)throw Error('解包后的资产超过上限')
   return row
  })
  const src=Object.fromEntries(['createdAt','platform','profile','dshVersion'].map(k=>[k,typeof doc.source[k]==='string'?doc.source[k].slice(0,100):'']))
  return {source:src,items,notices:Array.isArray(doc.notices)?doc.notices.slice(0,30).filter(x=>typeof x==='string').map(x=>x.slice(0,300)):[]}
 }
 async function plan(bundle) {
  const adapter=bundle.items.some(a=>a.category==='schedules')?await scheduleAdapter(ctx,dshVersion,scheduleSchema):null
   const wantsVirtual=bundle.items.some(a=>a.kind==='virtual'&&!['schedules','memory','workspaces','dependencies','instructions'].includes(a.category)); const map=new Map((wantsVirtual?await scanVirtual(ctx,roots):[]).map(a=>[keyOf(a),a]))
  const projectsById=new Map()
   const sessionPath=a=>/^sessions\/([^/]+)\/([^/]+)\//.exec(a.relative??'')
   const record=(project,id)=>{id=id.toLowerCase(); const set=projectsById.get(id)??new Set(); set.add(project.toLowerCase()); projectsById.set(id,set)}
   if(bundle.items.some(sessionPath)) {
    const dir=path.join(roots.home,'sessions')
    const list=p=>fs.readdir(p,{withFileTypes:true}).catch(e=>{if(e.code==='ENOENT')return [];throw e})
    for(const p of await list(dir)) if(p.isDirectory()&&!p.isSymbolicLink()) {
     for(const child of await list(path.join(dir,p.name))) if(child.isDirectory()||child.isSymbolicLink())record(p.name,child.name)
    }
    for(const a of bundle.items) {const m=sessionPath(a); if(m)record(m[1],m[2])}
   }
   const rows=[], registeredTargets=new Set()
  for(const a of bundle.items) {
   const row={a,id:idOf(a),localDigest:null,status:'new'}
   const session=sessionPath(a)
   if(session&&projectsById.get(session[2].toLowerCase())?.size>1) {row.status='blocked';row.reason='同一会话 ID 已出现在不同工作区'}
   else if(a.category==='memory'||a.category==='dependencies') row.status='guidance'
   else if(a.category==='workspaces') Object.assign(row,await workspaceRegistrationRow(ctx,a,registeredTargets))
    else if(a.category==='schedules') Object.assign(row,scheduleRow(adapter,a,dshVersion))
   else if(a.kind==='virtual') { const v=map.get(keyOf(a)); if(v){row.localDigest=hash(stable(v.value));row.localValue=v.value} }
   else {
    try {
     const p=await safePath(roots[a.root],a.relative); const b=await regular(p)
     if(b) {
      row.localBytes=b.length; row.localDigest=hash(b)
      // Session logs also need a content identity: the frame layout on disk is an
      // append-only artefact, so two logs carrying the same records are the same
      // session even when DSH appended different batches. `localDigest` stays the
      // raw byte hash because apply() re-checks it to detect concurrent writes.
      if(a.encoding==='session-jsonl') row.localContentDigest=(await sessionDigest(b))??null
     }
    }
    catch {row.status='blocked'}
   }
   if(row.status!=='blocked'&&row.localDigest) {
    const identity=a.encoding==='session-jsonl'?(a.payloadDigest??a.digest):a.digest
    const local=a.encoding==='session-jsonl'?row.localContentDigest:row.localDigest
    // A session log whose frames cannot be decoded is not provably identical, so
    // it counts as a conflict rather than silently replacing or skipping it.
    row.status=local&&local===identity?'same':'conflict'
   }
   rows.push(row)
  }
  return {rows,adapter}
 }
 const summarize = v => typeof v==='string'?v.slice(0,180):stable(v).slice(0,280)
 const issue=(r,reason=r.reason||'目标位置不可安全写入，已自动跳过',reasonCode=r.reasonCode)=>({id:r.id,label:r.a.label,category:r.a.category,reason,reasonCode})
 async function preview(original, mapping) {
  const workspaces=listSourceWorkspaces(original).workspaces.filter(w=>original.items.some(a=>a.relative?.startsWith(`sessions/${w.id}/`))).map(({itemKeys,...w})=>w)
  const workspaceIndex=new Map(workspaces.map(w=>[w.id,w]));
   for(const a of original.items) {
    if(a.category==='workspaces') {
      let w=workspaceIndex.get(a.key); if(!w){w={id:a.key,label:a.value.cwd,sessionCount:0};workspaces.push(w);workspaceIndex.set(a.key,w)}
      w.label=a.value.cwd; w.registryTitle=a.value.title; continue
     }
     const sw=scheduleWorkspace(a); if(!sw)continue
    if(!workspaceIndex.has(sw.id)){const w={id:sw.id,label:sw.cwd,sessionCount:0,taskCount:0}; workspaces.push(w);workspaceIndex.set(sw.id,w)}
    const w=workspaceIndex.get(sw.id);w.label=sw.cwd;w.taskCount=(w.taskCount??0)+1
   }
   const mappings=validateMapping(mapping??[])
  const known=new Set(workspaces.map(w=>w.id))
  for(const [id,target] of mappings) {
   if(!known.has(id)||!path.isAbsolute(target)||target.length>1000)throw Error('请选择有效的目标工作区绝对路径')
   try { const real=await fs.realpath(target); if(!(await fs.stat(real)).isDirectory())throw Error(); mappings.set(id,real) } catch {throw Error('目标工作区不存在或不是目录：'+target)}
  }
  const items=[], destinations=new Set(), notices=[]; let relocated=0, failed=0, bytes=0
  for(const before of original.items) {
   let item=before.category==='workspaces'?{...before,target:mappings.get(before.key)}:mapSchedule(before,mappings)
   const project=before.kind==='file'&&before.category==='sessions'?/^sessions\/([^/]+)\//.exec(before.relative)?.[1]:null
   if(project&&mappings.has(project)) {
    try {
     const updated=await relocateSessionHeader(before,mappings.get(project))
     item=transformSessionItems({items:[updated]},mappings).items[0]; fileEntry(item)
     if(item.bytes!==before.bytes&&bytes+item.bytes.length>MAX_ARCHIVE)throw Error('重定位数据量超限；请分批迁移')
     if(item.bytes!==before.bytes)bytes+=item.bytes.length
     if(item!==before)relocated++
    } catch(e) { item=before; failed++; if(notices.length<12)notices.push(`会话保留原目录：${before.label}（${e.message}）`) }
   }
   const identity=item.kind==='file'?`${item.root}/${item.relative}`.normalize('NFC').toLowerCase():keyOf(item)
   if(destinations.has(identity))throw Error('工作区映射产生同一个目标文件，请调整映射')
   destinations.add(identity);items.push(item)
  }
  const bundle=mappings.size?{...original,items}:original
  const {rows}=await plan(bundle); const counts={new:0,same:0,conflict:0,blocked:0,guidance:0}; for(const r of rows)counts[r.status]++
  const blocked=rows.filter(r=>r.status==='blocked').map(r=>issue(r))
  const availableSessions=new Set(rows.filter(r=>['new','same'].includes(r.status)).map(r=>/^sessions\/[^/]+\/([^/]+)\//.exec(r.a.relative??'')?.[1]).filter(Boolean))
   const schedules=[]
   for(const r of rows)if(r.a.category==='schedules')schedules.push(await scheduleDetails(r.a,r,ctx,availableSessions))
   const dependencies=await checkDependencies(ctx,bundle.items.filter(a=>a.category==='dependencies'))
   const models=bundle.items.filter(a=>a.category==='models').map(a=>({provider:a.value.provider,model:a.value.model,status:modelRoute(ctx,a.value.provider)}))
   const instructions=bundle.items.filter(a=>a.category==='instructions').map(a=>({id:idOf(a),filename:a.value.filename,source:a.value.sourceCwd}))
   return {rows,bundle,public:{source:bundle.source,memoryDb:rows.filter(r=>r.a.category==='memory-db').map(r=>({id:r.id,label:r.a.label,status:r.status})),hasPluginChanges:rows.some(r=>r.a.category==='plugins'&&r.status==='conflict'),workspaces,dependencies,models,instructions,blocked,registrations:rows.filter(r=>r.a.category==='workspaces').map(r=>({id:r.id,title:r.a.value.title,target:r.workspaceTarget,status:r.status,reason:r.reason})),schedules,relocated,failed,mapping:Object.fromEntries(mappings),counts,guidance:rows.filter(r=>r.a.category==='memory').flatMap(r=>reconnectGuidance(r.a)),conflicts:rows.filter(r=>r.status==='conflict').map(r=>({id:r.id,category:r.a.category,label:r.a.label,local:r.a.kind==='virtual'?summarize(r.localValue):`${r.localBytes} B · ${r.localDigest.slice(0,12)}`,incoming:r.a.kind==='virtual'?summarize(r.a.value):`${r.a.bytes.length} B · ${r.a.digest.slice(0,12)}`})),warnings:[...warnings,...(bundle.source.dshVersion&&dshVersion&&bundle.source.dshVersion!==dshVersion?[`源 DSH ${bundle.source.dshVersion}，目标 DSH ${dshVersion}；请优先在相同版本恢复，插件仍由目标 DSH 检查兼容性。`]:[]),...(bundle.notices??[]),...notices,...rows.filter(r=>r.status==='blocked').slice(0,20).map(r=>`目标不可安全写入：${r.a.label}`)]}}
 }
 /**
  * Undo safety net: capture what is about to be overwritten.
  *
  * Every backup tool surveyed (restic, Time Machine, OneDrive, Google Drive)
  * asks the user to take their own backup before a restore, or simply
  * overwrites in place. That leaves the sharpest edge of the whole feature
  * unprotected: the moment a user is most likely to regret a click is the
  * moment nobody is watching. Because this plugin owns the write path, it can
  * capture the replaced state itself and hand back the snapshot id, which
  * turns "recoverable mistake" into one extra click.
  *
  * Failure here must never block the operation being protected: a full disk or
  * a disabled backup feature degrades to the previous behaviour with a warning.
  */
 async function captureBefore(work, includeDb, notes, opts={}) {
  if(!backupEnabled) return null
  if(opts.safetySnapshot===false) return null
  const items=[]
  for(const r of work) {
   const a=r.a
   // Only rows whose local content will actually be replaced are interesting.
   if(!r.localDigest||a.category==='memory-db'&&includeDb!==true) continue
   if(a.kind==='file') {
    let bytes
    // The live memory DB has a WAL, so a plain byte copy could capture a torn
    // state. Reuse the export path's VACUUM INTO snapshot so the undo point is
    // something a later restore can actually open.
    if(a.category==='memory-db') {
     const snap=await snapshotSqlite(defaultMemoryDbPath(roots.home))
     if(!snap) continue
     try { bytes=await regular(snap.path) } catch { continue }
     items.push({id:idOf(a),category:a.category,kind:'file',label:a.label,root:a.root,relative:a.relative,bytes})
     continue
    }
    // Read the local file, not the incoming one: the point is to keep what is
    // on disk right now. sourcePath() also covers assets whose live location is
    // named by sourceRoot/sourceRelative instead of root/relative. A row that
    // changed since the preflight is skipped, and apply() rejects it a moment
    // later anyway.
    try { bytes=await regular(await sourcePath(a)) } catch { continue }
    if(!bytes||hash(bytes)!==r.localDigest) continue
    items.push({id:idOf(a),category:a.category,kind:'file',label:a.label,root:a.root,relative:a.relative,bytes})
   } else if(r.localValue!==undefined) {
    items.push({id:idOf(a),category:a.category,kind:'virtual',label:a.label,value:r.localValue})
   }
  }
  if(!items.length) return null
  try {
   const made=await withSnapshots(async () => {
    const s=snapshots(); await s.open()
    // Unpinned on purpose: a safety snapshot is retention-eligible like any
    // other, so an undo point cannot quietly accumulate forever.
    return s.createSnapshot({ label:typeof opts.safetyLabel==='string'?opts.safetyLabel:'恢复前自动安全快照', source:SNAPSHOT_SOURCE(), items })
   })
   return {id:made.id, items:made.items, bytes:made.bytes}
  } catch(e) {
   notes.push('恢复前自动安全快照未能创建：'+(e?.message||e))
   return null
  }
 }

 async function apply(bundle,previous,choices,allowPlugins,onProgress,opts={}) {
  if(!pkg(choices)||typeof allowPlugins!=='boolean')throw Error('请先确认导入选项')
  const {rows:now,adapter}=await plan(bundle); if(now.some((r,i)=>r.localDigest!==previous[i]?.localDigest||r.status!==previous[i]?.status||r.workspaceTarget!==previous[i]?.workspaceTarget))throw Error('目标状态已变化，请重新预检')
  for(const r of now) if(r.status==='conflict'&&has(choices,r.id)&&!['local','incoming'].includes(choices[r.id]))throw Error('无效的冲突选项')
  const work=now.filter(r=>r.status==='new'||r.status==='conflict'&&has(choices,r.id)&&choices[r.id]==='incoming'); let skipped=now.length-work.length, applied=0, restartRequired=false, pausedSchedules=0; const notes=[], issues=now.filter(r=>r.status==='blocked').map(r=>issue(r)); const reject=(r,why,code)=>{skipped++;issues.push(issue(r,why,code))}
  const written=[]; const recovery=`migration-recovery/${randomUUID()}`; let appliedDone=0; const appliedTotal=work.length
  const tick=()=>{ appliedDone++; if(onProgress && (appliedDone % 2 === 0 || appliedDone === appliedTotal)) onProgress(appliedDone, appliedTotal) }
  // Capture before writing, so the undo point reflects the state the user
  // actually decided to replace. Runs inside the same serialized queue as the
  // write it protects, so no other snapshot can interleave.
  const safety=await captureBefore(work, opts.includeDb, notes, opts)
  try {
   for(const r of work.filter(x=>x.a.kind==='file')) {
    const a=r.a
     if(a.category==='memory-db' && opts.includeDb!==true){reject(r,'记忆数据库默认不恢复；勾选「连记忆数据库一起恢复」才会写入','db-not-included');continue}
     const p=await safePath(roots[a.root],a.relative,true); const old=await regular(p)
    if((old===null?null:hash(old))!==r.localDigest)throw Error('目标在预检后发生变化，请重新预检')
    if(old!==null){const ticket=await safePath(roots.home,`${recovery}/${a.root}/${a.relative}`,true);await fs.writeFile(ticket,old,{flag:'wx',mode:0o600})}
    await replace(p,a.bytes,r.localDigest); written.push({p,old,digest:a.digest}); applied++; restartRequired=true; tick()
   }
  } catch(e) {
   let failed=0
   for(const x of written.reverse())try { if(x.old) await replace(x.p,x.old,x.digest); else {const current=await regular(x.p);if(current&&hash(current)===x.digest)await fs.unlink(x.p); else if(current)failed++} } catch {failed++}
   if(failed)throw Error(`文件导入未完成且 ${failed} 项自动回退失败；可在 DSH 数据目录 ${recovery} 检查原件。`)
   throw e
  }
  for(const r of work.filter(x=>x.a.category==='workspaces').reverse()) {
    try {const result=await applyWorkspaceAsset(ctx,r.a,r.workspaceTarget); if(result.applied)applied++; else reject(r,result.warning)}
    catch {reject(r,'未能恢复工作区登记')}
    tick()
   }
   for(const row of work.filter(x=>x.a.kind==='virtual'&&x.a.category!=='workspaces').sort((a,b)=>Number(b.a.category==='plugins')-Number(a.a.category==='plugins'))) {
    tick()
    const {a}=row
    if(a.category==='plugins'&&!allowPlugins&&row.status!=='new'){reject(row,'未允许修改已安装插件','plugin-permission');continue}
    if(a.category==='models'&&modelRoute(ctx,a.value.provider)!=='registered'){reject(row,'模型供应商未注册，保留本机默认模型。','model-provider');continue}
    try {const r=a.category==='instructions'?await stageProjectInstructions(roots.home,a):a.category==='schedules'?await applySchedule(ctx,adapter,a):await applyVirtual(ctx,a,{allowPlugins:allowPlugins||a.category==='plugins'&&row.status==='new'}); if(r.applied&&a.category==='schedules')pausedSchedules++; if(r.applied)applied++; else reject(row,r.warning,r.reasonCode); if(r.applied&&r.warning)notes.push(`${a.label}：${r.warning}`); restartRequired ||= !!r.restartRequired }
   catch(e) {const detail=e&&typeof e==='object'?(e.code||e.message):String(e); reject(row,`目标 DSH 未能写入这项资产${detail?`：${String(detail).slice(0,200)}`:''}`)}
  }
  if(onProgress) onProgress(appliedTotal, appliedTotal)
  const dependencies=await checkDependencies(ctx,bundle.items.filter(a=>a.category==='dependencies'))
   const models=bundle.items.filter(a=>a.category==='models').map(a=>({provider:a.value.provider,model:a.value.model,status:modelRoute(ctx,a.value.provider)}))
   return {applied,skipped,issues,pausedSchedules,dependencies,models,warnings:notes,restartRequired,...(written.some(x=>x.old!==null)?{rollbackId:recovery}:{}),...(safety?{safetySnapshot:safety}:{})}
 }

 // -------------------------------------------------------------------------
 // Local snapshots
 // -------------------------------------------------------------------------
 // The export path moves assets between machines; this section keeps a local
 // chain of point-in-time copies that a restore can walk backwards through.
 // It deliberately reuses collectParts(), unpack()'s bundle shape, preview()
 // and apply(), so a restore goes through exactly the same preflight, conflict
 // and rollback machinery as an imported `.dshpack` — one code path, one set
 // of guarantees.
 let store = null
 function snapshots() {
  if(!backupEnabled) throw Error('本设备已关闭本地快照功能')
  if(!store) store = new SnapshotStore(backupRoot ?? defaultBackupRoot(roots.home), { now: ctx.now })
  return store
 }
 const SNAPSHOT_SOURCE = () => ({...source(), profile: path.basename(roots.profile)})

 async function snapshotList() {
  const s = snapshots(); await s.open()
  const info = await s.describe()
  // The picker reuses the export inventory verbatim, so the same asset names,
  // byte counts and "in use" flags drive both flows.
  const inv = await inventory()
  return {
   ...info,
   categories: inv.categories,
   enabled: true,
   warnings: [...warnings, ...(inv.warnings ?? [])],
   policy: { last: 7, daily: 7, weekly: 5, monthly: 12 },
   maxItemBytes: MAX_ITEM,
   inspect: { chunker: info.chunker, encrypted: false, remote: false },
  }
 }

 /**
  * Write one snapshot of the selected assets.
  *
  * Selection works exactly like export: whole categories or individual ids.
  * Nothing is written when the selection resolves to nothing, so an empty
  * category set cannot create an empty history entry.
  */
 async function snapshotCreate({ categories: ids = [], itemIds, label = '', sanitize = false } = {}) {
  const selected = await selectAssets(ids, itemIds, '快照')
  const {rows,notes,total,payloadBytes} = await collectParts(selected, { sanitize })
  if(payloadBytes > MAX_PAYLOAD) throw Error('本次快照的解包体积超过上限，请分次备份')
  if(!rows.length) throw Error(notes.at(-1) ?? '所选资产已不可用，请刷新盘点')
  const result = await withSnapshots(async () => {
   const s = snapshots(); await s.open()
   return s.createSnapshot({
    label,
    source: SNAPSHOT_SOURCE(),
    items: rows.map(({entry,bytes}) => ({...entry, ...(bytes ? { bytes } : {})})),
   })
  })
  for(const w of drainSnapshotWarnings()) if(notes.length<30) notes.push('记忆数据库快照失败：'+w.error)
  return {
   ...result,
   sourceBytes: total,
   ratio: result.bytes ? result.written / result.bytes : 0,
   warnings: [...warnings, ...notes.slice(0,30)],
  }
 }

 /** Turn one stored snapshot into the same bundle shape `unpack()` returns. */
 async function snapshotBundle(id) {
  const bundle = await snapshots().materialize(id)
  for(const item of bundle.items) {
   if(item.encoding !== 'session-jsonl') continue
   // Snapshots keep session logs as decoded JSONL (that is what dedups across
   // appends); the on-disk format is an append-only container, so re-frame it
   // exactly as the import path does.
   const frame = await encodeSession(item.bytes)
   item.bytes = frame
   item.digest = hash(frame)
  }
  return bundle
 }

 /** Read-only preflight of a restore, before anything is written. */
 async function snapshotPreview(id, mapping) {
  const bundle = await snapshotBundle(id)
  const p = await preview(bundle, mapping)
  return {...p, snapshot: bundle.snapshot}
 }

 /** Restore a snapshot through the ordinary preview/apply pipeline. */
 async function snapshotRestore(id, mapping, choices, allowPlugins, onProgress, opts) {
  const bundle = await snapshotBundle(id)
  const p = await preview(bundle, mapping)
  if(!p.rows.some(r=>r.status==='new' || (r.status==='conflict' && has(choices??{}, r.id) && choices[r.id]==='incoming'))) {
   throw Error('这个快照没有可写入本机的内容')
  }
  const r = await apply(p.bundle, p.rows, choices, allowPlugins === true, onProgress, opts)
  return {...r, snapshot: bundle.snapshot}
 }

 /**
  * Structure is cheap and catches a half-written or mismatched index; only the
  * data pass can catch silent corruption, so it is opt-in rather than forced —
  * a full read costs about as much as writing the snapshot did.
  */
 async function snapshotVerify(id,{deep=false}={}) {
  const s = snapshots(); await s.open()
  const result = await s.verify(id, deep?{readData:true,samplePercent:100}:{readData:false})
  return {...result, id, deep: deep===true}
 }

 async function snapshotPrune(policy, dryRun) {
  const s = snapshots(); await s.open()
  return s.prune({ ...(policy??{}), dryRun: dryRun !== false })
 }

 /**
  * Rename or pin one snapshot. Pinning is a retention decision, so it is
  * deliberately separate from the label: a note is just a note.
  */
 async function snapshotUpdate(id, { label, pinned } = {}) {
  if(label!==undefined && typeof label!=='string') throw Error('快照备注必须是文本')
  if(pinned!==undefined && typeof pinned!=='boolean') throw Error('固定标记必须是布尔值')
  const s = snapshots(); await s.open()
  return s.update(id, { label, pinned })
 }

 async function snapshotDelete(id) { return snapshots().remove(id) }

 async function snapshotCollect() {
  const s = snapshots(); await s.open()
  return s.collect({ dryRun: false })
 }

 return {inventory,exportArchive,unpack,preview,apply,
  snapshotList,snapshotCreate,snapshotPreview,snapshotRestore,snapshotVerify,snapshotPrune,snapshotUpdate,snapshotDelete,snapshotCollect}
}
