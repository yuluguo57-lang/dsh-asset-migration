/**
 * memory-db.js — OPTIONAL, additive backup of the biomemory SQLite database.
 *
 * The existing `memory` module stays guidance-only and never writes anything.
 * This module adds a separate, explicitly-selected asset that snapshots the
 * live database with SQLite's `VACUUM INTO` (a consistent copy that does not
 * touch the WAL held by the running host) and restores it only when the user
 * ticks "连记忆数据库一起恢复" on import.
 *
 * Node 22+ exposes `node:sqlite`. If it is unavailable, or the DB is absent,
 * the module is a no-op with an explanatory note — it never throws at the
 * inventory level.
 */

import path from 'node:path'
import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'

export const MEMORY_DB_CATEGORY = 'memory-db'
export const MEMORY_DB_ROOT = 'home'
export const MEMORY_DB_REL = 'biomemory/biomemory.db'
export const MEMORY_DB_KEY = `memory-db-${createHash('sha256').update(`${MEMORY_DB_ROOT}/${MEMORY_DB_REL}`, 'utf8').digest('hex').slice(0, 24)}`
export const MEMORY_DB_LABEL = '记忆数据库 - biomemory.db'
export const DB_FILE_RE = /(^|\.)db(-wal|-shm|-journal)?$|\.sqlite3?$/i

const MAX_DB = 64 * 1024 * 1024

export function defaultMemoryDbPath(homeDir) {
  const base = homeDir || process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const dir = process.env.DSH_BIOMEMORY_DIR || path.join(base, 'biomemory')
  return path.join(dir, 'biomemory.db')
}

/** Snapshot cache: src -> { path, dir } | null. Null means failed, no retry. */
const SNAPSHOT_CACHE = new Map()
const SNAPSHOT_WARNINGS = []

export function drainSnapshotWarnings() {
  const out = SNAPSHOT_WARNINGS.slice()
  SNAPSHOT_WARNINGS.length = 0
  return out
}

export async function cleanupSnapshots() {
  for (const rec of SNAPSHOT_CACHE.values()) {
    if (rec?.dir) await fs.rm(rec.dir, { recursive: true, force: true }).catch(() => {})
  }
  SNAPSHOT_CACHE.clear()
}

/** Wrap any operation that may take a snapshot so temp files are always removed. */
export async function withSnapshots(fn) {
  SNAPSHOT_WARNINGS.length = 0
  try { return await fn() } finally { await cleanupSnapshots() }
}

/**
 * Create a read-only SQLite VACUUM INTO snapshot of `src`.
 * Returns { path, dir } or null. Failures are recorded, never thrown.
 */
export async function snapshotSqlite(src) {
  if (SNAPSHOT_CACHE.has(src)) return SNAPSHOT_CACHE.get(src)
  let rec = null
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'dsh-pack-snap-'))
    const out = path.join(dir, path.basename(src))
    const db = new DatabaseSync(src, { readOnly: true })
    try { db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`) } finally { db.close() }
    const st = await fs.stat(out)
    if (!st.isFile() || st.size > MAX_DB) throw Error('快照文件无效或过大')
    rec = { path: out, dir }
  } catch (err) {
    SNAPSHOT_WARNINGS.push({ src, error: String(err?.message || err) })
  }
  SNAPSHOT_CACHE.set(src, rec)
  return rec
}

/**
 * Discover the live biomemory DB. Returns { items, notes }.
 * The returned item is a file asset with `snapshot:'sqlite'` and a
 * `sourceRoot`/`sourceRelative` pair pointing at the live DB; the manifest
 * carries only the portable `root`/`relative` identity.
 */
export async function scanMemoryDb(roots = {}) {
  const home = roots.home || path.join(homedir(), '.dsh')
  const src = defaultMemoryDbPath(home)
  let st
  try { st = await fs.stat(src) } catch (e) {
    if (e.code === 'ENOENT') return { items: [], notes: [] }
    return { items: [], notes: [`记忆数据库无法读取：${e.code || e.message}`] }
  }
  if (!st.isFile() || st.size > MAX_DB) {
    return { items: [], notes: ['记忆数据库过大或不是普通文件，已跳过。'] }
  }
  // Probe availability without creating a snapshot: node:sqlite is required to
  // make a consistent copy at export time.
  try { await import('node:sqlite') } catch {
    return { items: [], notes: ['当前运行时不支持 node:sqlite，无法一致快照记忆数据库，已跳过。'] }
  }
  return {
    items: [{
      category: MEMORY_DB_CATEGORY,
      kind: 'file',
      key: MEMORY_DB_KEY,
      label: MEMORY_DB_LABEL,
      root: MEMORY_DB_ROOT,
      relative: MEMORY_DB_REL,
      sourceRoot: path.dirname(src),
      sourceRelative: path.basename(src),
      snapshot: 'sqlite',
      bytes: st.size,
    }],
    notes: [],
  }
}

export function describeMemoryDb() {
  return {
    path: 'DSH_HOME/biomemory/biomemory.db',
    snapshot: 'SQLite VACUUM INTO (read-only, self-consistent, no WAL/SHM copied)',
    restore: 'Default skip; only written when includeDb is explicitly true',
    maxBytes: MAX_DB,
  }
}

export default {
  MEMORY_DB_CATEGORY, MEMORY_DB_REL, MEMORY_DB_KEY, DB_FILE_RE,
  defaultMemoryDbPath, snapshotSqlite, scanMemoryDb,
  withSnapshots, drainSnapshotWarnings, cleanupSnapshots, describeMemoryDb,
}
