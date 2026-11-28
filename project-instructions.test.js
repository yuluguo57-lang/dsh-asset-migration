import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { scanProjectInstructions, validateProjectInstructions, projectInstructionsGuidance, stageProjectInstructions } from './project-instructions.js'
import { projectKey } from './workspace.js'

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-instructions-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const canonical = await fs.realpath(root)
  const home = path.join(canonical, 'dsh-home'), source = path.join(canonical, 'old'), target = path.join(canonical, 'new')
  await Promise.all([home, source, target].map(p => fs.mkdir(p)))
  return { home, source, target }
}

test('scans only known directory default base candidates, preserving UTF-8 bytes', async t => {
  const { source, target } = await fixture(t)
  const text = '\uFEFF# 中文\r\nKeep formatting.\r\n'
  await Promise.all([
    fs.writeFile(path.join(source, 'AGENTS.md'), text),
    fs.writeFile(path.join(source, 'CLAUDE.md'), 'guidance'),
    fs.writeFile(path.join(source, 'AGENTS.local.md'), 'local settings'),
    fs.writeFile(path.join(target, 'AGENTS.md'), 'outside known directories'),
  ])
  const data = await scanProjectInstructions([source, source])
  assert.deepEqual(data.items.map(i => i.value.filename), ['AGENTS.md','CLAUDE.md'])
  assert.equal(validateProjectInstructions(data.items[0]).content, text)
  assert.equal(data.items[0].value.sourceCwd, source)
})

test('maps for guidance only, stages an inert non-overwriting copy, and skips repeats', async t => {
  const { source, target, home } = await fixture(t)
  await fs.writeFile(path.join(source, 'AGENTS.md'), 'incoming')
  await fs.writeFile(path.join(target, 'AGENTS.md'), 'existing')
  const { items: [item] } = await scanProjectInstructions([source])
  assert.ok(projectInstructionsGuidance(item, { [projectKey(source)]: target })[0].includes(target))
  assert.match(projectInstructionsGuidance(item, {})[0], /未映射/)
  const result = await stageProjectInstructions(home, item)
  assert.equal(result.applied, true)
  assert.equal(path.dirname(result.stagedPath), path.join(home, 'migration-instruction-review'))
  assert.match(result.stagedPath, /AGENTS\.md\.review\.txt$/)
  assert.equal(await fs.readFile(result.stagedPath, 'utf8'), 'incoming')
  assert.equal(await fs.readFile(path.join(target, 'AGENTS.md'), 'utf8'), 'existing')
  assert.equal((await stageProjectInstructions(home, item)).applied, false)
  await fs.writeFile(result.stagedPath, 'locally edited')
  await assert.rejects(stageProjectInstructions(home, item), /未覆盖/)
  assert.equal(await fs.readFile(result.stagedPath, 'utf8'), 'locally edited')
})

test('fails closed on invalid metadata, non-UTF8/oversized inputs, and directory links', async t => {
  const { source, target, home } = await fixture(t)
  await fs.writeFile(path.join(source, 'AGENTS.md'), Buffer.from([0xff]))
  await fs.writeFile(path.join(source, 'CLAUDE.md'), Buffer.alloc(128 * 1024 + 1, 0x61))
  assert.equal((await scanProjectInstructions([source])).items.length, 0)
  await fs.writeFile(path.join(source, 'AGENTS.md'), 'guidance')
  const { items: [item] } = await scanProjectInstructions([source])
  for (const value of [
    { ...item.value, filename: '../AGENTS.md' },
    { ...item.value, sourceCwd: '../path' },
    { ...item.value, content: '\ud800' },
    { ...item.value, destination: target },
  ]) assert.throws(() => validateProjectInstructions({ ...item, value }), /无效/)
  assert.throws(() => validateProjectInstructions({ ...item, key: 'tampered' }), /无效/)
  const link = path.join(home, 'migration-instruction-review')
  await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(stageProjectInstructions(home, item), /链接/)
  assert.equal((await scanProjectInstructions([link])).items.length, 0)
  assert.deepEqual(await fs.readdir(target), [])
})
