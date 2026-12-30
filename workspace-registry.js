import * as fs from 'node:fs/promises'
import path from 'node:path'
import { projectKey } from './workspace.js'

const validCwd = cwd => typeof cwd === 'string' && cwd.length <= 800 && !/[\x00-\x1f]/.test(cwd) && (path.posix.isAbsolute(cwd) || /^[A-Za-z]:[\\/]/.test(cwd))
const validTitle = title => typeof title === 'string' && !!title.trim() && title.length <= 200 && !/[\x00-\x1f]/.test(title)
const registry = ctx => ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
const normalizedTarget = p => process.platform === 'win32' ? p.toLowerCase() : p

export function validateWorkspaceAsset(a) {
 const v=a.value
 if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length !== 2 || !Object.hasOwn(v,'cwd') || !Object.hasOwn(v,'title') || !validCwd(v.cwd) || !validTitle(v.title) || a.key !== projectKey(v.cwd)) throw Error('工作区登记条目无效')
}

/**
 * Resolve a workspace's main directory across DSH versions: 0.4+ keeps it in
 * the workspace's default environment; older registries carried `w.path`.
 */
export function workspaceDirectory(service, w) {
 if (!w || typeof w !== 'object') return undefined
 try {
  const env = service?.environments
  if (typeof w.defaultEnvironmentId === 'string' && typeof env?.mainDirectory === 'function') {
   const dir = env.mainDirectory(w.defaultEnvironmentId)
   if (validCwd(dir)) return dir
  }
 } catch {}
 return validCwd(w.path) ? w.path : undefined
}

export function scanWorkspaceAssets(ctx) {
 try {
  const service=registry(ctx)
  const items=[], seen=new Set()
  for (const w of service?.list() ?? []) {
   const cwd=workspaceDirectory(service,w)
   if (!cwd || !validTitle(w.title)) continue
   const key=projectKey(cwd), identity=key.toLowerCase()
   if (seen.has(identity)) continue
   seen.add(identity)
   items.push({kind:'virtual',category:'workspaces',key,label:w.title,value:{cwd,title:w.title}})
  }
  return items
 } catch { return [] }
}

export async function workspaceRegistrationRow(ctx,a,targets) {
 const service=registry(ctx)
 if (typeof service?.resolveByPath !== 'function' || typeof service?.create !== 'function') return {status:'blocked',reason:'目标 DSH 不支持工作区登记'}
 if (!a.target) return {status:'blocked',reason:'请先明确填写目标工作区路径（即使路径相同）'}
 try {
  const canonical=await fs.realpath(a.target)
  if (!(await fs.stat(canonical)).isDirectory()) throw Error()
  const identity=normalizedTarget(canonical)
  if (targets.has(identity)) return {status:'blocked',reason:'多个登记指向同一目标目录'}
  targets.add(identity)
  const local=await service.resolveByPath(canonical)
  return local ? {status:'same',workspaceTarget:canonical,reason:'已登记，保留本机名称和顺序'} : {status:'new',workspaceTarget:canonical}
 } catch { return {status:'blocked',reason:'目录无法访问或无法检查登记状态'} }
}

export async function applyWorkspaceAsset(ctx,a,expected) {
 const check=await workspaceRegistrationRow(ctx,a,new Set())
 if (check.status!=='new' || check.workspaceTarget!==expected) return {applied:false,warning:'目标目录或登记状态已改变，请重新预检'}
 // create only registers an existing directory; it neither overwrites a title nor creates the directory.
 await registry(ctx).create(expected,a.value.title)
 return {applied:true}
}
