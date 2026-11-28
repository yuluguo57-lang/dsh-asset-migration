/**
 * Standalone, dependency-free Hindsight bank-reconnection metadata.
 *
 * SCOPE (deliberately narrow, guidance-only):
 *  - Read the allowlisted, non-secret settings from the Hindsight coding-agent
 *    config: endpoint (no query/userinfo/credentials) + bank identity only.
 *  - Return portable metadata + an actionable reconnection checklist.
 *  - NO writes of any kind, NO apply/import path, NO token read into a result,
 *    NO arbitrary config/settings, NO machine-path data.
 *
 * Config lookup matches the installed runtime
 *   (@vectorize-io/hindsight-coding-agents/dist/dsh.js:1549):
 *   process.env.HINDSIGHT_CONFIG || join(homedir(), '.hindsight', 'coding-agent.json')
 * It lives under the USER home, not DSH_HOME. Skill presence is NOT a gate:
 * the skill may be supplied by the bundle rather than ~/.agents/skills.
 *
 * Integration API (reported to lead before implementation):
 *   export const MEMORY_CATEGORY, MEMORY_KEY
 *   export async function scanMemory(roots, opts) -> { items, notes }
 *   export function validateMemory(item) -> void
 *   export const validateMemoryItem = validateMemory
 *   export function reconnectGuidance(item) -> string[]
 *   export function describeMemoryLimits() -> { allowlisted, omitted, protected, reason }
 */

import path from 'node:path'
import { homedir } from 'node:os'
import { promises as fs } from 'node:fs'

export const MEMORY_CATEGORY = 'memory'
export const MEMORY_KEY = 'memory:hindsight-reconnect'

const MAX_CONFIG = 256 * 1024
const MAX_STRING = 4000

// Endpoint + bank identity ONLY. Everything else is deliberately excluded.
const ENDPOINT_KEYS = new Set(['serverMode', 'apiUrl', 'apiPort'])
const BANK_KEYS = new Set(['bankId', 'bankIdTemplate', 'dynamicBankId', 'resolveWorktrees'])
const ALLOWED = new Set([...ENDPOINT_KEYS, ...BANK_KEYS, 'banks'])
const PROTECTED = new Set(ENDPOINT_KEYS)
const SERVER_MODES = new Set(['cloud', 'self-hosted', 'daemon'])
const PLACEHOLDERS = new Set(['gitProject', 'project', 'harness', 'channel', 'user', 'bankId', 'sessionId', 'timestamp'])

// Machine-path routing and anything secret are reported as omitted, never exported.
const OMITTED_WITH_REASON = [
  { key: 'apiToken', reason: '凭据字段：不读取、不导出' },
  { key: 'mapPathToBank', reason: '机器路径映射：不可移植' },
  { key: 'paths', reason: '机器路径覆盖：不可移植' },
  { key: 'optInPaths', reason: '机器路径列表：不可移植' },
  { key: 'embedPackagePath', reason: '本地开发路径：不可移植' },
]

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const TOKENISH = /^(?:sk-|ghp_|gho_|github_pat_|Bearer\s+|eyJ[A-Za-z0-9_-]{20,})/i
const SENSITIVE = /(token|secret|password|passwd|credential|auth|cookie|private[_-]?key)/i
const isPlain = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}
const has = (o, k) => Object.hasOwn(o, k)
const safeString = (v) => typeof v === 'string' && v.length <= MAX_STRING && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v) && !TOKENISH.test(v)

/** Strip query, hash, userinfo and any secret-looking query parameters. */
function safeEndpointUrl(value) {
  if (!safeString(value)) return undefined
  let u
  try { u = new URL(value) } catch { return undefined }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) return undefined
  return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/$/, ''))
}

function defaultConfigPath() {
  const fromEnv = process.env.HINDSIGHT_CONFIG
  if (fromEnv && path.isAbsolute(fromEnv)) return fromEnv
  return path.join(homedir(), '.hindsight', 'coding-agent.json')
}

