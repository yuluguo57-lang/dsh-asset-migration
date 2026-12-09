/**
 * i18n.test.js — the two dictionaries in ./client.js must stay in lockstep.
 *
 * `client.js` is a browser bundle (`window.__ModuleLoader__.load`) so it cannot
 * be imported to inspect the dictionaries; they are read as source text. That
 * is the same trick the panel uses at runtime, just from the other side, and it
 * keeps a missing or misspelled key from shipping as a raw `snap.something`
 * string on screen.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

/**
 * Parse one dictionary literal. Keys appear bare (`panel: '...'`), single- or
 * double-quoted, and several often share a line, so the pattern cannot be
 * anchored to line starts.
 */
function dict(startMarker) {
  const start = src.indexOf(startMarker)
  assert.notEqual(start, -1, `missing dictionary: ${startMarker}`)
  const end = src.indexOf('\n    };', start)
  assert.notEqual(end, -1, `unterminated dictionary: ${startMarker}`)
  const body = src.slice(start + startMarker.length, end)
  const map = new Map()
  const dups = []
  const re = /(?:^|[,{\s])(?:'([A-Za-z][\w.]*)'|"([A-Za-z][\w.]*)"|([A-Za-z][\w.]*))\s*:\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/g
  let m
  while ((m = re.exec(body))) {
    const key = m[1] ?? m[2] ?? m[3]
    if (map.has(key)) dups.push(key)
    map.set(key, m[4].slice(1, -1))
  }
  return { map, dups }
}

const zh = dict('const zh = {')
const en = dict('const en = {')

/** Placeholder signature, order-insensitive: `{n} of {size}` == `{size} of {n}`. */
const ph = s => [...s.matchAll(/\{(\w+)\}/g)].map(x => x[1]).sort().join(',')

test('both dictionaries define the same keys, with no duplicates', () => {
  assert.deepEqual(zh.dups, [], 'duplicate keys in zh')
  assert.deepEqual(en.dups, [], 'duplicate keys in en')
  assert.ok(zh.map.size > 0, 'zh dictionary parsed empty')
  const zhOnly = [...zh.map.keys()].filter(k => !en.map.has(k))
  const enOnly = [...en.map.keys()].filter(k => !zh.map.has(k))
  assert.deepEqual(zhOnly, [], 'keys only in zh')
  assert.deepEqual(enOnly, [], 'keys only in en')
})

test('every translation uses the same placeholders as its Chinese original', () => {
  const bad = [...zh.map.keys()]
    .filter(k => en.map.has(k) && ph(zh.map.get(k)) !== ph(en.map.get(k)))
    .map(k => `${k}: zh{${ph(zh.map.get(k))}} en{${ph(en.map.get(k))}}`)
  assert.deepEqual(bad, [], 'placeholder mismatch')
})

test('no translation is blank', () => {
  const blank = [...zh.map, ...en.map].filter(([, v]) => v.trim() === '').map(([k]) => k)
  assert.deepEqual(blank, [], 'blank translations')
})

test('every literal t() key resolves to a real entry', () => {
  const calls = [...src.matchAll(/\bt\('([A-Za-z][\w.]*)'/g)].map(m => m[1])
  assert.ok(calls.length > 0, 'no t() calls found — the pattern drifted')

  // Keys reached through concatenation (`t('import.dep.' + name)`) have no
  // single literal to look up; they are checked as a prefix family instead, so
  // a typo in the static half still fails.
  const dynamic = [...new Set([...src.matchAll(/t\('([A-Za-z][\w.]*)'\s*\+/g)].map(m => m[1]))]
  const isDynamic = k => dynamic.some(p => k.startsWith(p))

  const missing = [...new Set(calls.filter(k => !zh.map.has(k) && !isDynamic(k)))]
  assert.deepEqual(missing, [], 't() keys with no dictionary entry')

  const broken = dynamic.filter(p => ![...zh.map.keys()].some(k => k.startsWith(p) && k !== p))
  assert.deepEqual(broken, [], 'dynamic prefixes with no members')
})
