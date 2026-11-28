import test from 'node:test'
import assert from 'node:assert/strict'
import { scanVirtual, applyVirtual, validateVirtual } from './virtual.js'

const fresh = () => ({
  installed: [
    { name: 'dsh-better-sidebar', version: '0.33.0', enabled: true, official: false, installed: true, availability: 'profile', update: 'registry', source: 'dsh-better-sidebar@0.33.0' },
    { name: 'dsh-asset-migration', version: '0.1.0', enabled: true, official: false, installed: true, availability: 'profile' },
    { name: 'local-tool', version: '1.0.0', enabled: true, official: false, installed: true, availability: 'profile', source: 'file:D:/tools/local-tool' },
  ],
  appliedInstalls: [], appliedUpdates: [], settingsUpdates: [], modelSaves: [],
})
function makeCtx(s) {
  return {
    pluginManager: {
      async listBundles() { return s.installed.filter(Boolean).map((x) => ({ ...x, installTarget: { version: x.version } })) },
      async installBundle(spec, opts) { s.appliedInstalls.push([spec, opts]); return { changed: true, application: 'applied' } },
      async updateBundle(name, version) { s.appliedUpdates.push([name, version]); return { step:'install', result: { changed: true, application: 'restart-required' } } },
    },
    settings: {
      describe() {
        return [
          { ns: 'ui-settings-general', user: { theme: 'dark', language: 'zh-CN' }, revision: 3, secrets: [] },
          { ns: 'api-bridge', user: { apiKey: 'sk-should-not-migrate' }, revision: 1, secrets: [{ path: ['apiKey'], set: true }] },
        ]
      },
      async update(ns, patch, rev) { s.settingsUpdates.push([ns, patch, rev]) },
      // settings conflict simulation via a flag on state
    },
    agentDefaultModel: {
      currentSelection() { return s.model || { provider: 'deepseek', model: 'deepseek-chat' } },
      async saveSelection(next) { s.model = next; s.modelSaves.push(next) },
    },
  }
}

test('scanVirtual returns only safe plugin/settings/model items', async () => {
  const s = fresh(); const items = await scanVirtual(makeCtx(s), {})
  const plugins = items.filter((x) => x.category === 'plugins')
  assert.deepEqual(plugins.map((x) => x.key), ['dsh-better-sidebar', 'local-tool'])
  const sidebar = plugins.find((x) => x.key === 'dsh-better-sidebar')
  assert.equal(sidebar.value.spec, 'dsh-better-sidebar@0.33.0')
  assert.equal(sidebar.value.portable, true)
  const local = plugins.find((x) => x.key === 'local-tool')
  assert.equal(local.value.portable, false)
  assert.equal(local.value.spec, undefined)
  const settings = items.filter((x) => x.category === 'settings')
  assert.deepEqual(settings.map((x) => x.key), ['ui-settings-general'])
  assert.deepEqual(settings[0].value, { theme: 'dark', language: 'zh-CN' })
  assert.deepEqual(items.find((x) => x.category === 'models').value, { provider: 'deepseek', model: 'deepseek-chat' })
  for (const item of items) assert.doesNotThrow(() => validateVirtual(item))
})

test('scanVirtual tolerates missing services and unusual bundle shapes', async () => {
  const items = await scanVirtual({}, {})
  assert.deepEqual(items, [])
  const s = fresh()
  s.installed = [{ name: 'weird', version: '1.0.0', enabled: true, installed: true, availability: 'profile', source: 'git+ssh://x/y' }, null, { name: 'x' }]
  const items2 = await scanVirtual(makeCtx(s), {})
  assert.equal(items2.filter((x) => x.category === 'plugins').length, 1)
  assert.equal(items2.find((x) => x.category === 'plugins').value.portable, false)
})

test('validateVirtual rejects unsafe, incompatible, or duplicate-like items', () => {
  const item = (category, key, value) => ({ category, key, label: 'x', value })
  assert.doesNotThrow(() => validateVirtual(item('plugins', 'p', { name: 'p', version: '1.0.0', enabled: true, official: false, source: 'registry', portable: true, spec: 'p@1.0.0' })))
  assert.throws(() => validateVirtual(item('other', 'p', {})), /未知的虚拟资产类别/)
  assert.throws(() => validateVirtual(item('plugins', 'dsh-asset-migration', { name: 'dsh-asset-migration', version: '1.0.0', enabled: true, official: false, source: 'registry', portable: true, spec: 'dsh-asset-migration@1.0.0' })), /不得迁移迁移工具自身/)
  assert.throws(() => validateVirtual(item('plugins', 'p', { name: 'p', version: '1.0.0', enabled: true, official: false, source: 'registry', portable: false, spec: 'file:D:/p' })), /不得携带安装来源或路径/)
  assert.throws(() => validateVirtual(item('settings', 's', { apiKey: 'x' })), /非安全类型、敏感键/)
  assert.throws(() => validateVirtual(item('settings', 's', { nested: { password: 'x' } })), /非安全类型、敏感键/)
  assert.throws(() => validateVirtual(item('models', 'default', { provider: 'deepseek', model: 'x', apiKey: 'k' })), /未允许字段/)
  assert.throws(() => validateVirtual(item('models', 'default', { provider: 'sk-abcdefghijklmnopqrstuvwxyz012345', model: 'x' })), /疑似凭据/)
  assert.throws(() => validateVirtual({ category: 'settings', key: 'k', label: 'l', value: [] }), /value 必须是对象/)
})

