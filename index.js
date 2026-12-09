import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { SCHEDULE_RUNTIME } from './schedules.js'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { makeEngine, MAX_ARCHIVE } from './engine.js'
import { defaultBackupRoot } from './backup.js'

// Only always-present services are declared statically. Cordis marks a fiber
// pending when any injected service is missing, so optional services are read
// lazily via ctx.get() below instead of listed here.
export const inject = ['connection', 'pluginManager']
const ROUTE = '/api/asset-migration'
const CHUNK = 1024 * 1024
const TTL = 20 * 60 * 1000
const LIMIT = 2
const failure = message => ({ ok: false, error: { code: 'asset-migration/error', message, details: {} } })

export function createHandler(engine) {
 const jobs = new Map(); let closed = false; let tail = Promise.resolve()
 // Shared progress snapshot. The read-only `progress` action bypasses the
 // serialization queue, so the UI can poll it while a long upload/unpack/apply
 // is in flight instead of being rejected by the old global `busy` flag.
 const progress = { phase: 'idle', label: '', done: 0, total: 0, ts: Date.now() }
 const report = (phase, done, total, label) => {
   progress.phase = phase; progress.label = label || ''
   progress.done = Number.isFinite(done) ? done : 0
   progress.total = Number.isFinite(total) ? total : 0
   progress.ts = Date.now()
 }
 const dispose = () => { closed = true; jobs.clear() }
 const sweep = () => { const t = Date.now(); for (const [id, j] of jobs) if (!j.running && t - j.time > TTL) jobs.delete(id) }
 const add = job => { if (closed) throw Error('插件正在卸载'); if (jobs.size >= LIMIT) throw Error('请先完成或取消其他备份操作'); const id = randomUUID(); jobs.set(id, { ...job, time: Date.now() }); return id }
 async function dispatch(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw Error('无效请求')
  sweep()
  if (p.action === 'inventory') return engine.inventory()
  // --- local snapshots ----------------------------------------------------
  // Listing and verifying are read-only, so they are serviced normally; the
  // three actions that write or overwrite go through the same queue as import
  // so a restore can never interleave with an export.
  if (p.action === 'snapshots') return engine.snapshotList()
  if (p.action === 'snapshotVerify') { if (typeof p.id !== 'string') throw Error('缺少快照标识'); return engine.snapshotVerify(p.id, { deep: p.deep === true }) }
  if (p.action === 'snapshotCreate') {
   if (jobs.size >= LIMIT) throw Error('请先完成或取消其他备份操作')
   report('snapshot', 0, 0, '正在写入本地快照')
   try { return await engine.snapshotCreate({ categories: p.categories, itemIds: p.itemIds, label: p.label, sanitize: p.sanitize === true }) }
   finally { report('idle', 0, 0, '') }
  }
  if (p.action === 'snapshotPreview') { if (typeof p.id !== 'string') throw Error('缺少快照标识'); return engine.snapshotPreview(p.id, p.mapping) }
  if (p.action === 'snapshotPrune') return engine.snapshotPrune(p.policy, p.dryRun !== false)
  if (p.action === 'snapshotUpdate') {
   if (typeof p.id !== 'string') throw Error('缺少快照标识')
   return engine.snapshotUpdate(p.id, { label: p.label, pinned: p.pinned })
  }
  if (p.action === 'snapshotDelete') { if (typeof p.id !== 'string') throw Error('缺少快照标识'); return engine.snapshotDelete(p.id) }
  if (p.action === 'snapshotCollect') return engine.snapshotCollect()
  if (p.action === 'snapshotRestore') {
   if (typeof p.id !== 'string') throw Error('缺少快照标识')
   // A restore overwrites live files, so it needs an explicit go-ahead like an
   // import. There is deliberately no `trust` flag here: the snapshot was
   // written on this machine, so the only open question is "do it now".
   if (p.confirm !== true) throw Error('请确认要恢复这个快照')
   report('apply', 0, 0, '正在恢复快照')
   try { return await engine.snapshotRestore(p.id, p.mapping, p.choices, p.allowPlugins === true, (done, total) => report('apply', done, total, '正在恢复快照'), { includeDb: p.includeDb === true }) }
   finally { report('idle', 0, 0, '') }
  }
  if (p.action === 'begin') {
   if (!Number.isSafeInteger(p.size) || p.size <= 0 || p.size > MAX_ARCHIVE) throw Error('备份大小必须在 1 字节至 128 MiB 之间')
   return { token: add({ type: 'import', size: p.size, offset: 0, chunks: [] }) }
  }
  if (p.action === 'export') {
   if (jobs.size >= LIMIT) throw Error('请先完成或取消其他备份操作')
   const x = await engine.exportArchive(p.categories, p.itemIds, { sanitize: p.sanitize === true }); const token = add({ type: 'export', data: x.data })
   return { token, size: x.data.length, sourceBytes: x.sourceBytes, filename: x.filename, warnings: x.warnings }
  }
  const j = jobs.get(p.token)
  if (!j) throw Error('备份操作不存在或已过期，请重试')
  j.time = Date.now()
  if (p.action === 'discard') { jobs.delete(p.token); report('idle', 0, 0, ''); return {} }
  if (p.action === 'read' && j.type === 'export') {
   if (!Number.isSafeInteger(p.offset) || p.offset < 0 || p.offset >= j.data.length) throw Error('下载位置无效')
   const end = Math.min(j.data.length, p.offset + CHUNK)
   report('download', end, j.data.length, '')
   return { data: j.data.subarray(p.offset, end).toString('base64'), nextOffset: end }
  }
  if (p.action === 'upload' && j.type === 'import' && !j.bundle) {
   if (j.offset !== p.offset || typeof p.data !== 'string' || p.data.length > Math.ceil(CHUNK / 3) * 4) throw Error('上传片段位置或大小无效')
   const b = Buffer.from(p.data, 'base64'); if (!b.length || b.length > CHUNK || b.toString('base64') !== p.data || j.offset + b.length > j.size) throw Error('上传片段无效')
   j.offset += b.length; j.chunks.push(b); report('upload', j.offset, j.size, '')
   return { nextOffset: j.offset }
  }
  if (p.action === 'preview' && j.type === 'import' && j.offset === j.size) {
   if (!j.bundle) { report('unpack', 0, 0, '正在解包备份'); j.bundle = await engine.unpack(Buffer.concat(j.chunks, j.size), (done, total) => report('unpack', done, total, '正在解包备份')); j.chunks = [] }
   j.rows = null; j.previewId = null
   report('preview', 0, 0, '正在预检导入方案')
   const r = await engine.preview(j.bundle, p.mapping)
   j.rows = r.rows; j.plannedBundle = r.bundle ?? j.bundle; j.previewId = randomUUID()
   report('idle', 0, 0, '')
   return { token: p.token, previewId: j.previewId, ...r.public }
  }
  if (p.action === 'apply' && j.type === 'import' && j.rows) {
   if (p.previewId !== j.previewId) throw Error('预检已更新，请重新检查导入方案')
   if (p.trust !== true) throw Error('请确认备份来源可信')
   j.running = true
   try { const r = await engine.apply(j.plannedBundle, j.rows, p.choices, p.allowPlugins, (done, total) => report('apply', done, total, '正在导入资产'), { includeDb: p.includeDb === true }); jobs.delete(p.token); report('idle', 0, 0, ''); return r } finally { j.running = false }
  }
  throw Error('备份操作顺序不正确')
 }
 const run = async p => {
  try { return { ok: true, value: await dispatch(p) } }
  catch (e) { return failure(e instanceof Error ? e.message : '迁移操作未能完成') }
 }
 // Read-only `progress` bypasses the queue so the UI can poll while a long
 // operation runs; every other action serializes onto `tail` instead of being
 // rejected, eliminating the false "迁移操作正在执行" error.
 const handle = p => {
  if (closed) return Promise.resolve(failure('插件正在卸载'))
  if (!p || typeof p !== 'object' || Array.isArray(p)) return run(p)
  if (p.action === 'progress') return Promise.resolve({ ok: true, value: { ...progress, stalled: Date.now() - progress.ts > 60000 } })
  const result = tail.then(() => run(p)); tail = result.catch(() => {}); return result
 }
 // Exact fetch route on the shared /api channel. The Gateway owns the single
 // intercept('/api') slot, so a fetch route is the supported extension point.
 const fetch = async request => {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
  if (request.headers.get('sec-fetch-site') === 'cross-site') return new Response(null, { status: 403 })
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return new Response(null, { status: 415 })
  let payload
  try {
   const text = await request.text()
   if (text.length > 4 * 1024 * 1024) return new Response(null, { status: 413 })
   payload = JSON.parse(text)
  } catch {
   return Response.json(failure('请求体不是有效 JSON'), { status: 400 })
  }
  const result = await handle(payload)
  return Response.json(result)
 }
 return { dispose, handle, fetch }
}

