/**
 * files.js — local asset discovery and strict import/export validation
 * for the DSH asset-migration bundle.
 *
 * Portability contract
 * --------------------
 * - `scanFiles(roots, ctx)` never emits an absolute path. Every item is
 *   `{ category, key, label, relative, root }` where `root` is one of the
 *   enum keys of `roots` (home | profile | agents | deliverables) and
 *   `relative` is a slash-separated path relative to that root.
 * - `validateFile(item)` is used on BOTH export and import. It accepts only
 *   the exact five-field shape above, an allowlisted category/root pair,
 *   and a category-specific relative-path pattern with strict extensions.
 *   Absolute paths, drive letters, `..`, backslashes, encoded traversal,
 *   extra fields (e.g. an imported `source` path) and prototype tricks are
 *   all rejected. Imported source paths are never consulted.
 * - `canonicalKey(item)` returns the explicit portable identity
 *   `${root}/${relative}` (NFC-normalized). The `key` field itself is a
 *   short deterministic hash of that same canonical identity, so the UI id
 *   `${category}:${key}` is stable without carrying a filesystem path.
 * - `deliverables` is a *staging* root: DSH has no deliverable store; the
 *   presented-file events are log-only references inside sessions and the
 *   real files stay in the user's workspace. If `roots.deliverables` is not
 *   supplied, it is derived as `<home>/migration-deliverables`. Discovery
 *   writes nothing: the engine/UI stages approved workspace files there as
 *   `<session-id>/<12hex-hashed-prefix>-<basename>` first, then this
 *   allowlist accepts them. Secrets and script/executable extensions are
 *   rejected. The engine resolves the true source from the session's
 *   `deliverables/presented` event (`data.files[].path` under
 *   `session.header.cwd`) — no filesystem scan outside the staging root.
 * - Roots are trusted as supplied by the caller; every path *below* a root
 *   is checked for symlinks/reparse points and realpath containment.
 *
 * This module performs no writes.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ROOT_KEYS = Object.freeze(['home', 'profile', 'agents', 'deliverables']);
export const CATEGORY_KEYS = Object.freeze([
  'sessions',
  'attachments',
  'skills',
  'appearance',
  'deliverables',
  'other',
  // Additive: an explicitly-selected, consistent snapshot of the biomemory
  // SQLite database. Restored only when the user opts in on import.
  'memory-db',
]);

const EXPECTED_FIELDS = ['category', 'key', 'label', 'relative', 'root'];

/** Category -> roots that may legally carry it. */
const CATEGORY_ROOTS = Object.freeze({
  sessions: ['home'],
  attachments: ['home'],
  skills: ['agents'],
  appearance: ['home'],
  deliverables: ['deliverables'],
  // 'other' is reserved: no raw config/profile files are exported here —
  // virtual adapters own plugins/settings/models. No scanner emits it.
  other: ['home'],
  'memory-db': ['home'],
});

