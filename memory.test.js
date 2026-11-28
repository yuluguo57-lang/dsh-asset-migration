import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import {
  MEMORY_CATEGORY, MEMORY_KEY, scanMemory, validateMemory, validateMemoryItem,
  reconnectGuidance, describeMemoryLimits,
} from './memory.js'

/** Fake fixtures only: every path lives under a fresh OS temp directory. */
async function fixture(config) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `dsh-memory-test-${randomUUID().slice(0, 8)}-`))
  const configPath = path.join(dir, 'coding-agent.json')
  if (config !== null) await fs.writeFile(configPath, typeof config === 'string' ? config : JSON.stringify(config), { mode: 0o600 })
  return { dir, configPath }
}
const cleanup = (dir) => fs.rm(dir, { recursive: true, force: true })

const sample = {
  serverMode: 'cloud',
  apiUrl: 'https://api.hindsight.example/v1/defaults?',
  apiPort: 9077,
  bankId: 'team::shared-memory',
  bankIdTemplate: 'coding-agent::{gitProject}',
  dynamicBankId: false,
  resolveWorktrees: true,
  apiToken: 'sk-this-token-must-never-appear-anywhere',
  mapPathToBank: { 'D:/亚声威格': 'coding-agent::local' },
  optInPaths: ['~/work/client-x'],
  paths: { '~/work/acme': { apiToken: 'acme-key' } },
  retainTags: ['project:{gitProject}'],
  pages: { 'Component map': false },
  banks: {
    'coding-agent::backend': { bank: 'team::product', apiToken: 'secret', pages: { 'Core concepts': false } },
  },
}

test('scanMemory exports only endpoint + bank identity and drops secrets/paths/arbitrary settings', async () => {
  const f = await fixture(sample)
  try {
    const { items, notes } = await scanMemory({}, { configPath: f.configPath })
    assert.equal(notes.length, 0)
    assert.equal(items.length, 1)
    const item = items[0]
    assert.equal(item.category, MEMORY_CATEGORY)
    assert.equal(item.key, MEMORY_KEY)
    assert.equal(item.kind, 'virtual')
    assert.deepEqual(Object.keys(item.value).sort(), ['bank', 'configKind', 'endpoint', 'omitted', 'source', 'warnings'])
    assert.deepEqual(item.value.endpoint, { serverMode: 'cloud', apiUrl: 'https://api.hindsight.example/v1/defaults', apiPort: 9077 })
    assert.deepEqual(item.value.bank, {
      bankId: 'team::shared-memory',
      bankIdTemplate: 'coding-agent::{gitProject}',
      dynamicBankId: false,
      resolveWorktrees: true,
      banks: { 'coding-agent::backend': { bank: 'team::product' } },
    })
    const blob = JSON.stringify(item)
    assert.ok(!blob.includes('sk-this-token-must-never-appear-anywhere'))
    assert.ok(!blob.includes('acme-key'))
    assert.ok(!blob.includes('D:/亚声威格'))
    assert.ok(!blob.includes('retainTags'))
    assert.ok(!blob.includes('Component map'))
    const omittedKeys = item.value.omitted.map((x) => x.key)
    for (const key of ['apiToken', 'mapPathToBank', 'paths', 'optInPaths']) assert.ok(omittedKeys.includes(key), `${key} should be reported as omitted`)
    validateMemory(item)
    validateMemoryItem(item)
  } finally { await cleanup(f.dir) }
})

test('scanMemory never reads a machine path from roots; configPath override is honoured', async () => {
  const f = await fixture({ bankId: 'only-bank' })
  try {
    const roots = { home: path.join(f.dir, 'not-used'), agents: path.join(f.dir, 'also-not-used') }
    const { items } = await scanMemory(roots, { configPath: f.configPath })
    assert.equal(items.length, 1)
    assert.deepEqual(items[0].value.endpoint, {})
    assert.deepEqual(items[0].value.bank, { bankId: 'only-bank' })
  } finally { await cleanup(f.dir) }
})

test('scanMemory with missing config returns a note and no items', async () => {
  const f = await fixture(null)
  try {
    const { items, notes } = await scanMemory({}, { configPath: f.configPath })
    assert.deepEqual(items, [])
    assert.match(notes.join(' '), /未找到 Hindsight 配置/)
  } finally { await cleanup(f.dir) }
})

