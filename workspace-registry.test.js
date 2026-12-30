import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scanWorkspaceAssets, workspaceDirectory } from './workspace-registry.js'
import { projectKey } from './workspace.js'

const sample = process.platform === 'win32' ? 'C:\\Work\\Project A' : '/work/project-a'

test('workspace scan resolves the main directory of the default environment (DSH 0.4+)', () => {
 const ws = { id: 'w1', title: 'Project A', defaultEnvironmentId: 'env-1' }
 const ctx = {
  workspaceRegistry: {
   list: () => [ws],
   environments: { mainDirectory: id => { assert.equal(id, 'env-1'); return sample } },
  },
 }
 assert.equal(workspaceDirectory(ctx.workspaceRegistry, ws), sample)
 assert.deepEqual(scanWorkspaceAssets(ctx), [
  { kind: 'virtual', category: 'workspaces', key: projectKey(sample), label: 'Project A', value: { cwd: sample, title: 'Project A' } },
 ])
})

test('workspace scan keeps working with legacy registries that only carry path', () => {
 const items = scanWorkspaceAssets({ workspaceRegistry: { list: () => [{ path: sample, title: 'Legacy' }] } })
 assert.equal(items.length, 1)
 assert.deepEqual(items[0].value, { cwd: sample, title: 'Legacy' })
})

test('workspace scan skips entries whose main directory cannot be resolved', () => {
 const ctx = {
  workspaceRegistry: {
   list: () => [{ id: 'w1', title: 'Broken', defaultEnvironmentId: 'missing' }],
   environments: { mainDirectory: () => { throw new Error('missing environment') } },
  },
 }
 assert.deepEqual(scanWorkspaceAssets(ctx), [])
})
