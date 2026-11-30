/**
 * Virtual (non-file) assets for dsh-asset-migration.
 *
 * Integration contract (engine.js):
 *   scanVirtual(ctx, roots) -> Array<{category:'plugins'|'settings'|'models',key,label,value}>
 *   applyVirtual(ctx, item, {allowPlugins}) -> {applied, warning?, restartRequired?}
 *   validateVirtual(item) -> throws on incompatible / unsafe items
 *
 * Safety model:
 *  - Plugins are discovered ONLY through ctx.pluginManager.listBundles(). Self is
 *    excluded. Only exact registry specs (`name@version`) are portable; local
 *    paths, git/tarball sources and build scripts are NEVER exported or auto-run.
 *    installBundle uses saveExact + expected, without approvedBuilds/registry.
 *  - Settings come ONLY from ctx.settings.describe({redactSecrets:true}) - a
 *    schema-projected, secret-redacted view. We export the user override slice
 *    and write back through settings.update (typed fields, no raw YAML, no
 *    arbitrary paths/keys). Namespaces that declare secrets are skipped whole.
 *  - Models are the default selection ONLY (provider/model/reasoningEffort),
 *    never credentials or login state.
 *
 * Concurrency / transactions:
 *  - Plugin installs/enables/updates are NON-TRANSACTIONAL and may race with
 *    another device change or another import. We re-read inventory immediately
 *    before mutating (TOCTOU mitigation) and pass `expected` where supported,
 *    but a concurrent change can still win; the operator is warned and the
 *    engine's preflight digest guard will catch target drift between preview
 *    and apply.
 *  - File imports are rolled back by the engine; virtual changes are not, so
 *    every plugin result carries an explicit non-transactional note.
 */

const SELF = 'dsh-asset-migration'
const CATEGORIES = new Set(['plugins', 'settings', 'models'])
const PLUGIN_KEYS = new Set(['name', 'version', 'spec', 'enabled', 'official', 'source', 'portable'])
const MODEL_KEYS = new Set(['provider', 'model', 'reasoningEffort'])
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SENSITIVE = /(key|token|secret|password|passwd|auth|credential|login|cookie|session|private)/i
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const RACE_NOTE = '插件操作不可回滚，且可能与其他变更并发；操作前应停止其他插件管理任务'
const NONTRANSACTIONAL_NOTE = '插件变更不参与文件回滚，失败或中断时需在插件管理中人工核对'
// FIX: interface / model / account settings are device-bound. Restoring them
// from another device can point the host at an unauthenticated provider (e.g.
// a DeepSeek account returning 403) and destabilise the running host.
const RUNTIME_SETTING_NS = /(?:^llm(?:-|$)|model|account|provider|credential|connect|api)/i
const RUNTIME_SETTING_FIELD = /^(?:baseURL|url|endpoint|api|apiKeyEnv|models|modelsMaxAgeMs|modelsTimeoutMs|provider|region|retryPolicy)$/i

const isPlain = (v) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

function errText(e) {
  if (e && typeof e === 'object') return String(e.code || e.message || '未知错误').slice(0, 200)
  return String(e).slice(0, 200)
}

// FIX: keep device-bound interface/account fields out of imported settings.
function portableSettingPatch(value) {
  if (!isPlain(value)) return {}
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (RUNTIME_SETTING_FIELD.test(k)) continue
    out[k] = v
  }
  return out
}

/** Clone a value only if it is lossless JSON data of a bounded shape. */
function portableValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    if (value.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) return undefined
    if (/^sk-[A-Za-z0-9_-]{16,}$/i.test(value) || /^Bearer\s/i.test(value)) return undefined
    return value
  }
  if (depth >= 5) return undefined
  if (Array.isArray(value)) {
    if (value.length > 256 || seen.has(value)) return undefined
    seen.add(value)
    const out = value.map((v) => portableValue(v, depth + 1, seen))
    seen.delete(value)
    return out.includes(undefined) ? undefined : out
  }
  if (!isPlain(value)) return undefined
  const keys = Object.keys(value)
  if (keys.length > 64 || seen.has(value)) return undefined
  seen.add(value)
  const out = {}
  for (const k of keys) {
    if (!SAFE_KEY.test(k) || SENSITIVE.test(k) || PROTO_KEYS.has(k)) { seen.delete(value); return undefined }
    const v = portableValue(value[k], depth + 1, seen)
    if (v === undefined) { seen.delete(value); return undefined }
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true })
  }
  seen.delete(value)
  return out
}

function equalJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Resolve a safe registry spec for a bundle, or null when it is not registry-portable. */
function registrySpec(bundle, version) {
  if (typeof bundle?.name !== 'string' || !NPM_NAME.test(bundle.name)) return null
  const source = typeof bundle.source === 'string' ? bundle.source.trim() : ''
  if (source) {
    if (/^(file|link|git|http|https|workspace|portal):/i.test(source)) return null
    if (/[~\\]/.test(source)) return null
    const base = source.startsWith('@')
      ? source.split('@').slice(0, 2).join('@')
      : source.split('@')[0]
    if (base !== bundle.name) return null
    if (/[/\\]/.test(base.replace(/^@[^/]+\//, ''))) return null
  }
  return `${bundle.name}@${version}`
}

function exactVersion(bundle) {
  for (const candidate of [bundle?.installTarget?.version, bundle?.version]) {
    if (typeof candidate === 'string' && SEMVER.test(candidate)) return candidate
  }
  return null
}

/** Compare numeric semver cores only; prerelease ordering is intentionally conservative. */
function isNewer(a, b) {
  const pa = String(a).split(/[-+]/)[0].split('.').map(Number)
  const pb = String(b).split(/[-+]/)[0].split('.').map(Number)
  if (pa.length !== 3 || pb.length !== 3 || pa.some(Number.isNaN) || pb.some(Number.isNaN)) return false
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i]
  return false
}

function pluginLabel(bundle) {
  const meta = bundle?.meta
  if (isPlain(meta)) {
    for (const k of ['name', 'displayName', 'title']) {
      if (typeof meta[k] === 'string' && meta[k].trim()) return meta[k].slice(0, 900)
    }
  }
  return String(bundle?.description || bundle?.name || 'plugin').slice(0, 900)
}

function settingsLabel(ns) {
  const parts = String(ns).split('-').filter(Boolean)
  return (parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' ') || String(ns)).slice(0, 900)
}

function validatePluginValue(value) {
  for (const k of Object.keys(value)) {
    if (!PLUGIN_KEYS.has(k)) throw new Error(`插件资产含未允许字段：${k}`)
  }
  if (typeof value.name !== 'string' || !NPM_NAME.test(value.name)) throw new Error('插件包名不安全')
  if (value.name === SELF) throw new Error('不得迁移迁移工具自身')
  if (typeof value.version !== 'string' || !SEMVER.test(value.version)) throw new Error('插件版本不是固定版本')
  if (typeof value.enabled !== 'boolean' || typeof value.official !== 'boolean') throw new Error('插件状态字段无效')
  if (value.source !== 'registry' && value.source !== 'other') throw new Error('插件来源字段不安全')
  if (typeof value.portable !== 'boolean') throw new Error('插件可移植性字段无效')
  if (value.portable) {
    if (value.source !== 'registry' || value.spec !== `${value.name}@${value.version}`) {
      throw new Error('可移植插件必须携带固定的注册表版本规格')
    }
  } else if (value.spec !== undefined) {
    throw new Error('非注册表插件不得携带安装来源或路径')
  }
}

function validateSettingsValue(value) {
  if (portableValue(value) === undefined) throw new Error('设置值含非安全类型、敏感键或不受支持的结构')
}

function validateModelValue(value) {
  for (const k of Object.keys(value)) {
    if (!MODEL_KEYS.has(k)) throw new Error(`模型资产含未允许字段：${k}`)
  }
  if (typeof value.provider !== 'string' || !value.provider || value.provider.length > 200) throw new Error('模型 provider 无效')
  if (typeof value.model !== 'string' || !value.model || value.model.length > 200) throw new Error('模型 id 无效')
  for (const field of [value.provider, value.model]) {
    if (/^sk-[A-Za-z0-9_-]{16,}$/i.test(field) || /^Bearer\s/i.test(field)) throw new Error('模型字段疑似凭据')
  }
  if (SENSITIVE.test(value.provider) || SENSITIVE.test(value.model)) throw new Error('模型字段疑似凭据')
  if (value.reasoningEffort !== undefined && (typeof value.reasoningEffort !== 'string' || value.reasoningEffort.length > 64)) {
    throw new Error('推理强度字段无效')
  }
}

/** Throw when an item is incompatible with this importer or unsafe to carry. */
export function validateVirtual(item) {
  if (!isPlain(item)) throw new Error('虚拟资产条目必须是普通对象')
  if (!CATEGORIES.has(item.category)) throw new Error('未知的虚拟资产类别')
  if (typeof item.key !== 'string' || !item.key || item.key.length > 850 ||
      /[\x00-\x1f]/.test(item.key) || item.key !== item.key.normalize('NFC')) throw new Error('资产 key 无效')
  if (typeof item.label !== 'string' || !item.label || item.label.length > 900) throw new Error('资产 label 无效')
  if (!isPlain(item.value)) throw new Error('虚拟资产 value 必须是对象')
  if (item.category === 'plugins') validatePluginValue(item.value)
  else if (item.category === 'settings') validateSettingsValue(item.value)
  else validateModelValue(item.value)
  return true
}

/** Read-only discovery. No DSH state is changed here. */
export async function scanVirtual(ctx, roots) {
  const items = []
  void roots
  // 1. Plugins - one item per installed, non-self bundle with a fixed version.
  if (ctx?.pluginManager && typeof ctx.pluginManager.listBundles === 'function') {
    const bundles = await ctx.pluginManager.listBundles()
    if (Array.isArray(bundles)) {
      for (const bundle of bundles) {
        if (!isPlain(bundle) || typeof bundle.name !== 'string' || bundle.name === SELF) continue
        if (bundle.installed === false || bundle.availability === 'missing') continue
        const version = exactVersion(bundle)
        if (!version) continue
        const spec = registrySpec(bundle, version)
        const portable = spec !== null
        const value = {
          name: bundle.name,
          version,
          enabled: bundle.enabled === true,
          official: bundle.official === true,
          source: portable ? 'registry' : 'other',
          portable,
        }
        if (portable) value.spec = spec
        const item = { category: 'plugins', key: bundle.name, label: pluginLabel(bundle), value }
        try { validateVirtual(item); items.push(item) } catch { /* skip unsafe bundle */ }
      }
    }
  }

  // 2. Settings - schema-projected, secret-redacted USER overrides only.
  if (ctx?.settings && typeof ctx.settings.describe === 'function') {
    const descriptors = ctx.settings.describe({ redactSecrets: true })
    if (Array.isArray(descriptors)) {
      for (const d of descriptors) {
        if (!isPlain(d) || typeof d.ns !== 'string' || !d.ns || d.ns === SELF) continue
        if (Array.isArray(d.secrets) && d.secrets.length) continue
        const value = portableValue(d.user)
        if (!isPlain(value) || !Object.keys(value).length) continue
        const item = { category: 'settings', key: d.ns, label: settingsLabel(d.ns), value }
        try { validateVirtual(item); items.push(item) } catch { /* skip unsafe namespace */ }
      }
    }
  }

  // 3. Default model selection - no keys, no accounts.
  const model = ctx?.agentDefaultModel
  if (model && typeof model.currentSelection === 'function') {
    const selection = model.currentSelection()
    if (isPlain(selection) && typeof selection.provider === 'string' && selection.provider &&
        typeof selection.model === 'string' && selection.model) {
      const value = { provider: selection.provider, model: selection.model }
      if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort) {
        value.reasoningEffort = selection.reasoningEffort
      }
      const item = { category: 'models', key: 'default', label: '默认模型选择', value }
      try { validateVirtual(item); items.push(item) } catch { /* skip unsafe selection */ }
    }
  }
  return items
}

