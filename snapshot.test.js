import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { makeEngine } from './engine.js'

const roots = where => ({ home: where, profile: path.join(where, 'profiles', 'desktop'), agents: path.join(where, '.agents'), deliverables: path.join(where, 'migration-deliverables') })
const ctx = { pluginManager: { listBundles: async () => [], listPlugins: async () => [] } }

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-snap-test-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const a = roots(path.join(tmp, 'a'))
  for (const r of [a]) await fs.mkdir(path.join(r.agents, 'skills', 'portable'), { recursive: true })
  return { tmp, a, store: path.join(tmp, 'snapshots') }
}
const skill = r => path.join(r.agents, 'skills', 'portable', 'SKILL.md')
const put = (r, v) => fs.writeFile(skill(r), v)

test('a snapshot becomes a bundle the ordinary preview/apply pipeline can restore', async t => {
  const { a, store } = await fixture(t)
  await put(a, '---\nname: portable\n---\noriginal body')
  const engine = makeEngine(ctx, a, { backupRoot: store })

  const made = await engine.snapshotCreate({ categories: ['skills'], label: '还原点 A' })
  assert.equal(made.items, 1)
  assert.ok(made.bytes > 0)
  assert.match(made.id, /^\d{8}-\d{6}-[0-9a-f]{4}$/)

  const list = await engine.snapshotList()
  assert.equal(list.snapshots.length, 1)
  assert.equal(list.snapshots[0].label, '还原点 A')
  assert.equal(list.root, store)

  // Change the live file, then confirm the preflight sees a conflict.
  await put(a, 'locally changed')
  const pre = await engine.snapshotPreview(made.id)
  assert.equal(pre.public.counts.conflict, 1)
  assert.equal(await fs.readFile(skill(a), 'utf8'), 'locally changed', 'preflight must not write')

  const id = pre.public.conflicts[0].id
  const trusted = await engine.snapshotRestore(made.id, undefined, { [id]: 'incoming' }, false)
  assert.equal(trusted.applied, 1)
  assert.match(await fs.readFile(skill(a), 'utf8'), /original body$/)
  assert.ok(trusted.rollbackId, 'a restore must leave the previous bytes recoverable')
  assert.equal(await fs.readFile(path.join(a.home, trusted.rollbackId, 'agents', 'skills', 'portable', 'SKILL.md'), 'utf8'), 'locally changed')
})

test('a restore first captures the state it is about to replace', async t => {
  const { a, store } = await fixture(t)
  await put(a, 'good')
  const engine = makeEngine(ctx, a, { backupRoot: store })
  const made = await engine.snapshotCreate({ categories: ['skills'], label: '已知良好' })

  // The user breaks the file and then restores the good snapshot. The state
  // being sacrificed is "broken", which nobody would otherwise have kept.
  await put(a, 'broken-now')
  const pre = await engine.snapshotPreview(made.id)
  const id = pre.public.conflicts[0].id
  const res = await engine.snapshotRestore(made.id, undefined, { [id]: 'incoming' }, false)
  assert.equal(res.applied, 1)
  assert.ok(res.safetySnapshot, 'a restore must leave an undo point')
  assert.match(await fs.readFile(skill(a), 'utf8'), /^good$/)

  // The undo point really is a usable snapshot of the pre-restore state.
  const list = await engine.snapshotList()
  const safety = list.snapshots.find(s => s.id === res.safetySnapshot.id)
  assert.ok(safety, 'the safety snapshot is listed')
  assert.equal(safety.pinned, false, 'an automatic undo point must stay retention-eligible')
  const undo = await engine.snapshotPreview(res.safetySnapshot.id)
  assert.equal(undo.public.counts.conflict, 1, 'the undo point differs from the now-restored file')
  await engine.snapshotRestore(res.safetySnapshot.id, undefined, { [undo.public.conflicts[0].id]: 'incoming' }, false)
  assert.match(await fs.readFile(skill(a), 'utf8'), /^broken-now$/, 'the undo point round-trips')
})

test('the safety capture can be switched off for one call', async t => {
  const { a, store } = await fixture(t)
  await put(a, 'good')
  const engine = makeEngine(ctx, a, { backupRoot: store })
  const made = await engine.snapshotCreate({ categories: ['skills'] })
  await put(a, 'changed')
  const pre = await engine.snapshotPreview(made.id)
  const id = pre.public.conflicts[0].id
  const res = await engine.snapshotRestore(made.id, undefined, { [id]: 'incoming' }, false, undefined, { safetySnapshot: false })
  assert.equal(res.applied, 1)
  assert.equal(res.safetySnapshot, undefined, 'an explicit opt-out adds no snapshot')
  assert.match(await fs.readFile(skill(a), 'utf8'), /^good$/)
  assert.equal((await engine.snapshotList()).snapshots.length, 1, 'nothing extra was written')
})

