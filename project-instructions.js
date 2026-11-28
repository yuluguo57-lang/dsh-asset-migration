import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import path from 'node:path'
import { projectKey, validateMapping } from './workspace.js'

// DSH 0.2.2-rc.5 @deepseek-ai/dsh-agent-instructions loads these default
// base candidates verbatim as durable agent context. Never restore files to a
// loader-visible filename or workspace; stage ONLY inert, reviewable copies.
const names = ['AGENTS.md', 'CLAUDE.md']
const hash = value => createHash('sha256').update(value).digest('hex')
const MAX_BYTES = 128 * 1024
const MAX_WORKSPACES = 100
const NOFOLLOW = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const category = 'instructions'
const stat = p => lstat(p).catch(e => { if (e.code !== 'ENOENT') throw e; return null })

function portableCwd(cwd) {
  return typeof cwd === 'string' && cwd.length <= 1024 && !/[\x00-\x1f\x7f]/.test(cwd)
    && /^(?:[A-Za-z]:[\\/]|\/(?!\/))/.test(cwd) && !cwd.split(/[\\/]/).some(x => x === '.' || x === '..')
    && !/^[A-Za-z]:[\\/]$|^\/$/.test(cwd)
}

function identity(cwd, name) {
  return `instructions-${hash(JSON.stringify([cwd, name])).slice(0, 24)}`
}

export function validateProjectInstructions(item) {
  const v = item?.value
  if (item?.category !== category || !v || Object.getPrototypeOf(v) !== Object.prototype
      || Object.keys(v).sort().join(',') !== 'content,filename,sourceCwd'
      || !portableCwd(v.sourceCwd) || !names.includes(v.filename)
      || item.key !== identity(v.sourceCwd, v.filename) || typeof v.content !== 'string'
      || !v.content.trim() || v.content.includes('\0') || Buffer.byteLength(v.content) > MAX_BYTES
      || decoder.decode(Buffer.from(v.content, 'utf8')) !== v.content) {
    throw Error('工作区指导文件条目无效或超出大小限制')
  }
  return v
}

async function directory(p) {
  if (!path.isAbsolute(p) || !portableCwd(p)) throw Error('无效的本机目录')
  const absolute = path.resolve(p)
  const { root } = path.parse(absolute)
  let current = root
  for (const part of absolute.slice(root.length).split(path.sep)) {
    current = path.join(current, part)
    const s = await lstat(current)
    if (s.isSymbolicLink() || !s.isDirectory()) throw Error('禁止访问链接或非目录')
  }
  return absolute
}

async function readPlain(p) {
  const st = await stat(p)
  if (!st) return null
  if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1 || st.size > MAX_BYTES) throw Error('不安全的文件或超出大小限制')
  const handle = await open(p, constants.O_RDONLY | NOFOLLOW)
  try {
    const opened = await handle.stat()
    const initialized = await lstat(p)
    if (!opened.isFile() || opened.nlink > 1 || initialized.isSymbolicLink() || opened.size !== st.size
      || opened.mtimeMs !== st.mtimeMs || (process.platform !== 'win32' && (opened.ino !== st.ino || opened.dev !== st.dev))) throw Error('文件已变化')
    const output = Buffer.alloc(opened.size)
    let at = 0
    while (at < output.length) {
      const result = await handle.read(output, at, output.length - at, at)
      if (!result.bytesRead) throw Error('文件已变化')
      at += result.bytesRead
    }
    const after = await handle.stat()
    if (after.mtimeMs !== opened.mtimeMs || after.size !== opened.size) throw Error('文件已变化')
    return decoder.decode(output)
  } finally { await handle.close() }
}

/** Supply only source paths obtained from DSH's local session/workspace records. */
export async function scanProjectInstructions(knownCwds) {
  const cwds = [...new Set(knownCwds ?? [])].filter(portableCwd)
  const items = [], notes = []
  let skipped = 0
  for (const cwd of cwds.slice(0, MAX_WORKSPACES)) {
    let root
    try { root = await directory(cwd) } catch { skipped++; continue }
    for (const filename of names) {
      try {
        const content = await readPlain(path.join(root, filename))
        if (!content?.trim()) continue
        const item = { category, key: identity(cwd, filename), label: `${filename} · ${cwd}`, value: { sourceCwd: cwd, filename, content } }
        if (item.label.length > 900) item.label = `${filename} · …${cwd.slice(-830)}`
        validateProjectInstructions(item)
        items.push(item)
      } catch { skipped++ }
    }
  }
  if (skipped) notes.push(`${skipped} 项工作区指导文件或目录因链接、不可读或超过大小限制而跳过。`)
  if (cwds.length > MAX_WORKSPACES) notes.push(`工作区指导文件最多扫描 ${MAX_WORKSPACES} 个已知目录。`)
  return { items, notes }
}

/** Mapping is provided by the target user, never by the archive; it is display-only. */
export function projectInstructionsGuidance(item, mapping) {
  const { sourceCwd, filename } = validateProjectInstructions(item)
  const target = validateMapping(mapping ?? []).get(projectKey(sourceCwd))
  return [`${filename}（源工作区：${sourceCwd}）仅保存为可审阅的文本副本，不自动影响代理。${target ? `审阅后可手动放入已映射工作区 ${target}。` : '未映射目标；审阅后可手动放入对应工作区。'}`]
}

/** Trusted home only; duplicate identical staging is a no-op. Never overwrites. */
export async function stageProjectInstructions(home, item) {
  const { filename, content } = validateProjectInstructions(item)
  const root = await directory(home)
  const base = path.join(root, 'migration-instruction-review')
  await mkdir(base, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e })
  await directory(base)
  const target = path.join(base, `${item.key}-${hash(content).slice(0, 16)}-${filename}.review.txt`)
  let handle
  try { handle = await open(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600) }
  catch (e) {
    if (e.code !== 'EEXIST') throw e
    if (await readPlain(target) !== content) throw Error('审阅副本已存在且内容不同；未覆盖任何文件')
    return { applied: false, warning: `审阅副本已存在：${target}`, stagedPath: target }
  }
  try { await handle.writeFile(content, 'utf8') } finally { await handle.close() }
  return { applied: true, warning: `仅保存审阅副本，未写入工作区：${target}`, stagedPath: target }
}
