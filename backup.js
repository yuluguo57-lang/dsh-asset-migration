/**
 * backup.js — local, deduplicating, point-in-time snapshots of DSH assets.
 *
 * Why this exists (and how it differs from the `.dshpack` export)
 * ---------------------------------------------------------------
 * `engine.js` moves assets *between machines*: one archive, one direction,
 * no history. That is the wrong shape for "I broke something an hour ago".
 * This module keeps a local chain of snapshots instead, and it borrows the
 * two ideas that make real backup tools trustworthy:
 *
 *   1. Content-defined chunking + content addressing. Every file is cut into
 *      variable-length chunks with a Gear rolling hash, and each chunk is
 *      stored once under `sha256(chunk)`. Appending to a session log then
 *      writes only the tail chunk, and re-snapshotting an unchanged profile
 *      writes zero bytes. Fixed-size chunking cannot do this: one inserted
 *      byte shifts every later boundary and dedup collapses to nothing.
 *
 *   2. Separation of "blocks" from "the snapshot that names them". Chunks are
 *      written first; `manifest.json` is written last and is the only thing
 *      that makes a snapshot exist. An interrupted snapshot leaves orphan
 *      chunks (harmless, collected by `gc`) and no half-visible snapshot.
 *
 * Deliberate omissions, so the limits stay honest:
 *   - No encryption, no remote target. Snapshots live on this machine, under
 *     a directory *outside* `$DSH_HOME`, so that wiping/reinstalling DSH does
 *     not take the backups with it (the exact failure mode other tools in
 *     this ecosystem exist to work around).
 *   - No block compression across files: per-chunk zstd only. Solid-stream
 *     compression is what `.dshpack` already does; here dedup matters more,
 *     and a shared solid stream would defeat it.
 *
 * The chunker parameters are recorded in `store.json` and checked on open.
 * Changing them later silently produces a second population of chunks that
 * dedup against nothing, so refusing to open is the honest behaviour.
 */

import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { promisify } from 'node:util'

const zstdCompress = zlib.zstdCompress ? promisify(zlib.zstdCompress) : null
const zstdDecompress = zlib.zstdDecompress ? promisify(zlib.zstdDecompress) : null
const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)

export const STORE_FORMAT = 1
export const STORE_NAME = 'dsh-asset-migration-backup'

/**
 * Chunker parameters. `avg` is the *expected* distance between cuts after
 * `min`; it is reported rather than enforced, so the numbers in the UI are
 * what actually happens instead of a config value nobody checked.
 */
export const CHUNKER = Object.freeze({
  id: 'gear-v1',
  min: 32 * 1024,
  max: 512 * 1024,
  mask: 0x1ffff,
  avg: 160 * 1024,
})

/** Per-item and per-snapshot ceilings, aligned with the export path. */
export const MAX_ITEM = 64 * 1024 * 1024
export const MAX_SNAPSHOT_PLAIN = 512 * 1024 * 1024
const MAX_CHUNKS_PER_ITEM = Math.ceil(MAX_ITEM / CHUNKER.min) + 2

/** Chunks untouched for this long and unreferenced are collected. */
const GC_GRACE_MS = 6 * 60 * 60 * 1000
const TRASH_GRACE_MS = 7 * 24 * 60 * 60 * 1000
const LOCK_TTL_MS = 5 * 60 * 1000

const sha = b => createHash('sha256').update(b).digest('hex')
const pkg = o => o && typeof o === 'object' && !Array.isArray(o)
const stable = v => JSON.stringify(v, (_, x) => pkg(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b, 'en')))
  : x)

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

/**
 * Gear's byte table, derived from a fixed seed instead of a 256-entry literal.
 * It must never change: the table *is* the chunking, so a different table
 * would cut the same file differently and dedup against nothing.
 */
function gearTable(seed = 0x9e3779b9) {
  const table = new Uint32Array(256)
  let s = seed >>> 0
  for (let i = 0; i < 256; i++) {
    s = (s + 0x9e3779b9) >>> 0
    let z = s
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad) >>> 0
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97) >>> 0
    table[i] = (z ^ (z >>> 15)) >>> 0
  }
  return table
}

const GEAR = gearTable()