test('applyPlugin installs exact spec with saveExact and expected, disabled unless authorized', async () => {
  const s = fresh(); const ctx = makeCtx(s)
  const item = { category: 'plugins', key: 'dsh-better-sidebar', label: 'x', value: { name: 'dsh-better-sidebar', version: '0.33.0', enabled: false, official: false, source: 'registry', portable: true, spec: 'dsh-better-sidebar@0.33.0' } }
  s.installed = [] // absent on target
  let r = await applyVirtual(ctx, item, { allowPlugins: false })
  assert.equal(r.applied, false); assert.equal(s.appliedInstalls.length, 0)
  r = await applyVirtual(ctx, item, { allowPlugins: true })
  assert.equal(r.applied, true)
  assert.deepEqual(s.appliedInstalls[0], ['dsh-better-sidebar@0.33.0', { saveExact: true, enabled: false, expected: { name: 'dsh-better-sidebar', version: '0.33.0' } }])
  assert.match(r.warning, /不可回滚/)
})

test('applyPlugin never downgrades or switches source; supports registry upgrades only', async () => {
  const s = fresh(); const ctx = makeCtx(s)
  const older = { category: 'plugins', key: 'dsh-better-sidebar', label: 'x', value: { name: 'dsh-better-sidebar', version: '0.30.0', enabled: true, official: false, source: 'registry', portable: true, spec: 'dsh-better-sidebar@0.30.0' } }
  s.installed = [{ name: 'dsh-better-sidebar', version: '0.33.0', enabled: true, installed: true, availability: 'profile', update: 'registry' }]
  let r = await applyVirtual(ctx, older, { allowPlugins: true })
  assert.equal(r.applied, false); assert.match(r.warning, /版本冲突|无法安全降级/)
  assert.equal(s.appliedUpdates.length, 0); assert.equal(s.appliedInstalls.length, 0)

  const newer = { ...older, value: { ...older.value, version: '0.34.0', spec: 'dsh-better-sidebar@0.34.0' } }
  r = await applyVirtual(ctx, newer, { allowPlugins: true })
  assert.equal(r.applied, true); assert.equal(r.restartRequired, true)
  assert.deepEqual(s.appliedUpdates[0], ['dsh-better-sidebar', '0.34.0'])

  s.installed = [{ name: 'dsh-better-sidebar', version: '0.33.0', enabled: true, installed: true, availability: 'profile', update: 'git' }]
  r = await applyVirtual(ctx, newer, { allowPlugins: true })
  assert.equal(r.applied, false); assert.match(r.warning, /版本冲突/)
})

test('applySettings uses revision guard and skips secret namespaces', async () => {
  const s = fresh(); const ctx = makeCtx(s)
  const item = { category: 'settings', key: 'ui-settings-general', label: 'x', value: { theme: 'light', language: 'en' } }
  let r = await applyVirtual(ctx, item, {})
  assert.equal(r.applied, true)
  assert.deepEqual(s.settingsUpdates[0], ['ui-settings-general', { theme: 'light', language: 'en' }, 3])
  ctx.settings.describe = () => [{ ns: 'api-bridge', user: {}, revision: 1, secrets: [{ path: ['apiKey'], set: true }] }]
  r = await applyVirtual(ctx, { category: 'settings', key: 'api-bridge', label: 'x', value: { theme: 'dark' } }, {})
  assert.equal(r.applied, false); assert.match(r.warning, /敏感字段/)
})

test('applyModel writes only a complete selection and no credentials', async () => {
  const s = fresh(); const ctx = makeCtx(s)
  const item = { category: 'models', key: 'default', label: '默认模型', value: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' } }
  const r = await applyVirtual(ctx, item, {})
  assert.equal(r.applied, true)
  assert.deepEqual(s.modelSaves[0], { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' })
  assert.equal(JSON.stringify(item.value).includes('apiKey'), false)
})
