/**
 * client-load.test.js — the browser bundle must survive evaluation inside the
 * DSH client's module loader.
 *
 * `client.js` is not an ES module: it calls `window.__ModuleLoader__.load({ id,
 * factory })` and asks that factory for `react`. Text-level tests
 * (`i18n.test.js`) cannot catch a ReferenceError thrown while the module body
 * runs, or a factory that returns no `apply()`. Both failures show up in the
 * shipped app as a sidebar entry that silently does nothing, so this test loads
 * the real file against a React stub and asserts the registration shape.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

/** The narrowest React surface the bundle touches at load time. */
function reactStub() {
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useRef: v => ({ current: v }),
    useMemo: f => f(),
    useCallback: f => f,
    useContext: () => ({}),
    createContext: v => ({ Provider: 'Provider', _default: v }),
    useReducer: (r, i) => [i, () => {}],
    useLayoutEffect: () => {},
    Fragment: 'Fragment',
    memo: f => f,
  }
}

/** Evaluate client.js and return what it handed to the module loader. */
function load() {
  const captured = []
  const prevWindow = globalThis.window
  globalThis.window = {
    __ModuleLoader__: { load: mod => { captured.push(mod); return mod } },
  }
  try {
    new Function(src)()
  } finally {
    globalThis.window = prevWindow
  }
  assert.equal(captured.length, 1, 'client.js must call __ModuleLoader__.load exactly once')
  return captured[0]
}

test('client.js loads and registers the expected module id', () => {
  const mod = load()
  assert.equal(mod.id, 'dsh-asset-migration')
  assert.equal(typeof mod.factory, 'function')
})

test('the plugin factory returns an apply() and keeps its inject list', () => {
  const mod = load()
  const asked = []
  const plugin = mod.factory(name => {
    asked.push(name)
    if (name === 'react') return reactStub()
    throw new Error('unexpected require(' + name + ')')
  })
  assert.deepEqual(asked, ['react'], 'the bundle must only require react')
  assert.equal(typeof plugin.apply, 'function')
  assert.ok(Array.isArray(plugin.inject), 'plugin.inject must be an array')
  for (const name of ['slots', 'locale']) {
    assert.ok(plugin.inject.includes(name), 'inject lost `' + name + '`')
  }
})

test('the bundle registers no slot before apply() runs', () => {
  // Registration is deferred to apply(); a top-level slot call would run before
  // the Cordis context exists and would be the classic "entry does nothing" bug.
  const body = src.slice(0, src.indexOf('factory(require)'))
  assert.equal(/slots\.(register|inject)/.test(body), false)
})