function pluginResult(result, action) {
  if (!result || typeof result !== 'object') {
    return { applied: false, warning: `插件${action}未返回结果${RACE_NOTE}` }
  }
  if (result.application === 'failed' || result.application === 'cancelled' || result.application === 'overridden') {
    const reason = result.error?.code || result.error?.message || '被覆盖或取消'
    return { applied: false, warning: `插件${action}未成功：${errText(reason)}${RACE_NOTE}` }
  }
  const notes = [NONTRANSACTIONAL_NOTE]
  if (Array.isArray(result.pendingBuilds) && result.pendingBuilds.length) {
    notes.push('存在待批准的构建脚本，未自动放行')
  }
  if (Array.isArray(result.warnings)) notes.push(...result.warnings.slice(0, 3).map((w) => String(w).slice(0, 200)))
  const restartRequired = result.application === 'restart-required'
  if (restartRequired) notes.push('需要重启 DSH 后生效')
  notes.push(RACE_NOTE)
  return {
    applied: result.changed === true || restartRequired,
    warning: notes.join('；'),
    ...(restartRequired ? { restartRequired: true } : {}),
  }
}

async function applyPlugin(ctx, item, allowPlugins) {
  if (allowPlugins !== true) return { applied: false, warning: '未授权插件变更' }
  const pm = ctx?.pluginManager
  if (!pm || typeof pm.listBundles !== 'function' || typeof pm.installBundle !== 'function') {
    return { applied: false, warning: '当前设备不支持插件安装' }
  }
  const v = item.value
  if (v.name === 'dsh-asset-migration') return { applied: false, warning: '请通过插件管理器单独更新迁移插件' }
  if (!v.portable || v.source !== 'registry' || typeof v.spec !== 'string') {
    return { applied: false, warning: '本地或非注册表来源的插件需在新设备手动重装' }
  }
  // Re-read inventory just before mutation to shrink the TOCTOU window.
  const bundles = await pm.listBundles()
  const current = Array.isArray(bundles)
    ? bundles.find((b) => isPlain(b) && b.name === v.name && b.installed !== false && b.availability !== 'missing')
    : null
  const installed = current ? exactVersion(current) : null
  async function syncEnabled() {
    if (typeof pm.setBundleEnabled !== 'function') return { applied: false, warning: '目标不支持修改启用状态' }
    return pluginResult(await pm.setBundleEnabled(v.name, v.enabled), '切换启用状态')
  }
  if (installed === v.version) {
    if (current.enabled === v.enabled) return { applied: false }
    if (current.official || current.availability !== 'profile' || current.source !== v.spec) return { applied: false, warning: '不同来源的插件不自动修改启用状态' }
    return syncEnabled()
  }

  if (installed) {
    // Never downgrade, never switch source, never touch non-updatable bundles.
    if (current.update === 'registry' && typeof pm.updateBundle === 'function' && isNewer(v.version, installed)) {
      try {
        const update = await pm.updateBundle(v.name, v.version)
        const result = pluginResult(update?.result, '升级')
        if (update?.step !== 'install' || !['applied', 'restart-required'].includes(update.result?.application)) return { ...result, applied: false }
        if (current.enabled !== v.enabled) {
          try { const state = await syncEnabled(); result.restartRequired ||= state.restartRequired; if (state.warning) result.warning = [result.warning, state.warning].filter(Boolean).join('；') }
          catch (e) { result.warning = [result.warning, '版本已升级，启用状态未恢复：' + errText(e)].filter(Boolean).join('；') }
        }
        return result
      } catch (e) {
        return { applied: false, warning: `插件升级失败：${errText(e)}${RACE_NOTE}` }
      }
    }
    return {
      applied: false,
      warning: `版本冲突：目标已安装 ${v.name}@${installed}，无法安全降级或跨来源切换；请手动处理${RACE_NOTE}`,
    }
  }

  try {
    const result = await pm.installBundle(v.spec, {
      saveExact: true,
      enabled: v.enabled,
      expected: { name: v.name, version: v.version },
    })
    return pluginResult(result, '安装')
  } catch (e) {
    return { applied: false, warning: `插件安装失败：${errText(e)}${RACE_NOTE}` }
  }
}