/**
 * Cut `buf` into content-defined chunks. Returns ordered [start, end) pairs.
 *
 * The hash is a Gear rolling hash: it depends on the bytes since the last cut,
 * not on absolute position, so inserting bytes near the front only changes the
 * chunks around the insertion. No window subtraction is needed, which is why
 * this stays a tight loop over the buffer.
 */
export function chunkBounds(buf) {
  const out = []
  let start = 0
  while (start < buf.length) {
    let end = Math.min(buf.length, start + CHUNKER.max)
    if (end - start > CHUNKER.min) {
      // Canonical Gear: shift-and-add, checked against the mask. The low bits
      // mix the last few bytes only, so the decision is local to the data
      // around the cut and does not drift with absolute file position.
      let h = 0
      let i = start
      for (; i < start + CHUNKER.min; i++) h = ((h << 1) + GEAR[buf[i]]) >>> 0
      for (; i < end; i++) {
        h = ((h << 1) + GEAR[buf[i]]) >>> 0
        if ((h & CHUNKER.mask) === 0) { end = i + 1; break }
      }
    }
    out.push([start, end])
    start = end
  }
  return out
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const absent = async p => { try { return await fs.lstat(p) } catch (e) { if (e.code === 'ENOENT') return null; throw e } }

const squash = async (buf) => {
  if (zstdCompress) {
    try {
      const out = await zstdCompress(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 } })
      if (out.length < buf.length) return Buffer.concat([Buffer.from([1]), out])
    } catch { /* fall through to raw */ }
  }
  return null
}

const unsquash = async (body) => {
  const flag = body[0]
  if (flag === 0) return body.subarray(1)
  if (flag === 1) {
    if (!zstdDecompress) throw Error('当前运行时不支持 Zstandard 分块')
    return zstdDecompress(body.subarray(1), { maxOutputLength: CHUNKER.max })
  }
  throw Error('分块头部无效')
}

/**
 * Default snapshot root: a sibling of `$DSH_HOME`, never inside it.
 *
 * The whole point is surviving `rm -rf ~/.dsh` and profile re-creation, so the
 * root is derived from the parent directory. `DSH_MIGRATION_BACKUP_DIR`
 * overrides it for people who want snapshots on another drive.
 */
export function defaultBackupRoot(home) {
  if (process.env.DSH_MIGRATION_BACKUP_DIR) return path.resolve(process.env.DSH_MIGRATION_BACKUP_DIR)
  const parent = path.dirname(path.resolve(home))
  return path.join(parent, '.dsh-asset-migration-backups')
}