test('scanMemory rejects malformed/oversized JSON without throwing', async () => {
  const bad = await fixture('{not json')
  const wrongRoot = await fixture('[]')
  const tooBig = await fixture('x'.repeat(256 * 1024 + 1))
  try {
    for (const f of [bad, wrongRoot, tooBig]) {
      const r = await scanMemory({}, { configPath: f.configPath })
      assert.deepEqual(r.items, [])
      assert.ok(r.notes.length === 1)
    }
  } finally { await Promise.all([bad, wrongRoot, tooBig].map((f) => cleanup(f.dir))) }
})

test('endpoint URL with query, userinfo or non-http(s) scheme is stripped', async () => {
  const f = await fixture({
    apiUrl: 'https://user:pass@api.hindsight.example/v1?token=leak#frag',
    apiPort: 443,
    bankId: 'b',
  })
  try {
    const { items } = await scanMemory({}, { configPath: f.configPath })
    assert.equal(items[0].value.endpoint.apiUrl, undefined)
    const omitted = items[0].value.omitted.find((x) => x.key === 'apiUrl')
    assert.ok(omitted)
    validateMemory(items[0])
  } finally { await cleanup(f.dir) }
})

test('validateMemory rejects secret keys, token strings, bad endpoint and unknown bank placeholder', () => {
  const base = {
    category: MEMORY_CATEGORY, kind: 'virtual', key: MEMORY_KEY, label: 'x',
    value: { endpoint: {}, bank: {}, omitted: [], warnings: [] },
  }
  assert.throws(() => validateMemory({ ...base, category: 'settings' }), /wrong category/)
  assert.throws(() => validateMemory({ ...base, key: '../../escape' }), /unsafe key/)
  assert.throws(() => validateMemory({ ...base, value: { ...base.value, endpoint: { apiToken: 'x' } } }), /not allowlisted/)
  assert.throws(() => validateMemory({ ...base, value: { ...base.value, endpoint: { apiUrl: 'https://x/y?token=1' } } }), /query or credentials/)
  assert.throws(() => validateMemory({ ...base, value: { ...base.value, endpoint: { serverMode: 'local' } } }), /serverMode/)
  assert.throws(() => validateMemory({ ...base, value: { ...base.value, bank: { bankIdTemplate: 'x-{nope}' } } }), /unknown placeholder/)
  assert.throws(() => validateMemory({ ...base, value: { ...base.value, bank: { banks: { a: { bank: 'b', apiToken: 'x' } } } } }), /only contain a bank rename/)
  assert.throws(() => validateMemory({ ...base, value: { ...base.value, warnings: ['sk-eyJhbGciOiJIUzI1NiJ9xxxx'] } }), /invalid|unsafe/)
  assert.doesNotThrow(() => validateMemory(base))
})

test('reconnectGuidance is actionable, token-free and mentions machine path caveat', async () => {
  const f = await fixture(sample)
  try {
    const { items } = await scanMemory({}, { configPath: f.configPath })
    const lines = reconnectGuidance(items[0])
    assert.ok(lines.length >= 5)
    assert.ok(lines.some((x) => x.includes('HINDSIGHT_API_TOKEN')))
    assert.ok(lines.some((x) => x.includes('team::shared-memory')))
    assert.ok(lines.some((x) => x.includes('team::product')))
    assert.ok(lines.some((x) => x.includes('mapPathToBank')))
    assert.ok(!lines.join('\n').includes('sk-this-token-must-never-appear-anywhere'))
  } finally { await cleanup(f.dir) }
})

test('describeMemoryLimits documents a narrow, write-free allowlist', () => {
  const d = describeMemoryLimits()
  assert.deepEqual(d.allowlisted.sort(), ['apiPort', 'apiUrl', 'bankId', 'bankIdTemplate', 'banks', 'dynamicBankId', 'resolveWorktrees', 'serverMode'])
  assert.ok(d.protected.includes('apiUrl'))
  assert.ok(d.omitted.includes('apiToken'))
  assert.match(d.reason, /never writes/)
})