/** Strict, anchored relative-path allowlist, one regex per asset shape. */
const PATH_RULES = Object.freeze({
  session: /^sessions\/[-~A-Za-z0-9][-~A-Za-z0-9._()]{0,199}\/[-~A-Za-z0-9][-~A-Za-z0-9._]{0,199}\/session\.v\d+\.jsonl(?:\.zstd)?$/,
  rewind: /^rewind-snapshots\/[-~A-Za-z0-9][-~A-Za-z0-9._]{0,199}\/(?:meta\.json|checkpoints\/[-~A-Za-z0-9][-~A-Za-z0-9._]{0,199}\.json)$/,
  attachment: /^attachments\/v1\/objects\/[0-9a-f]{2}\/[0-9a-f]{64}$/,
  skill: /^skills\/[a-z0-9][a-z0-9._-]{0,63}\/(?:[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}\/){0,4}[\p{L}\p{N}][^\/\\]{0,199}\.(?:md|json|yaml|yml|js|mjs|cjs|ts|tsx|jsx|py|sh|html|css|txt|svg|png|jpe?g|webp|gif)$/iu,
  wallpaperConfig: /^chat-wallpaper\.json$/,
  wallpaper: /^chat-wallpaper\/[\p{L}\p{N}][^\/\\]{0,199}\.(?:jpe?g|png|webp|avif|gif|mp4|webm|mov)$/iu,
  whale: /^whale-(?:audio|bubble-imgs|roles)\/[\p{L}\p{N}][^\/\\]{0,199}\.(?:json|mp3|wav|ogg|m4a|png|jpe?g|webp|gif|svg|mp4|webm|mov)$/iu,
  otherHome: /^(?:storages\/(?:workspace|schedule)\.json|llm-deepseek\/files-v3\.json|agent-compare\/preferences\/[a-f0-9]{16,64}\.json)$/,
  // Additive: VACUUM INTO snapshot of the memory database. Not walked by
  // scanFiles; emitted only by scanMemoryDb() when explicitly selected.
  memoryDb: /^biomemory\/biomemory\.db$/,
  // Staged deliverable: <session-id>/<12 hex hashed-prefix>-<basename>.<ext>
  deliverable: /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([0-9a-f]{12})-([^\/\\]{1,200})$/u,
});

const KEY_RE = /^(sessions|attachments|skills|appearance|deliverables|other|memory-db)-[0-9a-f]{20,64}$/;
const LABEL_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.,()[\]@+'\-#&!~=;]{0,159}$/u;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

/** Directories that are never descended into. */
const DENY_SEGMENTS = new Set([
  'node_modules', '.git', '.svn', 'cache', 'tmp', 'temp',
  'dsh-runtimes', 'integrations', '.agent-autoloop', '.hindsight',
  '.plugin-manager', '.dsh-market', 'session_projcache', 'locks',
  'plugins', 'secrets', '.ssh', '.aws', '.npm', '.cache',
]);

/** Filename fragments that indicate credentials rather than assets. */
const DENY_NAME_RE = /(^|[._-])(credentials?|secrets?|tokens?|apikey|api[_-]?key|password|passwd|private[_-]?key|master\.?key|id_rsa|id_ed25519|oauth|\.env|npmrc|gitconfig|keychain|keyring|sessionstate)([._-]|$)/i;

const SENSITIVE_CONTENT_RE = /"(?:api[_-]?key|secret|password|passwd|token|authorization|access[_-]?token|refresh[_-]?token|private[_-]?key|credential)"\s*:|(?:^|\n)\s*(?:api[_-]?key|secret|password|passwd|token|authorization|access[_-]?token|refresh[_-]?token|private[_-]?key|credential)\s*:|-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._-]{20,}/i;

/** Ordinary document, media and archive extensions accepted for staged deliverables. */
const DELIVERABLE_EXT = new Set([
  '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.pdf', '.odt', '.ods', '.odp',
  '.rtf', '.md', '.txt', '.csv', '.tsv', '.json', '.html', '.htm', '.xml', '.epub',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.avif', '.bmp', '.tif', '.tiff', '.heic',
  '.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.mp4', '.webm', '.mov', '.mkv', '.avi',
  '.zip', '.7z', '.tar', '.gz', '.tgz', '.rar',
]);

/** Scripts, executables and key material are never staged as deliverables. */
const DENY_EXT_RE = /\.(?:exe|msi|msp|scr|com|pif|bat|cmd|ps1|psm1|psd1|sh|bash|zsh|fish|ksh|csh|js|mjs|cjs|jsx|ts|tsx|py|pyc|pyo|rb|pl|lua|vbs|vbe|wsf|wsh|hta|jar|app|dmg|deb|rpm|apk|dll|so|dylib|bin|pem|p12|pfx|pkcs12|key|p8|asc|sig|reg|lnk|url|env)$/i;

const DEFAULT_LIMITS = Object.freeze({
  maxFiles: 10000,
  maxDepth: 8,
  maxRelativeLength: 600,
  maxSegmentLength: 200,
  maxFileSize: 256 * 1024 * 1024,
  maxBytes: 1024 * 1024 * 1024,
  contentScan: true,
});

