import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { SnapshotStore, chunkBounds, CHUNKER, defaultBackupRoot, MAX_ITEM } from './backup.js'

async function makeStore(t, opts = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-backup-test-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  return { root: path.join(tmp, 'store'), tmp }
}

const fileItem = (name, bytes) => ({
  id: `skills:skills-${name}`, category: 'skills', kind: 'file', label: name,
  root: 'agents', relative: `skills/${name}`, bytes,
})
const virtualItem = (id, value) => ({ id, category: 'settings', kind: 'virtual', label: id, value })

/** Deterministic pseudo-random bytes: real data cuts differently every chunk. */
function noise(n, seed = 12345) {
  const b = Buffer.alloc(n)
  let s = seed >>> 0
  for (let i = 0; i < n; i++) { s = (Math.imul(s, 1103515245) + 12345) >>> 0; b[i] = s >>> 24 }
  return b
}

test('chunk boundaries are content-defined: an insertion does not shift the tail', () => {
  const base = noise(3 * 1024 * 1024)
  const shifted = Buffer.concat([Buffer.from('INSERTED'), base])

  const a = chunkBounds(base), b = chunkBounds(shifted)
  for (const [s, e] of a) assert.ok(e - s <= CHUNKER.max)
  assert.ok(a.length >= 4, `chunker produced only ${a.length} chunks`)

  const setA = new Set(a.map(([s, e]) => base.subarray(s, e).toString('hex')))
  const shared = b.map(([s, e]) => shifted.subarray(s, e).toString('hex')).filter(x => setA.has(x)).length
  assert.ok(shared >= b.length - 3, `an insertion at the front must leave almost every chunk intact (${shared}/${b.length})`)
})

test('unchanged content writes no chunks the second time', async t => {
  const { root } = await makeStore(t)
  const store = new SnapshotStore(root)
  const bytes = Buffer.from('x'.repeat(700 * 1024))
  const first = await store.createSnapshot({ items: [fileItem('a.md', bytes)] })
  assert.ok(first.written > 0)
  const second = await store.createSnapshot({ items: [fileItem('a.md', bytes)] })
  assert.equal(second.written, 0, 'the same bytes must dedup to zero new chunk bytes')
  assert.equal(second.deduped, bytes.length)
})

test('appending to a session log only stores the tail', async t => {
  const { root } = await makeStore(t)
  const store = new SnapshotStore(root)
  const head = noise(4 * 1024 * 1024)
  const base = await store.createSnapshot({ items: [fileItem('s.jsonl', head)] })

  const tail = Buffer.concat([head, Buffer.from('{"type":"appended","n":1}\n')])
  const grown = await store.createSnapshot({ items: [fileItem('s.jsonl', tail)] })
  // Only the file's trailing partial chunk plus the appended bytes can be new:
  // the bound is one chunk, not a percentage of the file.
  assert.ok(grown.written <= CHUNKER.max + 4096, `appending should write at most one chunk, wrote ${grown.written} bytes`)
  assert.ok(grown.deduped > head.length * 0.9, `most of the file should dedup, got ${grown.deduped}`)
  assert.notEqual(base.id, grown.id)
})

test('a snapshot round-trips byte for byte, sessions included', async t => {
  const { root } = await makeStore(t)
  const store = new SnapshotStore(root)
  const payload = Buffer.from('---\nname: portable\n---\nbody')
  const created = await store.createSnapshot({
    items: [fileItem('SKILL.md', payload), virtualItem('settings:theme', { theme: 'dark' })],
    source: { dshVersion: '0.2.2-rc.5' },
  })
  const bundle = await store.materialize(created.id)
  assert.equal(bundle.items.length, 2)
  const file = bundle.items.find(i => i.kind === 'file')
  assert.equal(file.bytes.toString('utf8'), payload.toString('utf8'))
  assert.equal(file.relative, 'skills/SKILL.md')
  assert.deepEqual(bundle.items.find(i => i.kind === 'virtual').value, { theme: 'dark' })
  assert.equal(bundle.source.dshVersion, '0.2.2-rc.5')
})

test('a truncated chunk is caught by the data verification', async t => {
  const { root } = await makeStore(t)
  const store = new SnapshotStore(root)
  const created = await store.createSnapshot({ items: [fileItem('big.bin', Buffer.alloc(600 * 1024, 7))] })
  const clean = await store.verify(created.id)
  assert.equal(clean.ok, true, JSON.stringify(clean.problems))

  // Corrupt one chunk on disk, keeping its name; only read-data can notice.
  const tree = JSON.parse(await fs.readFile(path.join(store.snapshotPath(created.id), 'tree.json'), 'utf8'))
  const chunkId = tree.items[0].chunks[0][0]
  const file = store.chunkPath(chunkId)
  const body = await fs.readFile(file)
  body[body.length - 1] ^= 0xff
  await fs.writeFile(file, body)

  const structural = await store.verify(created.id, { readData: false })
  assert.equal(structural.ok, true, 'structure check cannot see corruption; that is the point')
  const deep = await store.verify(created.id)
  assert.equal(deep.ok, false)
  assert.match(String(deep.problems[0].reason), /分块|摘要|校验/)
})

test('an uncommitted snapshot directory is not listed', async t => {
  const { root } = await makeStore(t)
  const store = new SnapshotStore(root)
  await store.createSnapshot({ items: [fileItem('a.md', Buffer.from('a'))] })
  const orphan = path.join(store.snapsDir, '20200101-000000-abcd')
  await fs.mkdir(orphan, { recursive: true })
  await fs.writeFile(path.join(orphan, 'tree.json'), '{}')
  const list = await store.list()
  assert.equal(list.length, 1, 'a tree without a manifest is not a snapshot')
})

