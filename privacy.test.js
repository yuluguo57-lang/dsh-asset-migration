import test from 'node:test'
import assert from 'node:assert/strict'
import {
  sanitizeText, sanitizeBuffer, isTextBuffer, backfillText,
  retainedPlaceholderCounts,
} from './privacy.js'

test('sanitizeText redacts a Windows user path, preserving the subpath', () => {
  const r = sanitizeText('cwd=C:\\Users\\alice\\Work\\repo')
  assert.equal(r.text, 'cwd=<用户目录>\\Work\\repo')
  assert.equal(r.redactions, 1)
})

test('sanitizeText redacts a Unix home path', () => {
  const r = sanitizeText('home=/home/bob/notes.txt')
  assert.equal(r.text, 'home=<用户目录>/notes.txt')
  assert.ok(r.redactions >= 1)
})

test('sanitizeText redacts a secret assignment value only', () => {
  const r = sanitizeText('apiKey: "abcdefghijklmnop"')
  assert.equal(r.text, 'apiKey: "<已移除的密钥>"')
  assert.equal(r.redactions, 1)
})

test('sanitizeText redacts a bare API key', () => {
  const r = sanitizeText('key=sk-' + 'a'.repeat(24))
  assert.equal(r.text, 'key=<已移除的密钥>')
  assert.equal(r.redactions, 1)
})

test('sanitizeText protects URLs and shebangs', () => {
  const url = 'https://example.com/Users/alice/secret'
  const r = sanitizeText(url)
  assert.equal(r.text, url)
  assert.equal(r.redactions, 0)
  const shebang = '#!/usr/bin/env /home/alice/node\necho hi'
  const r2 = sanitizeText(shebang)
  assert.ok(r2.text.startsWith('#!'))
})

test('sanitizeText does not break repeated adjacent matches', () => {
  const r = sanitizeText('C:\\Users\\a\\x and C:\\Users\\b\\y')
  assert.ok(!r.text.includes('Users'))
  assert.ok(r.text.includes('<用户目录>'))
})

test('sanitizeBuffer keeps JSON valid', () => {
  const obj = { path: 'C:\\Users\\alice\\repo', apiKey: 'abcdefghijklmnop' }
  const buf = Buffer.from(JSON.stringify(obj), 'utf8')
  const r = sanitizeBuffer(buf, 'config.json')
  assert.ok(r.redactions >= 2)
  const parsed = JSON.parse(r.bytes.toString('utf8'))
  assert.equal(parsed.path, '<用户目录>\\repo')
  assert.equal(parsed.apiKey, '<已移除的密钥>')
})

test('sanitizeBuffer keeps JSONL line count', () => {
  const lines = [
    JSON.stringify({ p: '/home/alice/a' }),
    JSON.stringify({ p: '/home/bob/b' }),
  ].join('\n')
  const r = sanitizeBuffer(Buffer.from(lines, 'utf8'), 'log.jsonl')
  assert.ok(r.redactions >= 2)
  const out = r.bytes.toString('utf8').split('\n')
  assert.equal(out.length, 2)
  for (const line of out) JSON.parse(line)
})

test('sanitizeBuffer falls back to original on malformed input', () => {
  const buf = Buffer.from('C:\\Users\\alice\\a', 'utf8')
  const r = sanitizeBuffer(buf, 'notes.txt')
  assert.ok(Buffer.isBuffer(r.bytes))
})

test('isTextBuffer distinguishes text from binary', () => {
  assert.equal(isTextBuffer(Buffer.from('hello world\n')), true)
  assert.equal(isTextBuffer(Buffer.from([0, 1, 2, 3, 0, 255])), false)
})

test('backfillText restores home and username placeholders only', () => {
  const r = backfillText('<用户目录>/x/<用户名>/y', 'C:\\Users\\alice', 'alice')
  assert.equal(r.text, 'C:\\Users\\alice/x/alice/y')
  assert.equal(r.backfilled, 2)
  const kept = backfillText('<本机路径>/x')
  assert.equal(kept.text, '<本机路径>/x')
  assert.equal(kept.backfilled, 0)
})

test('retainedPlaceholderCounts counts only non-backfill placeholders', () => {
  const counts = retainedPlaceholderCounts('<本机路径> and <已移除的密钥> and <本机路径>')
  assert.equal(counts.get('<本机路径>'), 2)
  assert.equal(counts.get('<已移除的密钥>'), 1)
  assert.equal(counts.has('<用户目录>'), false)
})