test('a broken backup store never blocks the write it was meant to protect', async t => {
  const { a, tmp } = await fixture(t)
  await put(a, 'incoming-body')
  const source = makeEngine(ctx, a, { backupRoot: path.join(tmp, 'unused') })
  const pack = await source.exportArchive(['skills'])

  await put(a, 'local-body')
  // A backup root that cannot be created (a parent that is a regular file).
  const blocked = path.join(tmp, 'blocked')
  await fs.writeFile(blocked, 'x')
  const engine = makeEngine(ctx, a, { backupRoot: path.join(blocked, 'nested') })
  const bundle = await engine.unpack(pack.data)
  const pre = await engine.preview(bundle, undefined)
  const id = pre.public.conflicts[0].id
  const res = await engine.apply(pre.bundle, pre.rows, { [id]: 'incoming' }, false)
  assert.equal(res.applied, 1, 'the import must still happen')
  assert.equal(res.safetySnapshot, undefined)
  assert.match(await fs.readFile(skill(a), 'utf8'), /^incoming-body$/)
  assert.ok(res.warnings.some(w => w.includes('安全快照')), `expected a degraded-capture warning, got ${JSON.stringify(res.warnings)}`)
})

test('restoring the newest snapshot onto an unchanged device writes nothing', async t => {
  const { a, store } = await fixture(t)
  await put(a, 'same')
  const engine = makeEngine(ctx, a, { backupRoot: store })
  const made = await engine.snapshotCreate({ categories: ['skills'] })
  const pre = await engine.snapshotPreview(made.id)
  assert.equal(pre.public.counts.same, 1)
  assert.equal(pre.public.counts.new, 0)
  await assert.rejects(engine.snapshotRestore(made.id, undefined, {}, false), /没有可写入/)
})

test('verify has a cheap structural pass and an opt-in data pass', async t => {
  const { a, store } = await fixture(t)
  await put(a, 'v1')
  const engine = makeEngine(ctx, a, { backupRoot: store })
  const made = await engine.snapshotCreate({ categories: ['skills'] })

  // Default: index self-consistency only. It must not claim to have re-read
  // data it never read (`checked` counts audited files, so it stays 0).
  const quick = await engine.snapshotVerify(made.id)
  assert.equal(quick.ok, true, JSON.stringify(quick.problems))
  assert.equal(quick.deep, false)
  assert.equal(quick.checked, 0)
  assert.equal(quick.total, 1)

  // Opt-in: every chunk is streamed back and re-hashed.
  const deep = await engine.snapshotVerify(made.id, { deep: true })
  assert.equal(deep.ok, true, JSON.stringify(deep.problems))
  assert.equal(deep.deep, true)
  assert.equal(deep.checked, 1)
  assert.equal(deep.total, 1)
})

test('prune defaults to a dry run and refuses an all-zero policy', async t => {
  const { a, store } = await fixture(t)
  await put(a, 'v1')
  const engine = makeEngine(ctx, a, { backupRoot: store })
  for (let i = 0; i < 4; i++) {
    await put(a, `v${i}`)
    await engine.snapshotCreate({ categories: ['skills'] })
  }
  const dry = await engine.snapshotPrune({ keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0, keepPinned: false })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.dropped, 3)
  assert.equal((await engine.snapshotList()).snapshots.length, 4, 'the default must not delete anything')

  const real = await engine.snapshotPrune({ keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0, keepPinned: false }, false)
  assert.equal(real.dropped, 3)
  assert.equal((await engine.snapshotList()).snapshots.length, 1)

  await assert.rejects(engine.snapshotPrune({ keepLast: 0, keepDaily: 0, keepWeekly: 0, keepMonthly: 0, keepPinned: false }, false), /拒绝/)
})

test('snapshot size stays far below the source when only a session tail changed', async t => {
  const { a, store } = await fixture(t)
  const project = 'portable-project'
  const dir = path.join(a.home, 'sessions', project, 'sess-1')
  await fs.mkdir(dir, { recursive: true })
  const big = Buffer.alloc(2 * 1024 * 1024)
  // Deterministic but incompressible (xorshift32), so the first snapshot has
  // to store real data even on runtimes with zstd (Node 22+ / DSH runtime).
  let x = 0x12345678
  for (let i = 0; i < big.length; i++) {
    x ^= x << 13; x >>>= 0
    x ^= x >>> 17
    x ^= x << 5; x >>>= 0
    big[i] = x & 0xff
  }
  const log = path.join(dir, 'session.v4.jsonl')
  await fs.writeFile(log, big)

  const engine = makeEngine(ctx, a, { backupRoot: store })
  const first = await engine.snapshotCreate({ categories: ['sessions'] })
  assert.ok(first.written > 1024, 'the first snapshot has to store the data')

  await fs.appendFile(log, '{"type":"appended"}\n')
  const second = await engine.snapshotCreate({ categories: ['sessions'] })
  assert.ok(second.written < first.written / 10, `an append should be cheap: ${second.written} vs ${first.written}`)
})