function portableOf(config) {
  const endpoint = {}
  const bank = {}
  const omitted = []
  for (const [k, v] of Object.entries(config)) {
    if (PROTO_KEYS.has(k)) { omitted.push({ key: k, reason: '不安全的键名已跳过' }); continue }
    if (k === 'apiToken' || SENSITIVE.test(k)) { omitted.push({ key: k, reason: '凭据字段：已跳过' }); continue }
    if (['mapPathToBank', 'paths', 'optInPaths', 'embedPackagePath'].includes(k)) { omitted.push({ key: k, reason: '机器路径数据：已跳过' }); continue }
    if (!ALLOWED.has(k)) continue // no note for arbitrary unrelated settings
    if (ENDPOINT_KEYS.has(k)) {
      if (k === 'apiUrl') {
        const clean = safeEndpointUrl(v)
        if (clean !== undefined) endpoint.apiUrl = clean
        else omitted.push({ key: k, reason: 'URL 含查询/凭据/非 http(s)，已剥离' })
      } else if (k === 'apiPort') {
        if (Number.isInteger(v) && v >= 1 && v <= 65535) endpoint.apiPort = v
        else omitted.push({ key: k, reason: '端口值无效，已跳过' })
      } else if (SERVER_MODES.has(v)) endpoint.serverMode = v
      else omitted.push({ key: k, reason: 'serverMode 值无效，已跳过' })
      continue
    }
    if (k === 'banks') {
      // Practical routing only: keep <bankId>.bank renames, nothing else.
      if (!isPlain(v)) continue
      const renames = {}
      for (const [id, entry] of Object.entries(v)) {
        if (!safeString(id) || PROTO_KEYS.has(id) || !isPlain(entry)) continue
        if (safeString(entry.bank)) renames[id] = { bank: entry.bank }
      }
      if (Object.keys(renames).length) bank.banks = renames
      continue
    }
    if (k === 'bankIdTemplate') {
      if (!safeString(v) || v.length > 200) { omitted.push({ key: k, reason: '模板过长或含控制字符，已跳过' }); continue }
      let ok = true
      for (const m of v.matchAll(/\{([A-Za-z]+)\}/g)) if (!PLACEHOLDERS.has(m[1])) ok = false
      if (ok) bank.bankIdTemplate = v
      else omitted.push({ key: k, reason: '模板含未知占位符，已跳过' })
      continue
    }
    if (k === 'bankId') {
      if (safeString(v) && v) bank.bankId = v
      else omitted.push({ key: k, reason: 'bankId 无效，已跳过' })
      continue
    }
    if (typeof v === 'boolean') bank[k] = v
  }
  for (const entry of OMITTED_WITH_REASON) if (!omitted.some((x) => x.key === entry.key)) omitted.push({ ...entry })
  const warnings = [
    'API Token 未写入备份；新设备需自行登录或设置 HINDSIGHT_API_TOKEN。',
    '机器路径数据（mapPathToBank / paths / optInPaths）未写入；目录不同需本地重配。',
    '服务器地址仅作为信息参考；导入方不得静默覆盖目标设备的现有端点。',
  ]
  return { endpoint, bank, omitted, warnings }
}