const ABORT = Symbol('abort');

function fail(reason) {
  return { ok: false, reason };
}

/** Shared per-segment check; category regexes add stricter shape rules. */
function segmentProblem(segment) {
  if (!segment || segment === '.' || segment === '..') return 'empty or traversal segment';
  if (segment.length > DEFAULT_LIMITS.maxSegmentLength) return 'path segment too long';
  if (segment !== segment.trim()) return 'path segment has surrounding whitespace';
  if (/[. ]$/.test(segment)) return 'path segment ends with dot or space';
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(segment)) return 'path segment has reserved characters';
  if (WINDOWS_RESERVED_RE.test(segment)) return 'Windows reserved device name';
  if (DENY_SEGMENTS.has(segment.toLowerCase())) return 'denied directory segment';
  if (DENY_NAME_RE.test(segment)) return 'credential-like filename';
  return null;
}

function isDeliverablePath(relative) {
  const match = PATH_RULES.deliverable.exec(relative);
  if (!match) return false;
  const basename = match[3];
  if (DENY_NAME_RE.test(basename) || DENY_EXT_RE.test(basename)) return false;
  const ext = path.posix.extname(basename).toLowerCase();
  return DELIVERABLE_EXT.has(ext);
}

function categoryFor(rootKey, relative) {
  if (rootKey === 'home') {
    if (PATH_RULES.session.test(relative) || PATH_RULES.rewind.test(relative)) return 'sessions';
    if (PATH_RULES.attachment.test(relative)) return 'attachments';
    if (PATH_RULES.wallpaperConfig.test(relative) || PATH_RULES.wallpaper.test(relative) || PATH_RULES.whale.test(relative)) return 'appearance';
    if (PATH_RULES.otherHome.test(relative)) return 'other';
    if (PATH_RULES.memoryDb.test(relative)) return 'memory-db';
    return null;
  }
  if (rootKey === 'agents') return PATH_RULES.skill.test(relative) ? 'skills' : null;
  if (rootKey === 'deliverables') return isDeliverablePath(relative) ? 'deliverables' : null;
  return null; // profile: raw config files are owned by virtual adapters
}

/** Deterministic hash of the canonical `${root}/${relative}` identity. */
function hashKey(category, rootKey, relative) {
  const canonical = `${rootKey}/${relative}`.normalize('NFC');
  const digest = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 24);
  return `${category}-${digest}`;
}

function makeLabel(category, relative) {
  const base = relative.slice(relative.lastIndexOf('/') + 1);
  const label = `${category} - ${base}`;
  return label.length <= 160 ? label : label.slice(0, 160);
}

/** Explicit portable identity, shared by dedup and target-path comparisons. */
export function canonicalKey(item) {
  const checked = inspectFile(item);
  if (!checked.ok) throw new TypeError(`invalid file item: ${checked.reason}`);
  return `${checked.value.root}/${checked.value.relative}`.normalize('NFC');
}

/**
 * Detailed validation result. Use this when you need the rejection reason;
 * `validateFile` is the boolean convenience wrapper used by both sides.
 */