async function applySettings(ctx, item) {
  const settings = ctx?.settings
  if (!settings || typeof settings.describe !== 'function' || typeof settings.update !== 'function') {
    return { applied: false, warning: '当前设备不支持设置导入' }
  }
  // FIX: interface / account / model configuration is device-bound. Restoring
  // it from another device can point the host at an unauthenticated provider
  // (e.g. a DeepSeek account returning 403) or install an aggressive model-list
  // refresh interval, which spins the listing cache and can crash the host.
  if (RUNTIME_SETTING_NS.test(item.key)) {
    return { applied: false, warning: '该项属于本机接口/账号/模型配置，按设备绑定策略跳过' }
  }
  const descriptors = settings.describe({ redactSecrets: true })
  const current = Array.isArray(descriptors) ? descriptors.find((d) => isPlain(d) && d.ns === item.key) : null
  if (!current) return { applied: false, warning: '目标设备没有对应的设置项' }
  if (Array.isArray(current.secrets) && current.secrets.length) {
    return { applied: false, warning: '该项含敏感字段，已跳过' }
  }
  // Strip runtime fields defensively: older backups may still carry them.
  const patch = portableSettingPatch(item.value)
  if (!Object.keys(patch).length) return { applied: false, warning: '该项仅含设备绑定字段，已跳过' }
  if (equalJson(current.user, patch)) return { applied: false }
  try {
    await settings.update(item.key, patch, current.revision)
    return { applied: true }
  } catch (e) {
    if (e?.code === 'SETTINGS_CONFLICT') {
      return { applied: false, warning: '设置在目标设备已变更，请重新预检后再导入' }
    }
    return { applied: false, warning: `设置写入失败：${errText(e)}` }
  }
}