/** Throw on any unsafe / incompatible item. No mutation. */
export function validateMemory(item) {
  if (!isPlain(item)) throw new Error('memory item must be a plain object')
  if (item.category !== MEMORY_CATEGORY) throw new Error('memory item has the wrong category')
  if (item.kind !== 'virtual') throw new Error('memory item must be virtual')
  if (item.key !== MEMORY_KEY && (!safeString(item.key) || !item.key.startsWith(`${MEMORY_KEY}:`))) throw new Error('memory item has an unsafe key')
  if (!safeString(item.label)) throw new Error('memory item has an unsafe label')
  const v = item.value
  if (!isPlain(v)) throw new Error('memory item.value must be a plain object')
  if (!isPlain(v.endpoint)) throw new Error('value.endpoint must be a plain object')
  if (!isPlain(v.bank)) throw new Error('value.bank must be a plain object')
  if (!Array.isArray(v.omitted) || !Array.isArray(v.warnings)) throw new Error('value.omitted/warnings must be arrays')
  for (const key of Object.keys(v.endpoint)) if (!ENDPOINT_KEYS.has(key)) throw new Error(`endpoint.${key} is not allowlisted`)
  for (const key of Object.keys(v.bank)) if (!BANK_KEYS.has(key) && key !== 'banks') throw new Error(`bank.${key} is not allowlisted`)
  const e = v.endpoint
  if (has(e, 'serverMode') && !SERVER_MODES.has(e.serverMode)) throw new Error('endpoint.serverMode is invalid')
  if (has(e, 'apiUrl')) {
    if (!safeString(e.apiUrl)) throw new Error('endpoint.apiUrl is unsafe')
    let u
    try { u = new URL(e.apiUrl) } catch { throw new Error('endpoint.apiUrl is not a URL') }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('endpoint.apiUrl must not carry query or credentials')
  }
  if (has(e, 'apiPort') && (!Number.isInteger(e.apiPort) || e.apiPort < 1 || e.apiPort > 65535)) throw new Error('endpoint.apiPort is invalid')
  const b = v.bank
  if (has(b, 'bankId') && (!safeString(b.bankId) || !b.bankId)) throw new Error('bank.bankId is invalid')
  if (has(b, 'bankIdTemplate')) {
    if (!safeString(b.bankIdTemplate) || b.bankIdTemplate.length > 200) throw new Error('bank.bankIdTemplate is invalid')
    for (const m of b.bankIdTemplate.matchAll(/\{([A-Za-z]+)\}/g)) if (!PLACEHOLDERS.has(m[1])) throw new Error(`unknown placeholder {${m[1]}}`)
  }
  for (const key of ['dynamicBankId', 'resolveWorktrees']) if (has(b, key) && typeof b[key] !== 'boolean') throw new Error(`bank.${key} must be boolean`)
  if (has(b, 'banks')) {
    if (!isPlain(b.banks)) throw new Error('bank.banks must be a plain object')
    for (const [id, entry] of Object.entries(b.banks)) {
      if (!safeString(id) || PROTO_KEYS.has(id) || !isPlain(entry)) throw new Error('bank.banks has an unsafe entry')
      if (Object.keys(entry).some((k) => k !== 'bank')) throw new Error('bank.banks entries may only contain a bank rename')
      if (!safeString(entry.bank)) throw new Error('bank.banks rename is unsafe')
    }
  }
  // Defence in depth: no secret-looking keys or token-looking strings anywhere.
  const walk = (v2, label) => {
    if (typeof v2 === 'string') { if (!safeString(v2)) throw new Error(`${label} is unsafe`); return }
    if (typeof v2 === 'number') { if (!Number.isFinite(v2)) throw new Error(`${label} is non-finite`); return }
    if (v2 === null || typeof v2 === 'boolean') return
    if (Array.isArray(v2)) { v2.forEach((x, i) => walk(x, `${label}[${i}]`)); return }
    if (!isPlain(v2)) throw new Error(`${label} must be plain JSON`)
    for (const [k, x] of Object.entries(v2)) {
      if (PROTO_KEYS.has(k) || SENSITIVE.test(k)) throw new Error(`${label}.${k} is not allowed`)
      walk(x, `${label}.${k}`)
    }
  }
  walk(v.endpoint, 'endpoint')
  walk(v.bank, 'bank')
  for (const entry of v.omitted) {
    if (!isPlain(entry) || !safeString(entry.key) || !safeString(entry.reason)) throw new Error('omitted entry is invalid')
  }
  for (const warning of v.warnings) if (!safeString(warning)) throw new Error('warning is invalid')
}
export const validateMemoryItem = validateMemory