export function inspectFile(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return fail('item must be a plain object');
  }
  const proto = Object.getPrototypeOf(item);
  if (proto !== Object.prototype && proto !== null) {
    return fail('item must have a plain prototype');
  }
  const keys = Object.keys(item).sort();
  if (keys.length !== EXPECTED_FIELDS.length || keys.join(',') !== [...EXPECTED_FIELDS].sort().join(',')) {
    // Extra fields such as an imported `source`, `path` or `absolutePath`
    // are rejected outright: imported source paths are never trusted.
    return fail('exact field set {category,key,label,relative,root} required');
  }
  const { category, key, label, relative, root } = item;

  if (!CATEGORY_KEYS.includes(category)) return fail('category not allowlisted');
  if (!ROOT_KEYS.includes(root)) return fail('root not allowlisted');
  if (!CATEGORY_ROOTS[category].includes(root)) return fail('category/root pair not allowlisted');

  if (typeof key !== 'string' || !KEY_RE.test(key) || !key.startsWith(`${category}-`)) {
    return fail('key must be <category>-<20..64 lowercase hex>');
  }
  if (typeof label !== 'string' || label.length < 1 || label.length > 160 || !LABEL_RE.test(label)) {
    return fail('label must be a short printable string without separators or markup');
  }
  if (typeof relative !== 'string' || relative.length < 1 || relative.length > DEFAULT_LIMITS.maxRelativeLength) {
    return fail('relative path length out of bounds');
  }
  if (relative.includes('\\') || /[\u0000-\u001f\u007f]/.test(relative)) {
    return fail('relative path must use portable slashes and printable characters');
  }
  if (relative.startsWith('/') || relative.startsWith('~') || /^[A-Za-z]:/.test(relative) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(relative)) {
    return fail('relative path must not look absolute or carry a URL/drive scheme');
  }
  if (/%(?:2e|2f|5c)/i.test(relative)) return fail('encoded traversal in relative path');

  const segments = relative.split('/');
  if (segments.length > DEFAULT_LIMITS.maxDepth) return fail('too many path segments');
  for (const segment of segments) {
    const problem = segmentProblem(segment);
    if (problem) return fail(problem);
  }

  if (categoryFor(root, relative) !== category) {
    return fail('relative path does not match the category allowlist');
  }
  if (key !== hashKey(category, root, relative)) {
    return fail('key must equal the hash of canonical root/relative');
  }

  return { ok: true, value: Object.freeze({ category, key, label, relative, root }) };
}

/** Strict boolean validator shared by export and import paths. */
export function validateFile(item) {
  return inspectFile(item).ok;
}

function optionsFrom(ctx) {
  const source = ctx && typeof ctx === 'object' && !Array.isArray(ctx) ? ctx : {};
  const limits = { ...DEFAULT_LIMITS };
  for (const name of Object.keys(DEFAULT_LIMITS)) {
    if (typeof source[name] === typeof DEFAULT_LIMITS[name]) limits[name] = source[name];
  }
  return {
    limits,
    signal: source.signal && typeof source.signal.aborted === 'boolean' ? source.signal : undefined,
    include: Array.isArray(source.include) ? source.include.filter((c) => CATEGORY_KEYS.includes(c)) : undefined,
    warn: typeof source?.logger?.warn === 'function' ? (msg) => source.logger.warn(msg) : () => {},
  };
}

async function checkedLstat(full) {
  try {
    return await fs.lstat(full);
  } catch {
    return null;
  }
}