test('retention keeps one per day and never empties the history', async t => {
  const { root } = await makeStore(t)
  let clock = Date.parse('2026-12-01T09:00:00Z')
  const store = new SnapshotStore(root, { now: () => new Date(clock) })
  const ids = []
  for (let day = 0; day < 10; day++) {
    for (let hour = 0; hour < 2; hour++) {
      clock = Date.parse('2026-12-01T09:00:00Z') + day * 86400000 + hour * 3600000
      const r = await store.createSnapshot({ items: [fileItem('a.md', Buffer.from('v' + ids.length))] })
      ids.push(r.id)
    }
  }
  assert.equal((await store.list()).length, 20)
  const dry = await store.prune({ keepLast: 0, keepDaily: 3, keepWeekly: 0, keepMonthly: 0, keepPinned: false, dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.kept, 3, 'three buckets should keep three snapshots')
  assert.equal(dry.dropped, 17)
  assert.equal((await store.list()).length, 20, 'a dry run must not delete anything')

  const real = await store.prune({ keepLast: 0, keepDaily: 3, keepWeekly: 0, keepMonthly: 0, keepPinned: false })
  assert.equal(real.dropped, 17)
  assert.equal((await store.list()).length, 3)
  await assert.rejects(store.prune({ keepLast: 0, keepDaily: 0, keepWeekly: 0, keepMonthly: 0, keepPinned: false }), /拒绝/)
})

test('pinning protects a snapshot while a label alone does not', async t => {
  const { root } = await makeStore(t)
  let clock = Date.parse('2026-01-01T09:00:00Z')
  const store = new SnapshotStore(root, { now: () => new Date(clock) })
  const named = await store.createSnapshot({ items: [fileItem('a.md', Buffer.from('one'))], label: '只是备注' })
  const pinned = await store.createSnapshot({ items: [fileItem('a.md', Buffer.from('two'))], label: '真正保留' })
  for (let i = 0; i < 5; i++) {
    clock += 86400000
    await store.createSnapshot({ items: [fileItem('a.md', Buffer.from('v' + i))] })
  }
  // Pin after the fact: naming and pinning are separate decisions.
  await store.update(pinned.id, { pinned: true })

  const before = await store.describe()
  assert.equal(before.snapshots.length, 7)
  assert.equal(before.snapshots.find(s => s.id === pinned.id).pinned, true)
  assert.equal(before.snapshots.find(s => s.id === named.id).pinned, false)

  const res = await store.prune({ keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 })
  // Only the explicit pin plus `keepLast` survive; a note is not a protection.
  assert.equal(res.kept, 2)
  assert.equal(res.dropped, 5)
  const after = await store.describe()
  assert.ok(after.snapshots.some(s => s.id === pinned.id), 'a pinned snapshot must survive every prune')
  assert.ok(!after.snapshots.some(s => s.id === named.id), 'a labelled but unpinned snapshot is still retention-eligible')
  assert.ok(after.snapshots.every(s => s.uniqueBytes > 0), 'each of the two holds content the other does not')
})

test('update only rewrites the manifest, never the tree or the chunks', async t => {
  const { root } = await makeStore(t)
  const store = new SnapshotStore(root)
  const made = await store.createSnapshot({ items: [fileItem('a.md', Buffer.from('body'))] })
  const tree = path.join(root, 'snapshots', made.id, 'tree.json')
  const treeBefore = await fs.readFile(tree)
  const renamed = await store.update(made.id, { label: '  备注  ' })
  assert.equal(renamed.label, '  备注  ')
  assert.equal(renamed.pinned, false)
  assert.deepEqual(await fs.readFile(tree), treeBefore, 'the index must be byte-identical after a rename')
  const restored = await store.materialize(made.id)
  assert.equal(restored.items[0].bytes.toString(), 'body')

  await assert.rejects(store.update(made.id, { label: 42 }), /必须是文本/)
  await assert.rejects(store.update('20260101-090000-0000', { label: 'x' }), /不存在/)
})

test('oversized and missing payloads are refused', async t => {
  const { root } = await makeStore(t)
  const store = new SnapshotStore(root)
  await assert.rejects(store.createSnapshot({ items: [{ ...fileItem('huge', Buffer.alloc(0)), bytes: Buffer.alloc(MAX_ITEM + 1) }] }), /64 MiB/)
  await assert.rejects(store.createSnapshot({ items: [{ id: 'a:b', category: 'skills', kind: 'file', label: 'x', root: 'agents', relative: 'skills/x' }] }), /缺少内容/)
  await assert.rejects(store.createSnapshot({ items: [] }), /没有可备份/)
})

test('the default root lives outside DSH_HOME', () => {
  const home = path.resolve('/home/u/.dsh')
  const root = defaultBackupRoot(home)
  assert.ok(!root.startsWith(home + path.sep), `root ${root} must not be inside ${home}`)
  assert.equal(root, path.resolve('/home/u/.dsh-asset-migration-backups'))
})

test('a store with different chunker params refuses to open', async t => {
  const { root } = await makeStore(t)
  const store = new SnapshotStore(root)
  await store.open()
  const doc = JSON.parse(await fs.readFile(store.storeFile, 'utf8'))
  doc.chunker = { ...doc.chunker, mask: 0xfffff }
  await fs.writeFile(store.storeFile, JSON.stringify(doc))
  const other = new SnapshotStore(root)
  await assert.rejects(other.open(), /分块参数/)
})
