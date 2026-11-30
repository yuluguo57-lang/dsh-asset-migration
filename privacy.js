/**
 * privacy.js — optional, additive export sanitisation and import backfill.
 *
 * This module is NEVER called unless the exporting user explicitly opts in
 * (`sanitize: true`). When it is called, it works on IN-PACK COPIES only: the
 * source asset is never modified. Only text files are touched; every change
 * is validated (JSON / JSONL must still parse, line count and indentation must
 * be unchanged) and any failure falls back to the original bytes verbatim.
 *
 * Patterns and guarantees follow the dsh-packer reference implementation so
 * that a sanitised backup can be restored without breaking file structure.
 */

import path from 'node:path'
import { homedir } from 'node:os'

// Characters that must never appear inside a replaced span: replacing a value
// containing them would change the structure of JSON/YAML/JS. ':' is
// deliberately allowed so a Windows drive (`C:`) can be matched.
const UNSAFE_CHARS = /["'`{}[\],|#&*!<>]/ // eslint-disable-line no-useless-escape

const PLACEHOLDER = Object.freeze({
  path: '<本机路径>',
  userpath: '<用户目录>',
  unc: '<UNC路径>',
  unix: '<Unix路径>',
  credential: '<已移除的密钥>',
  key: '<已移除的密钥>',
})
export const PLACEHOLDER_HOME = '<用户目录>'
export const PLACEHOLDER_USER = '<用户名>'
export const RETAINED_PLACEHOLDERS = Object.freeze([
  '<本机路径>', '<UNC路径>', '<Unix路径>', '<已移除的密钥>',
])
export const KIND_PLACEHOLDER = PLACEHOLDER

const PATH_TAIL = String.raw`[^\s"'<>|?*{}[\],;()#&!` + '`' + ']'

// Sanitisation order matters: the user-directory rule runs FIRST so
// `C:\Users\me\a\b` becomes `<用户目录>\a\b` rather than `<本机路径>`.
function defaultRules() {
  return [
    {
      id: 'user-path', kind: 'userpath', ph: PLACEHOLDER.userpath,
      re: new RegExp(
        String.raw`(?:[A-Za-z]:(?:\\{1,2}|\/(?!\/))Users(?:\\{1,2}|\/)|\/(?:home|Users)\/)`
        + String.raw`[^\s"'<>\\/:]+((?:[\\/]{1,2}` + PATH_TAIL + String.raw`+)*)`,
        'g',
      ),
      spanOf: (m) => m[0].slice(0, m[0].length - (m[1] || '').length),
      rebuild: (m, ph) => ph + (m[1] || ''),
    },
    {
      id: 'abs-path', kind: 'path', ph: PLACEHOLDER.path,
      re: new RegExp(String.raw`[A-Za-z]:(?:\\{1,2}|\/(?!\/))` + PATH_TAIL + String.raw`+`, 'g'),
    },
    {
      id: 'unc-path', kind: 'unc', ph: PLACEHOLDER.unc,
      re: new RegExp(String.raw`\\{2,4}[A-Za-z0-9._$-]+\\{1,2}` + PATH_TAIL + String.raw`+`, 'g'),
    },
    {
      id: 'unix-path', kind: 'unix', ph: PLACEHOLDER.unix,
      // Home directory only: /usr, /etc, /var, /tmp are intentionally skipped
      // so shebangs and system paths are not mangled.
      re: new RegExp(String.raw`(?<![\w.-])\/(?:home|Users|root)\/` + PATH_TAIL + String.raw`+`, 'g'),
    },
    {
      id: 'credential', kind: 'credential', ph: PLACEHOLDER.credential,
      // The optional ["']? before [:=] lets the same rule match both YAML
      // (`apiKey: value`) and JSON (`"apiKey": "value"`).
      re: /((?:api[_-]?key|apikey|access[_-]?key|secret|password|passwd|token|bearer|authorization|credential)["']?[ \t]*[:=][ \t]*["']?)([A-Za-z0-9_\-./+=]{8,})(["']?)/gi,
      spanOf: (m) => String(m[2] ?? ''),
      rebuild: (m, ph) => `${m[1]}${ph}${m[3] || ''}`,
    },
    {
      id: 'key-shape', kind: 'key', ph: PLACEHOLDER.key,
      re: /(?:\bsk-[A-Za-z0-9_-]{16,}|\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bglpat-[A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g,
    },
  ]
}

const SHEBANG_RE = /^#![^\n]*/gm
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>|]+/gi

function protectedRanges(text) {
  const ranges = []
  for (const re of [SHEBANG_RE, URL_RE]) {
    re.lastIndex = 0
    let m
    while ((m = re.exec(text)) !== null) {
      if (!m[0]) { re.lastIndex++; continue }
      ranges.push({ start: m.index, end: m.index + m[0].length, reason: re === URL_RE ? 'URL' : 'shebang 行' })
    }
  }
  return ranges
}
function inProtected(ranges, start, end) {
  return ranges.find((r) => start < r.end && end > r.start)
}

/** Leftmost, non-overlapping single pass. A preserved subpath is never rescanned. */
function collectHits(text, rules, ranges) {
  const hits = []
  let cursor = 0
  while (cursor < text.length) {
    let best = null
    for (const rule of rules) {
      rule.re.lastIndex = cursor
      const m = rule.re.exec(text)
      if (!m || m[0] === '') continue
      if (best === null || m.index < best.m.index) best = { rule, m }
    }
    if (!best) break
    const { rule, m } = best
    const start = m.index
    const end = start + m[0].length
    const guard = inProtected(ranges, start, end)
    hits.push({ rule, m, start, end, skipped: guard ? { reason: `位于${guard.reason}` } : null })
    cursor = end
  }
  return hits
}

/**
 * Sanitise one UTF-8 string. Returns { text, redactions, skipped }.
 * Never throws: anything ambiguous is skipped with a recorded reason.
 */
export function sanitizeText(original) {
  const ranges = protectedRanges(original)
  const rules = defaultRules()
  const hits = collectHits(original, rules, ranges)
  const skipped = []
  let out = ''
  let cursor = 0
  let redactions = 0
  for (const hit of hits) {
    out += original.slice(cursor, hit.start)
    cursor = hit.end
    if (hit.skipped) { skipped.push(hit.skipped.reason); out += hit.m[0]; continue }
    const { rule, m } = hit
    const span = rule.spanOf ? String(rule.spanOf(m) ?? '') : m[0]
    if (!span) { out += m[0]; continue }
    if (/[\r\n]/.test(m[0])) { skipped.push('命中跨行'); out += m[0]; continue }
    if (UNSAFE_CHARS.test(span)) { skipped.push('命中含语法结构字符'); out += m[0]; continue }
    out += rule.rebuild ? rule.rebuild(m, rule.ph) : rule.ph
    redactions++
  }
  out += original.slice(cursor)
  return { text: out, redactions, skipped }
}

function validateStructured(text, ext) {
  if (ext === '.json') {
    try { JSON.parse(text); return null } catch (e) { return `JSON.parse 失败：${e.message}` }
  }
  if (ext === '.jsonl' || ext === '.ndjson') {
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue
      try { JSON.parse(lines[i]) } catch (e) { return `第 ${i + 1} 行 JSON.parse 失败：${e.message}` }
    }
  }
  return null
}
function sameLineShape(a, b) {
  const la = a.split('\n')
  const lb = b.split('\n')
  if (la.length !== lb.length) return false
  for (let i = 0; i < la.length; i++) {
    const ia = (/^[ \t]*/.exec(la[i]) || [''])[0]
    const ib = (/^[ \t]*/.exec(lb[i]) || [''])[0]
    if (ia !== ib) return false
  }
  return true
}

/**
 * Sanitise one Buffer for inclusion in a pack. Returns
 * { bytes, redactions, warnings } — `bytes` is the ORIGINAL buffer whenever
 * the change could not be proven safe.
 */
export function sanitizeBuffer(buf, rel) {
  // Non-UTF8 or empty: never touch.
  if (!Buffer.isBuffer(buf) || !buf.length) return { bytes: buf, redactions: 0, warnings: [] }
  const original = buf.toString('utf8')
  if (!Buffer.from(original, 'utf8').equals(buf)) {
    return { bytes: buf, redactions: 0, warnings: [`已跳过脱敏（不是合法 UTF-8 文本）：${rel}`] }
  }
  const { text, redactions, skipped } = sanitizeText(original)
  const warnings = skipped.map((reason) => `已跳过 1 处脱敏（${reason}）：${rel}`)
  if (redactions === 0) return { bytes: buf, redactions: 0, warnings }
  const ext = path.extname(rel).toLowerCase()
  const reason = validateStructured(text, ext)
  if (reason || !sameLineShape(original, text)) {
    return { bytes: buf, redactions: 0, warnings: [...warnings, `脱敏后校验失败，已回退原文：${rel}`] }
  }
  return { bytes: Buffer.from(text, 'utf8'), redactions, warnings }
}

/** Is this file worth attempting to sanitise? Binary files are left alone. */
export function isTextBuffer(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return false
  const sample = buf.subarray(0, Math.min(buf.length, 8192))
  // NUL bytes or a high ratio of non-printable control bytes => treat as binary.
  let controls = 0
  for (const b of sample) {
    if (b === 0) return false
    if (b < 9 || (b > 13 && b < 32)) controls++
  }
  return controls / sample.length < 0.05
}

/** Replace the two auto-backfillable placeholders on the target machine. */
export function backfillText(text, home = homedir(), username = path.basename(homedir()), opts = {}) {
  if (typeof text !== 'string' || !text) return { text, backfilled: 0 }
  // In JSON/JSONL the surrounding text uses escaped backslashes, so the
  // injected home must be escaped the same way or JSON.parse would fail.
  const esc = opts.json === true ? s => String(s).replace(/\\/g, '\\\\') : s => String(s)
  const homeParts = text.split(PLACEHOLDER_HOME)
  const homeHits = homeParts.length - 1
  let out = homeParts.join(esc(home))
  const userParts = out.split(PLACEHOLDER_USER)
  const userHits = userParts.length - 1
  out = userParts.join(esc(username))
  return { text: out, backfilled: homeHits + userHits }
}

export function retainedPlaceholderCounts(text) {
  const counts = new Map()
  for (const ph of RETAINED_PLACEHOLDERS) {
    const n = text.split(ph).length - 1
    if (n > 0) counts.set(ph, n)
  }
  return counts
}

export default {
  sanitizeText, sanitizeBuffer, isTextBuffer, backfillText,
  retainedPlaceholderCounts, KIND_PLACEHOLDER, RETAINED_PLACEHOLDERS,
}