async function isInside(rootReal, full) {
  let real;
  try {
    real = await fs.realpath(full);
  } catch {
    return false;
  }
  const rel = path.relative(rootReal, real);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function looksLikeCredentials(full, name) {
  if (!/\.(?:json|ya?ml)$/i.test(name)) return false;
  let text = '';
  try {
    const handle = await fs.open(full, 'r');
    try {
      const buffer = Buffer.alloc(65536);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      text = buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return true; // unreadable text files are not migrated
  }
  return SENSITIVE_CONTENT_RE.test(text);
}

/**
 * Discover migratable files.
 *
 * @param {{home?:string, profile?:string, agents?:string, deliverables?:string}} roots
 *        Absolute root paths. `root` in each emitted item is the enum KEY,
 *        never the path, so an export can be imported on another machine.
 * @param {object} [ctx] Optional { signal, include, maxFiles, ..., logger }.
 * @returns {Promise<Array<{category:string,key:string,label:string,relative:string,root:string}>>}
 */
export async function scanFiles(roots, ctx = {}) {
  if (!roots || typeof roots !== 'object' || Array.isArray(roots)) {
    throw new TypeError('scanFiles: roots must be an object');
  }
  const opts = optionsFrom(ctx);

  // The deliverables root is reserved for safe copies staged under DSH home.
  const normalized = { ...roots };
  if ((!normalized.deliverables || typeof normalized.deliverables !== 'string') && typeof normalized.home === 'string' && normalized.home) {
    normalized.deliverables = path.join(normalized.home, 'migration-deliverables');
  }

  const realRoots = new Map();
  for (const key of ROOT_KEYS) {
    const value = normalized[key];
    if (typeof value !== 'string' || !value) continue;
    try {
      realRoots.set(key, await fs.realpath(value));
    } catch {
      // A missing root simply contributes no items.
    }
  }

  const state = { count: 0, bytes: 0, out: [] };

  const considerFile = async (rootKey, relative, full) => {
    const { limits } = opts;
    if (state.count >= limits.maxFiles) return;
    if (relative.length > limits.maxRelativeLength) return;
    const segments = relative.split('/');
    if (segments.length > limits.maxDepth) return;
    for (const segment of segments) if (segmentProblem(segment)) return;

    const stat = await checkedLstat(full);
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) return;
    if (stat.size > limits.maxFileSize) return;

    const rootReal = realRoots.get(rootKey);
    if (!rootReal || !(await isInside(rootReal, full))) return;

    const category = categoryFor(rootKey, relative);
    if (!category) return;
    if (opts.include && !opts.include.includes(category)) return;
    if (limits.contentScan && await looksLikeCredentials(full, segments[segments.length - 1])) return;

    const nextBytes = state.bytes + stat.size;
    if (nextBytes > limits.maxBytes) return;

    const item = {
      category,
      key: hashKey(category, rootKey, relative),
      label: makeLabel(category, relative),
      relative,
      root: rootKey,
    };
    const checked = inspectFile(item);
    if (!checked.ok) {
      opts.warn(`files.js: skip ${rootKey}:${relative} (${checked.reason})`);
      return;
    }
    state.out.push(checked.value);
    state.count = state.count + 1;
    state.bytes = nextBytes;
  };

  const walk = async (rootKey, relativeDir) => {
    if (opts.signal?.aborted) throw ABORT;
    const rootReal = realRoots.get(rootKey);
    if (!rootReal) return;
    const full = relativeDir ? path.join(rootReal, ...relativeDir.split('/')) : rootReal;
    const stat = await checkedLstat(full);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) return;

    let names;
    try {
      names = await fs.readdir(full);
    } catch {
      return;
    }
    for (const name of names) {
      if (opts.signal?.aborted) throw ABORT;
      if (state.count >= opts.limits.maxFiles) return;
      if (segmentProblem(name)) continue;
      const relative = relativeDir ? `${relativeDir}/${name}` : name;
      const child = path.join(full, name);
      const childStat = await checkedLstat(child);
      if (!childStat || childStat.isSymbolicLink()) continue;
      if (childStat.isDirectory()) {
        if (relative.split('/').length < opts.limits.maxDepth) await walk(rootKey, relative);
      } else if (childStat.isFile()) {
        await considerFile(rootKey, relative, child);
      }
    }
  };

  const homeDirs = [
    'sessions',
    'rewind-snapshots',
    'attachments/v1/objects',
    'chat-wallpaper',
    'whale-audio',
    'whale-bubble-imgs',
    'whale-roles',
    'storages',
    'llm-deepseek',
    'agent-compare/preferences',
  ];
  const homeFiles = ['chat-wallpaper.json'];

  try {
    if (realRoots.has('home')) {
      for (const dir of homeDirs) {
        if (opts.signal?.aborted) throw ABORT;
        await walk('home', dir);
      }
      for (const file of homeFiles) {
        if (opts.signal?.aborted) throw ABORT;
        await considerFile('home', file, path.join(realRoots.get('home'), file));
      }
    }
    if (realRoots.has('agents')) await walk('agents', 'skills');
    if (realRoots.has('deliverables')) await walk('deliverables', '');
  } catch (error) {
    if (error !== ABORT) throw error;
  }

  return state.out.sort((a, b) => canonicalKey(a).localeCompare(canonicalKey(b)));
}

export default { scanFiles, validateFile, inspectFile, canonicalKey, ROOT_KEYS, CATEGORY_KEYS };