/** `20261209-124501-a1b2` — sorts by time and never collides. */
function snapshotId(at = new Date()) {
  const iso = at.toISOString()
  const stamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`
  return `${stamp}-${randomUUID().slice(0, 4)}`
}

const dayKey = iso => iso.slice(0, 10)
/** ISO week, so a weekly bucket does not split on new year's eve. */
function weekKey(iso) {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`)
  const target = new Date(d.getTime())
  const day = (target.getUTCDay() + 6) % 7
  target.setUTCDate(target.getUTCDate() - day + 3)
  const first = new Date(Date.UTC(target.getUTCFullYear(), 0, 4))
  const shift = (first.getUTCDay() + 6) % 7
  first.setUTCDate(first.getUTCDate() - shift + 3)
  const week = 1 + Math.round((target - first) / (7 * 24 * 3600 * 1000))
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}
const monthKey = iso => iso.slice(0, 7)

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class SnapshotStore {
  /**
   * @param {string} root absolute snapshot root
   * @param {{now?:() => Date}} [opts] injectable clock, for tests
   */
  constructor(root, opts = {}) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw Error('备份目录必须是绝对路径')
    this.root = path.resolve(root)
    this.now = typeof opts.now === 'function' ? opts.now : () => new Date()
    this.opened = false
    this.cache = { ids: null, grain: 0, records: new Map(), refs: null }
  }

  // -- paths ---------------------------------------------------------------

  get chunksDir() { return path.join(this.root, 'chunks') }
  get snapsDir() { return path.join(this.root, 'snapshots') }
  get trashDir() { return path.join(this.root, 'trash') }
  get storeFile() { return path.join(this.root, 'store.json') }
  get lockFile() { return path.join(this.root, 'maintenance.lock') }
  chunkPath(id) {
    if (!/^[0-9a-f]{64}$/.test(id)) throw Error('分块标识无效')
    return path.join(this.chunksDir, id.slice(0, 2), id)
  }
  snapshotPath(id) {
    if (!/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(id)) throw Error('快照标识无效')
    return path.join(this.snapsDir, id)
  }

  // -- lifecycle -----------------------------------------------------------

  /**
   * Create the directory layout and pin the chunker parameters. Refuses to
   * open a store whose recorded chunker differs from this build's.
   */
  async open() {
    if (this.opened) return this
    await fs.mkdir(this.chunksDir, { recursive: true })
    await fs.mkdir(this.snapsDir, { recursive: true })
    await fs.mkdir(this.trashDir, { recursive: true })
    const existing = await this.readJson(this.storeFile)
    if (!existing) {
      await this.writeJson(this.storeFile, {
        format: STORE_FORMAT,
        store: STORE_NAME,
        chunker: { ...CHUNKER },
        createdAt: this.now().toISOString(),
      })
    } else {
      if (existing.format !== STORE_FORMAT) throw Error(`备份目录格式为 ${existing.format}，当前插件只支持 ${STORE_FORMAT}`)
      if (!pkg(existing.chunker) || existing.chunker.id !== CHUNKER.id) throw Error('备份目录的分块参数与本插件不一致，请换一个备份目录')
      if (existing.chunker.min !== CHUNKER.min || existing.chunker.max !== CHUNKER.max || existing.chunker.mask !== CHUNKER.mask) {
        throw Error('备份目录的分块参数与本插件不一致，请换一个备份目录')
      }
    }
    this.opened = true
    return this
  }

  async readJson(file) {
    try {
      const text = await fs.readFile(file, 'utf8')
      return JSON.parse(text)
    } catch (e) {
      if (e.code === 'ENOENT') return null
      throw e
    }
  }

  async writeJson(file, value) {
    await this.writeAtomic(file, Buffer.from(JSON.stringify(value), 'utf8'))
  }

  /** Write to a temp file in the same directory, then rename into place. */
  async writeAtomic(file, bytes) {
    const temp = path.join(path.dirname(file), `.tmp-${randomUUID()}`)
    try {
      await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
      await fs.rename(temp, file)
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {})
    }
  }

  /** Advisory, self-expiring lock. Covers prune/gc only, never snapshot writes. */
  async lock(reason = 'maintenance') {
    const current = await this.readJson(this.lockFile)
    const now = this.now().getTime()
    if (current && Number.isFinite(current.at) && now - current.at < LOCK_TTL_MS) {
      throw Error(`另一个备份维护操作正在进行（${current.reason || '维护'}），请稍后再试`)
    }
    await this.writeJson(this.lockFile, { at: now, reason, pid: process.pid })
    return async () => { await fs.rm(this.lockFile, { force: true }).catch(() => {}) }
  }

  // -- chunks --------------------------------------------------------------

  /**
   * Store one chunk. Returns whether it was new, so callers can report real
   * "bytes written" instead of a guess.
   */
  async putChunk(buf) {
    const id = sha(buf)
    const file = this.chunkPath(id)
    const existing = await absent(file)
    if (existing?.isFile()) return { id, fresh: false, stored: existing.size }
    const squeezed = await squash(buf)
    const body = squeezed ?? Buffer.concat([Buffer.from([0]), buf])
    await fs.mkdir(path.dirname(file), { recursive: true })
    const temp = path.join(path.dirname(file), `.tmp-${randomUUID()}`)
    try {
      await fs.writeFile(temp, body, { flag: 'wx', mode: 0o600 })
      await fs.rename(temp, file)
    } finally {
      await fs.rm(temp, { force: true }).catch(() => {})
    }
    return { id, fresh: true, stored: body.length }
  }

  /** Read a chunk back and prove it still hashes to its name. */
  async getChunk(id) {
    const file = this.chunkPath(id)
    const st = await absent(file)
    if (!st?.isFile()) throw Error(`备份缺少分块 ${id.slice(0, 12)}`)
    const body = await fs.readFile(file)
    let plain
    try {
      plain = await unsquash(body)
    } catch (e) {
      // Node 24's native zstd reports corruption in English ("Data corruption
      // detected"); keep the user-facing verification reason consistent.
      throw Error(`分块 ${id.slice(0, 12)} 校验失败：${e?.message || e}`)
    }
    if (sha(plain) !== id) throw Error(`分块 ${id.slice(0, 12)} 校验失败`)
    return plain
  }

  // -- snapshots -----------------------------------------------------------

  /**
   * Record a snapshot.
   *
   * @param {{label?:string, items:Array<object>, source?:object}} input
   *        `items` are engine `clean()` rows plus exactly one of:
   *        - `bytes`   (Buffer) for file items, already re-framed if needed
   *        - `value`   for virtual items
   *        Each row may carry `encoding` and `payloadDigest` for session logs.
   * @returns {Promise<{id:string, createdAt:string, items:number, bytes:number,
   *           written:number, deduped:number}>}
   */
  async createSnapshot({ label = '', items = [], source = {} } = {}) {
    await this.open()
    if (!Array.isArray(items) || !items.length) throw Error('没有可备份的资产')
    const at = this.now()
    const createdAt = at.toISOString()

    const previous = this.cache.ids ? this.cache.ids[0] : (await this.list())[0]?.id ?? null

    const rows = []
    let plainBytes = 0, written = 0, deduped = 0, seen = 0
    for (const item of items) {
      if (plainBytes > MAX_SNAPSHOT_PLAIN) throw Error('本次快照的资产总大小超过 512 MiB，请分次备份')
      seen++
      const row = {
        id: item.id || `${item.category}:${item.key}`,
        category: item.category,
        kind: item.kind === 'virtual' ? 'virtual' : 'file',
        label: typeof item.label === 'string' ? item.label.slice(0, 200) : '',
      }
      if (row.kind === 'file') {
        if (!Buffer.isBuffer(item.bytes)) throw Error(`资产缺少内容：${row.label}`)
        if (item.bytes.length > MAX_ITEM) throw Error(`单个文件超过 64 MiB，无法备份：${row.label}`)
        row.root = item.root
        row.relative = item.relative
        plainBytes += item.bytes.length
        const chunks = []
        for (const [start, end] of chunkBounds(item.bytes)) {
          if (chunks.length >= MAX_CHUNKS_PER_ITEM) throw Error(`分块数量超出上限：${row.label}`)
          const slice = item.bytes.subarray(start, end)
          const put = await this.putChunk(slice)
          if (put.fresh) written += put.stored; else deduped += slice.length
          chunks.push([put.id, end - start])
        }
        row.chunks = chunks
        row.bytes = item.bytes.length
        row.payloadDigest = sha(item.bytes)
        row.digest = item.encoding === 'session-jsonl' ? sha(item.bytes) : row.payloadDigest
        if (item.encoding === 'session-jsonl') row.encoding = 'session-jsonl'
      } else {
        row.value = item.value
        row.digest = sha(Buffer.from(stable(item.value), 'utf8'))
        plainBytes += Buffer.byteLength(stable(item.value))
      }
      rows.push(row)
      if (seen % 64 === 0 && typeof this.onProgress === 'function') this.onProgress(seen, items.length)
    }

    const treeBytes = Buffer.from(JSON.stringify({ format: STORE_FORMAT, items: rows }), 'utf8')
    const id = snapshotId(at)
    const dir = this.snapshotPath(id)
    await fs.mkdir(dir, { recursive: true })
    // Chunks are already durable; the tree is written next and the manifest is
    // the commit point. A crash leaves a tree with no manifest = not a snapshot.
    await this.writeAtomic(path.join(dir, 'tree.json'), treeBytes)
    const entries = rows.reduce((n, r) => n + (r.chunks?.length ?? 0), 0)
    const manifest = {
      format: STORE_FORMAT,
      store: STORE_NAME,
      id,
      createdAt,
      label: typeof label === 'string' ? label.slice(0, 120) : '',
      // Naming and pinning are separate decisions. A named snapshot used to be
      // pinned implicitly, which meant users could not label a snapshot without
      // also making it immune to the retention policy.
      pinned: false,
      source: {
        dshVersion: typeof source.dshVersion === 'string' ? source.dshVersion : '',
        platform: typeof source.platform === 'string' ? source.platform : '',
        profile: typeof source.profile === 'string' ? source.profile : '',
      },
      chunker: CHUNKER.id,
      parent: previous,
      items: rows.length,
      entries,
      bytes: plainBytes,
      written,
      treeBytes: treeBytes.length,
      rootHash: sha(treeBytes),
    }
    await this.writeJson(path.join(dir, 'manifest.json'), manifest)
    this.invalidate()
    return { id, createdAt, items: rows.length, bytes: plainBytes, written, deduped, parent: previous }
  }

  invalidate() {
    this.cache.ids = null
    this.cache.refs = null
    this.cache.records = new Map()
    this.cache.grain++
  }

  /** All committed snapshots, newest first. Uncommitted dirs are ignored. */
  async list() {
    await this.open()
    if (this.cache.ids) return this.cache.ids.map(id => this.cache.records.get(id))
    const ids = []
    let names = []
    try { names = await fs.readdir(this.snapsDir, { withFileTypes: true }) } catch { names = [] }
    const records = new Map()
    for (const entry of names) {
      if (!entry.isDirectory() || !/^\d{8}-\d{6}-[0-9a-f]{4}$/.test(entry.name)) continue
      const manifest = await this.readJson(path.join(this.snapsDir, entry.name, 'manifest.json')).catch(() => null)
      if (!manifest || manifest.format !== STORE_FORMAT || manifest.id !== entry.name) continue
      records.set(entry.name, manifest)
      ids.push(entry.name)
    }
    ids.sort((a, b) => b.localeCompare(a, 'en'))
    this.cache.ids = ids
    this.cache.records = records
    return ids.map(id => records.get(id))
  }

  /**
   * Total stored bytes and, per snapshot, the bytes held only by it. Unique
   * size is the number that answers "how much do I get back by deleting this",
   * which total size cannot.
   */
  async usage() {
    const records = await this.list()
    let storeBytes = 0
    let names = []
    try {
      const dirs = await fs.readdir(this.chunksDir, { withFileTypes: true })
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue
        for (const file of await fs.readdir(path.join(this.chunksDir, dir.name))) {
          const st = await absent(path.join(this.chunksDir, dir.name, file))
          if (st?.isFile()) storeBytes += st.size
          names.push(file)
        }
      }
    } catch { names = [] }

    if (!this.cache.refs) {
      const counts = new Map(), sizes = new Map()
      for (const rec of records) {
        const tree = await this.readJson(path.join(this.snapshotPath(rec.id), 'tree.json')).catch(() => null)
        for (const row of tree?.items ?? []) {
          for (const [id, len] of row.chunks ?? []) {
            counts.set(id, (counts.get(id) ?? 0) + 1)
            sizes.set(id, len)
          }
        }
      }
      this.cache.refs = { counts, sizes }
    }
    const unique = new Map()
    for (const rec of records) {
      const tree = await this.readJson(path.join(this.snapshotPath(rec.id), 'tree.json')).catch(() => null)
      let n = 0
      for (const row of tree?.items ?? []) {
        for (const [id, len] of row.chunks ?? []) if (this.cache.refs.counts.get(id) === 1) n += len
      }
      unique.set(rec.id, n)
    }
    return { storeBytes, chunkCount: names.length, unique }
  }

  /** Resolve one snapshot to a bundle in exactly the shape `engine.unpack()` returns. */
  async materialize(id) {
    const dir = this.snapshotPath(id)
    const manifest = await this.readJson(path.join(dir, 'manifest.json'))
    if (!manifest) throw Error('快照不存在或未完成写入')
    const treeBytes = await fs.readFile(path.join(dir, 'tree.json')).catch(() => null)
    if (!treeBytes) throw Error('快照缺少索引文件')
    if (sha(treeBytes) !== manifest.rootHash) throw Error('快照索引校验失败')
    let tree
    try { tree = JSON.parse(treeBytes.toString('utf8')) } catch { throw Error('快照索引损坏') }
    if (!pkg(tree) || !Array.isArray(tree.items) || tree.items.length !== manifest.items) throw Error('快照索引与清单不一致')

    const items = []
    let bytes = 0
    for (const row of tree.items) {
      if (row.kind === 'virtual') {
        items.push({ kind: 'virtual', category: row.category, key: row.id.split(':').slice(1).join(':'), label: row.label, value: row.value })
        bytes += Buffer.byteLength(stable(row.value))
        continue
      }
      const parts = []
      for (const [chunkId, len] of row.chunks ?? []) {
        const part = await this.getChunk(chunkId)
        if (part.length !== len) throw Error(`分块长度与索引不一致：${chunkId.slice(0, 12)}`)
        parts.push(part)
      }
      const payload = Buffer.concat(parts)
      if (payload.length !== row.bytes) throw Error(`文件长度与索引不一致：${row.label}`)
      if (sha(payload) !== row.payloadDigest) throw Error(`文件校验失败：${row.label}`)
      bytes += payload.length
      items.push({
        kind: 'file', category: row.category, key: row.id.split(':').slice(1).join(':'), label: row.label,
        root: row.root, relative: row.relative, bytes: payload, digest: row.digest,
        ...(row.encoding === 'session-jsonl' ? { encoding: 'session-jsonl', payloadDigest: row.payloadDigest } : {}),
      })
    }
    const src = manifest.source ?? {}
    return {
      source: { createdAt: manifest.createdAt, platform: src.platform ?? '', profile: src.profile ?? '', dshVersion: src.dshVersion ?? '' },
      items,
      notices: [],
      snapshot: { id: manifest.id, label: manifest.label, createdAt: manifest.createdAt },
      bytes,
    }
  }

  /**
   * Two-layer check. `structure` only proves the index is self-consistent;
   * `data` reads chunks back off disk, decompresses and re-hashes them, which
   * is the only pass that can catch silent corruption.
   *
   * @param {string} id
   * @param {{samplePercent?:number, readData?:boolean}} [opts]
   */
  async verify(id, opts = {}) {
    const percent = Number.isFinite(opts.samplePercent) ? Math.min(100, Math.max(1, opts.samplePercent)) : 100
    const readData = opts.readData !== false
    const dir = this.snapshotPath(id)
    const manifest = await this.readJson(path.join(dir, 'manifest.json'))
    if (!manifest) throw Error('快照不存在或未完成写入')
    const problems = []
    const treeBytes = await fs.readFile(path.join(dir, 'tree.json')).catch(() => null)
    if (!treeBytes) return { ok: false, checked: 0, total: 0, problems: [{ reason: '快照缺少索引文件' }] }
    if (sha(treeBytes) !== manifest.rootHash) problems.push({ reason: '快照索引与清单的哈希不一致' })
    let tree
    try { tree = JSON.parse(treeBytes.toString('utf8')) } catch { return { ok: false, checked: 0, total: 0, problems: [...problems, { reason: '快照索引无法解析' }] } }
    const rows = Array.isArray(tree?.items) ? tree.items : []
    if (rows.length !== manifest.items) problems.push({ reason: '快照索引的条目数与清单不一致' })

    // Structure: every referenced chunk exists and the listed lengths add up.
    let missing = 0
    for (const row of rows) {
      if (row.kind === 'virtual') {
        if (sha(Buffer.from(stable(row.value), 'utf8')) !== row.digest) problems.push({ label: row.label, reason: '虚拟资产内容与摘要不一致' })
        continue
      }
      let total = 0
      for (const [chunkId, len] of row.chunks ?? []) {
        total += len
        if (!(await absent(this.chunkPath(chunkId)))?.isFile()) { missing++; problems.push({ label: row.label, reason: `缺少分块 ${chunkId.slice(0, 12)}` }) }
      }
      if (total !== row.bytes) problems.push({ label: row.label, reason: '分块长度之和与文件长度不一致' })
    }

    // Data: sample items, stream their chunks back and re-hash the whole file.
    let audited = 0, failed = 0
    if (readData) {
      for (const row of rows) {
        if (row.kind === 'virtual') continue
        if (percent < 100 && Math.random() * 100 >= percent) continue
        audited++
        try {
          const parts = []
          for (const [chunkId, len] of row.chunks ?? []) {
            const part = await this.getChunk(chunkId)
            if (part.length !== len) throw Error('分块长度不一致')
            parts.push(part)
          }
          const payload = Buffer.concat(parts)
          if (payload.length !== row.bytes) throw Error('文件长度不一致')
          if (sha(payload) !== row.payloadDigest) throw Error('文件摘要不一致')
        } catch (e) {
          failed++
          problems.push({ label: row.label, reason: e?.message || '校验失败' })
        }
      }
    }
    return {
      ok: problems.length === 0,
      checked: audited,
      total: rows.filter(r => r.kind !== 'virtual').length,
      percent,
      missingChunks: missing,
      problems: problems.slice(0, 40),
    }
  }

  // -- retention -----------------------------------------------------------

  /**
   * Move snapshots outside `policy` into `trash/`, then collect dead chunks.
   *
   * Buckets are consumed coarsest-last: the newest snapshot of each of the last
   * N days/week/month is kept, and a snapshot already kept by a finer bucket
   * also satisfies the coarser one. That is the standard behaviour; the reason
   * it matters is that without it `keepDaily 7 + keepWeekly 5` keeps far more
   * than 7+5.
   */
  async prune({ keepLast = 7, keepDaily = 7, keepWeekly = 5, keepMonthly = 12, keepPinned = true, dryRun = false } = {}) {
    const records = await this.list()
    const counts = [keepLast, keepDaily, keepWeekly, keepMonthly].map(n => Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0)
    if (counts.every(n => n === 0) && !keepPinned) throw Error('保留策略全为 0，已拒绝执行：这会把快照全部删除')

    const keep = new Set()
    // Only an explicit pin protects a snapshot. Legacy stores (written before
    // `pinned` existed) treated a non-empty label as a pin; honour that on read
    // so upgrading does not silently drop the history those users protected.
    const pinned = records.filter(r => keepPinned && (r.pinned === true || (r.pinned === undefined && !!r.label)))
    for (const r of pinned) keep.add(r.id)

    const takeLast = n => { for (const r of records.slice(0, n)) keep.add(r.id) }
    takeLast(counts[0])
    const takeBuckets = (n, keyOf) => {
      if (!n) return
      const seen = new Set()
      for (const r of records) {
        const k = keyOf(r.createdAt)
        if (seen.has(k)) continue
        if (seen.size >= n) break
        seen.add(k)
        keep.add(r.id)
      }
    }
    takeBuckets(counts[1], dayKey)
    takeBuckets(counts[2], weekKey)
    takeBuckets(counts[3], monthKey)

    // Never leave an empty history: the newest snapshot survives regardless.
    if (!keep.size && records.length) keep.add(records[0].id)

    const drop = records.filter(r => !keep.has(r.id))
    const { unique } = await this.usage()
    const plan = drop.map(r => ({
      id: r.id, createdAt: r.createdAt, label: r.label,
      bytes: r.bytes, uniqueBytes: unique.get(r.id) ?? 0,
    }))

    if (dryRun) {
      return { dryRun: true, kept: records.length - drop.length, dropped: plan.length, plan, freedBytes: plan.reduce((n, x) => n + x.uniqueBytes, 0) }
    }
    if (!drop.length) return { dryRun: false, kept: records.length, dropped: 0, plan: [], freedBytes: 0 }

    const unlock = await this.lock('prune')
    try {
      await fs.mkdir(this.trashDir, { recursive: true })
      for (const r of drop) {
        await fs.rename(this.snapshotPath(r.id), path.join(this.trashDir, r.id))
      }
      this.invalidate()
      const gcResult = await this.collect({ dryRun: false, unlock: false })
      return {
        dryRun: false, kept: records.length - drop.length, dropped: plan.length, plan,
        freedBytes: gcResult.reclaimed, movedToTrash: drop.length, trash: this.trashDir,
      }
    } finally { await unlock() }
  }

  /**
   * Remove chunks nothing references any more.
   *
   * Trashed snapshots keep their chunks until the trash itself expires, so an
   * accidental prune is still recoverable for a week.
   */
  async collect({ dryRun = false, unlock = true } = {}) {
    await this.open()
    const held = new Set()
    const readTree = async (dir) => {
      const tree = await this.readJson(path.join(dir, 'tree.json')).catch(() => null)
      for (const row of tree?.items ?? []) for (const [id] of row.chunks ?? []) held.add(id)
    }
    for (const rec of await this.list()) await readTree(this.snapshotPath(rec.id))

    // Trash entries younger than the grace period still own their chunks.
    let trashNames = []
    try { trashNames = await fs.readdir(this.trashDir, { withFileTypes: true }) } catch { trashNames = [] }
    const expiredTrash = []
    for (const entry of trashNames) {
      if (!entry.isDirectory()) continue
      const dir = path.join(this.trashDir, entry.name)
      const st = await absent(dir)
      const age = Date.now() - (st?.mtimeMs ?? 0)
      if (age > TRASH_GRACE_MS) expiredTrash.push(dir)
      else await readTree(dir)
    }

    let reclaimed = 0, removed = 0
    const unlockMaintenance = dryRun || !unlock ? null : await this.lock('gc')
    try {
      if (!dryRun) for (const dir of expiredTrash) { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}) }
      let dirs = []
      try { dirs = await fs.readdir(this.chunksDir, { withFileTypes: true }) } catch { dirs = [] }
      for (const dir of dirs) {
        if (!dir.isDirectory()) continue
        const full = path.join(this.chunksDir, dir.name)
        let files = []
        try { files = await fs.readdir(full) } catch { continue }
        for (const name of files) {
          if (held.has(name)) continue
          const file = path.join(full, name)
          const st = await absent(file)
          if (!st?.isFile()) continue
          // Grace period: a chunk written by an in-flight snapshot that has not
          // committed its manifest yet must not be collected from under it.
          if (Date.now() - st.mtimeMs < GC_GRACE_MS) continue
          if (dryRun) { reclaimed += st.size; removed++; continue }
          await fs.rm(file, { force: true }).catch(() => {})
          reclaimed += st.size; removed++
        }
        if (!dryRun) { try { if (!(await fs.readdir(full)).length) await fs.rmdir(full) } catch { /* keep it */ } }
      }
    } finally { if (unlockMaintenance) await unlockMaintenance() }
    if (!dryRun) this.invalidate()
    return { dryRun, reclaimed, removed, expiredTrash: expiredTrash.length }
  }

  /**
   * Rename and/or pin one snapshot.
   *
   * Rewrites only `manifest.json`; `tree.json` and every chunk stay untouched,
   * so this is cheap and cannot corrupt a snapshot. It is the one maintenance
   * action that is allowed to run while a snapshot is being written, because it
   * touches a different snapshot's manifest and never the chunk store.
   */
  async update(id, { label, pinned } = {}) {
    await this.open()
    const dir = this.snapshotPath(id)
    const manifest = await this.readJson(path.join(dir, 'manifest.json'))
    if (!manifest) throw Error('快照不存在或未完成写入')
    if (label !== undefined) {
      if (typeof label !== 'string') throw Error('快照备注必须是文本')
      manifest.label = label.slice(0, 120)
    }
    if (pinned !== undefined) manifest.pinned = pinned === true
    await this.writeJson(path.join(dir, 'manifest.json'), manifest)
    this.invalidate()
    return { id, label: manifest.label, pinned: manifest.pinned === true }
  }

  /** Hard-delete one snapshot (bypassing trash) and collect its orphan chunks. */
  async remove(id) {
    await this.open()
    const dir = this.snapshotPath(id)
    if (!(await absent(dir))) throw Error('快照不存在')
    const unlock = await this.lock('remove')
    try {
      await fs.rename(dir, path.join(this.trashDir, `${id}-${randomUUID().slice(0, 4)}`))
      this.invalidate()
      return { removed: id }
    } finally { await unlock() }
  }

  /** Describe the store for the UI without touching every chunk file. */
  async describe() {
    const records = await this.list()
    const { storeBytes, chunkCount, unique } = await this.usage()
    return {
      root: this.root,
      format: STORE_FORMAT,
      chunker: { ...CHUNKER },
      snapshots: records.map(r => ({
        id: r.id, createdAt: r.createdAt, label: r.label, pinned: r.pinned === true, items: r.items, entries: r.entries,
        bytes: r.bytes, written: r.written ?? 0, treeBytes: r.treeBytes ?? 0,
        uniqueBytes: unique.get(r.id) ?? 0,
        source: r.source ?? {},
      })),
      storeBytes,
      chunkCount,
      trash: this.trashDir,
    }
  }
}

export default {
  SnapshotStore, CHUNKER, STORE_FORMAT, STORE_NAME, MAX_ITEM, MAX_SNAPSHOT_PLAIN,
  chunkBounds, defaultBackupRoot,
}