async function applyModel(ctx, item) {
  const model = ctx?.agentDefaultModel
  if (!model || typeof model.saveSelection !== 'function' || typeof model.currentSelection !== 'function') {
    return { applied: false, warning: '当前设备不支持默认模型设置' }
  }
  const current = model.currentSelection()
  const wanted = item.value
  if (current && current.provider === wanted.provider && current.model === wanted.model &&
      (current.reasoningEffort || undefined) === (wanted.reasoningEffort || undefined)) {
    return { applied: false }
  }
  // FIX: never switch the default provider on import. Model endpoints and
  // account/login state are device-bound; switching to a provider whose
  // account is not authenticated on this device (e.g. returns 403) spins the
  // model-listing refresh loop and can crash the host. Only apply a model
  // change WITHIN the current provider; cross-provider switches are skipped.
  if (current && current.provider && current.provider !== wanted.provider) {
    return { applied: false, warning: `已跳过跨供应商默认模型切换（本机 ${current.provider} → 备份 ${wanted.provider}）；请在 DSH 设置中手动更改` }
  }
  try {
    await model.saveSelection({ ...wanted })
    return { applied: true }
  } catch (e) {
    return { applied: false, warning: `默认模型保存失败：${errText(e)}` }
  }
}

/** Apply a validated item. This is the only exported function that mutates DSH. */
export async function applyVirtual(ctx, item, options = {}) {
  validateVirtual(item) // defense in depth: never apply an unvalidated backup row
  if (item.category === 'plugins') return applyPlugin(ctx, item, options.allowPlugins)
  if (item.category === 'settings') return applySettings(ctx, item)
  return applyModel(ctx, item)
}

export default { scanVirtual, applyVirtual, validateVirtual }