/** Token-free, actionable steps for reconnecting Hindsight on a new device. */
export function reconnectGuidance(item) {
  const v = isPlain(item?.value) ? item.value : {}
  const e = isPlain(v.endpoint) ? v.endpoint : {}
  const b = isPlain(v.bank) ? v.bank : {}
  const out = []
  out.push('在新设备安装并启用 @vectorize-io/hindsight-coding-agents（Hindsight coding-agent Skill）。')
  const bits = []
  if (e.serverMode) bits.push(`serverMode=${e.serverMode}`)
  if (e.apiUrl) bits.push(`apiUrl=${e.apiUrl}`)
  if (e.apiPort) bits.push(`apiPort=${e.apiPort}`)
  out.push(bits.length
    ? `确认新设备连接的是同一个 Hindsight 服务：${bits.join('，')}。本模块不写配置，请在目标设备按实际情况手动设置。`
    : '确认新设备连接的是同一个 Hindsight 服务（云端 / 自建 / 本地 daemon）；本模块不携带服务器地址。')
  out.push('API Token 没有写入备份。请在目标设备用你自己的账号重新登录，或设置 HINDSIGHT_API_TOKEN / apiToken；不要从旧设备复制令牌文件。')
  const renames = isPlain(b.banks) ? Object.entries(b.banks) : []
  if (renames.length) {
    const pairs = renames.map(([id, x]) => `${id} → ${x.bank}`).join('；')
    out.push(`按原 bank 映射恢复：${pairs}。可写入目标配置的 banks.<id>.bank。`)
  }
  if (b.bankId) out.push(`把 bankId 设为 ${b.bankId}，即可接回原来的长期记忆库。`)
  else if (!renames.length && b.bankIdTemplate) out.push(`保持 bankIdTemplate=${b.bankIdTemplate}；若仓库改名，用 bankId 或 banks.<原id>.bank 指向原 bank。`)
  else if (!renames.length) out.push('在新设备打开原仓库，让 Hindsight 按默认 bankIdTemplate=coding-agent::{gitProject} 解析；若仓库改名，请手动指定原 bank。')
  out.push('mapPathToBank / paths / optInPaths 是机器路径数据，未写入备份；新设备目录不同请在本地单独配置。')
  out.push('重启 DSH，运行 hindsight_sync_status 验证记忆库已连接并同步。')
  return out
}

/**
 * Discover the Hindsight config and return non-secret reconnect metadata.
 * opts: { configPath? } — optional absolute path override, for fixtures/tests.
 * roots is accepted for engine-signature consistency and is not required.
 */
export async function scanMemory(roots = {}, opts = {}) {
  const configPath = opts.configPath || defaultConfigPath()
  if (!path.isAbsolute(configPath)) throw new Error('configPath must be absolute')
  let raw
  try { raw = await fs.readFile(configPath, 'utf8') } catch (e) {
    if (e.code === 'ENOENT') return { items: [], notes: [`未找到 Hindsight 配置 ${configPath}，无需迁移连接配置。`] }
    return { items: [], notes: [`无法读取 Hindsight 配置：${e.code || e.message}`] }
  }
  if (raw.length > MAX_CONFIG) return { items: [], notes: ['Hindsight 配置超过 256 KiB，已跳过。'] }
  let config
  try { config = JSON.parse(raw) } catch { return { items: [], notes: ['Hindsight 配置不是有效 JSON，已跳过。'] } }
  if (!isPlain(config)) return { items: [], notes: ['Hindsight 配置根节点不是对象，已跳过。'] }

  const { endpoint, bank, omitted, warnings } = portableOf(config)
  const item = {
    category: MEMORY_CATEGORY,
    kind: 'virtual',
    key: MEMORY_KEY,
    label: 'Hindsight 长期记忆连接配置',
    value: {
      source: path.basename(configPath),
      configKind: 'coding-agent.json',
      endpoint,
      bank,
      omitted,
      warnings,
    },
  }
  try { validateMemory(item) } catch (e) { return { items: [], notes: [`Hindsight 配置未导出：${e.message}`] } }
  return { items: [item], notes: [] }
}

export function describeMemoryLimits() {
  return {
    allowlisted: [...ALLOWED],
    omitted: OMITTED_WITH_REASON.map((x) => x.key),
    protected: [...PROTECTED],
    reason: 'Only endpoint (no query/credentials) and bank identity travel; tokens and machine paths never do. This module never writes configuration.',
  }
}