export async function apply(ctx) {
 const home = path.resolve(process.env.DSH_HOME || path.join(homedir(), '.dsh'))
 const profile = path.resolve(process.env.DSH_PROFILE_DIR || path.join(home, 'profiles', process.env.DSH_PROFILE || 'desktop'))
 const roots = { home, profile, agents: path.join(homedir(), '.agents'), deliverables: path.join(home, 'migration-deliverables') }
 // The sandbox only permits property access to declared services; ctx.get()
 // may look up any present service without declaring it. Resolve optional
 // services lazily so a missing provider cannot park this plugin.
 const optional = name => { try { return ctx.get?.(name) } catch { return undefined } }
 const engineCtx = {
  get: optional,
  pluginManager: ctx.pluginManager,
  get settings() { return optional('settings') },
  get agentDefaultModel() { return optional('agentDefaultModel') },
  emit: name=>ctx.emit(name),
   get sessionQuery() { return optional('sessionQuery') },
 }
 const installCandidates = [process.env.DSH_INSTALL_DIR,
  path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')].filter(Boolean)
 let dshVersion = '', installDir
 for (const candidate of installCandidates) try {
  const manifest = JSON.parse(readFileSync(path.join(candidate, 'package.json'), 'utf8'))
  if (manifest.name !== '@deepseek-ai/dsh' || typeof manifest.version !== 'string') continue
  dshVersion = manifest.version; installDir = candidate; break
 } catch {}
 let scheduleSchema
 if(dshVersion===SCHEDULE_RUNTIME) try {
  const file=path.join(path.dirname(installDir),'dsh-schedule','lib','index.js')
  scheduleSchema=(await import(pathToFileURL(file).href)).scheduleDomain?.tables?.tasks?.valueSchema
 } catch {}
 // Snapshots live outside `$DSH_HOME` on purpose: reinstalling or resetting DSH
 // is exactly the event they have to survive. `DSH_MIGRATION_BACKUP_DIR`
 // relocates them without touching code, and `dsh-asset-migration.json` can
 // switch the whole feature off for people who only want the pack/unpack path.
 const backupRoot = defaultBackupRoot(home)
 let backupEnabled = true
 try {
  const doc = JSON.parse(readFileSync(path.join(home, 'dsh-asset-migration.json'), 'utf8'))
  if (doc && doc.snapshots === false) backupEnabled = false
 } catch {}
  const handler = createHandler(makeEngine(engineCtx, roots, { dshVersion,scheduleSchema,backupRoot,backupEnabled }))
 ctx.effect(() => {
  const unregister = ctx.connection.fetch.register({
   path: ROUTE,
   methods: ['POST'],
   requestBody: 'buffered',
   fetch: handler.fetch,
  })
  return async () => { handler.dispose(); await unregister() }
 }, 'dsh-asset-migration: fetch route')
}
