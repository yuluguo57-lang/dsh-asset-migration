/**
 * workspace.js — standalone, dependency-free cross-machine workspace
 * relocation helpers for a DSH asset-migration bundle.
 *
 * Scope (grounded in the installed DSH implementation):
 *  - DSH stores each session at
 *      sessions/<projectKey>/<encodedSessionId>/session.vN.jsonl[.zstd]
 *    where `projectKey(cwd)` is a deterministic but *lossy* encoding of the
 *    absolute working directory (see dsh-session-persistence-jsonl/format.ts:
 *    projectKey / projectDir / sessionDir). Rewind snapshots are keyed by
 *    session ID and are not moved by workspace mapping.
 *  - A bundle file item is exactly
 *      { category, key, label, relative, root }
 *    and its `key` is `<category>-sha256(root + '/' + relative).slice(0,24)`
 *    (see ./files.js hashKey). It is therefore safe to recompute after a
 *    *verified structural* rewrite of `relative`.
 *
 * What this module does NOT do (fail closed):
 *  - It never rewrites the cwd stored inside the compressed session header.
 *    That field is not a verified structural bundle field and is deliberately
 *    left untouched; callers must surface `limitations` to the user.
 *  - It never reads or writes the filesystem, never touches a profile, and
 *    never decodes untrusted absolute paths into write targets. Mapping target
 *    paths are validated as absolute + traversal-free + credential-free.
 *  - Unknown session shapes are skipped and reported, never guessed.
 */

import crypto from 'node:crypto';
import * as zlib from 'node:zlib';
import { promisify } from 'node:util';
import { decodeSession } from './sessionlog.js';

const MAX_SESSION = 64 * 1024 * 1024;
const MAX_HEADER = 256 * 1024;

function headerFrameEnd(bytes) {
  if (bytes.length < 6 || bytes.readUInt32LE(0) !== 0xfd2fb528) throw Error('未知压缩帧');
  const flags = bytes[4], single = Boolean(flags & 32), sizeFlag = flags >> 6;
  if (flags & 0x18) throw Error('无效压缩帧');
  let pos = 5 + Number(!single) + [0,1,2,4][flags & 3] + [Number(single),2,4,8][sizeFlag];
  for (;;) {
    if (pos + 3 > bytes.length || pos > MAX_HEADER * 2) throw Error('会话头压缩帧越界');
    const block = bytes.readUIntLE(pos, 3); pos += 3;
    const type = (block >> 1) & 3;
    if (type === 3) throw Error('无效压缩块');
    pos += type === 1 ? 1 : block >> 3;
    if (block & 1) break;
  }
  if (flags & 4) pos += 4;
  if (pos > bytes.length || pos > MAX_HEADER * 2) throw Error('会话头压缩帧越界');
  return pos;
}

export async function relocateSessionHeader(item, target) {
  const match = /^sessions\/([^/]+)\/([^/]+)\/session\.v4\.jsonl(\.zstd)?$/.exec(item.relative);
  if (!match || !Buffer.isBuffer(item.bytes)) throw new Error('仅支持已确认格式的 v4 会话头');
  const compressed = Boolean(match[3]);
  if (compressed && (!zlib.zstdDecompress || !zlib.zstdCompress)) throw new Error('目标运行时不支持 Zstandard');
  const frameEnd = compressed ? headerFrameEnd(item.bytes) : 0;
  const bytes = compressed ? await promisify(zlib.zstdDecompress)(item.bytes.subarray(0, frameEnd), { maxOutputLength: MAX_HEADER }) : item.bytes;
  const first = bytes.indexOf(10);
  if (first < 0 || first > MAX_HEADER || (compressed && first !== bytes.length - 1)) throw new Error('无有效独立会话头');
  const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, first)));
  if (!isObj(header) || header.type !== 'session' || header.version !== 4 || typeof header.id !== 'string' || encodeURIComponent(header.id) !== match[2] || typeof header.cwd !== 'string' || projectKey(header.cwd) !== match[1]) throw new Error('会话头与原目录不匹配');
  if (header.cwd === target) return item;
  header.cwd = target;
  const raw = Buffer.concat([Buffer.from(JSON.stringify(header)), bytes.subarray(first)]);
  if (raw.length > MAX_SESSION) throw new Error('重定位后的会话过大');
  const output = compressed ? Buffer.concat([await promisify(zlib.zstdCompress)(raw, {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  }), item.bytes.subarray(frameEnd)]) : raw;
  if (output.length > MAX_SESSION) throw new Error('重定位后的会话过大');
  // A relocated log carries a different plaintext, so its content identity has to
  // be recomputed; otherwise a second preview would mistake it for a conflict.
  const next = { ...item, bytes: output, digest: crypto.createHash('sha256').update(output).digest('hex') };
  if (item.encoding === 'session-jsonl' && compressed) {
    next.payloadDigest = crypto.createHash('sha256').update(await decodeSession(output)).digest('hex');
  }
  return next;
}

const SESSION_RE = /^sessions\/([^/]+)\/([^/]+)\/(session\.v(\d+)\.jsonl(?:\.zstd)?)$/;
const REWIND_RE = /^rewind-snapshots\/([^/]+)\/((?:meta\.json|checkpoints\/[^/]+\.json))$/;
const KEY_PREFIX_RE = /^(sessions)-[0-9a-f]{20,64}$/;
const PROJECT_TOKEN_RE = /^--[A-Za-z0-9._~-]{1,251}--$/;
const CREDENTIAL_RE = /(^|[._-])(credentials?|secrets?|tokens?|apikey|api[_-]?key|password|passwd|private[_-]?key|master\.?key|id_rsa|id_ed25519|oauth|npmrc|\.env)([._-]|$)/i;

const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

function hashKey(category, root, relative) {
  const canonical = `${root}/${relative}`.normalize('NFC');
  return `${category}-${crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 24)}`;
}

/** Exact re-implementation of DSH's projectKey (lossy on purpose). */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new TypeError('projectKey: cwd must be a non-empty string');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root';
  return `--${slug.slice(0, 251)}--`;
}

/**
 * Best-effort *display* decoding of a projectKey token. Lossy: separator
 * position and truncated tails cannot be recovered. Never use as a write path.
 */
export function decodeProjectKey(token) {
  if (typeof token !== 'string' || !PROJECT_TOKEN_RE.test(token)) return null;
  const body = token.slice(2, -2);
  let text = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '~' && /^[0-9A-F]{4}$/.test(body.slice(i + 1, i + 5))) {
      text += String.fromCharCode(parseInt(body.slice(i + 1, i + 5), 16));
      i += 4;
    } else {
      text += body[i];
    }
  }
  // A single '-' in the token was a collapsed separator run of unknown shape.
  return { text: text.replace(/-+/g, ' / ').trim(), approximate: true };
}

function parseSessionRelative(relative) {
  if (typeof relative !== 'string') return null;
  const m = SESSION_RE.exec(relative);
  if (m) {
    return { project: m[1], rest: `${m[2]}/${m[3]}`, filename: m[4], version: Number(m[5]) };
  }
  const r = REWIND_RE.exec(relative);
  if (r) return { project: r[1], rest: r[2], filename: null, version: null };
  return null;
}

/**
 * Group source workspaces from a bundle's session/rewind items using ONLY the
 * verified projectKey segment. No filesystem access, no header decoding.
 *
 * @returns {{workspaces:Array<{id:string,projectKey:string,label:string,sourcePath:string|null,sourcePathApproximate:boolean,sessionCount:number,itemKeys:string[]}>,skips:Array<{key:string,reason:string}>}}
 */
export function listSourceWorkspaces(bundle) {
  if (!isObj(bundle) || !Array.isArray(bundle.items)) throw new TypeError('bundle must be an unpacked bundle with items[]');
  const workspaces = new Map();
  const skips = [];
  for (const item of bundle.items) {
    if (!isObj(item) || item.category !== 'sessions' || item.kind !== 'file') continue;
    const parsed = parseSessionRelative(item.relative);
    if (!parsed) {
      skips.push({ key: String(item.key ?? ''), reason: '会话条目相对路径不符合已验证结构' });
      continue;
    }
    if (!PROJECT_TOKEN_RE.test(parsed.project)) {
      skips.push({ key: String(item.key ?? ''), reason: '工作区 projectKey 无法验证' });
      continue;
    }
    let w = workspaces.get(parsed.project);
    if (!w) {
      const decoded = decodeProjectKey(parsed.project);
      w = {
        id: parsed.project,
        projectKey: parsed.project,
        label: decoded ? decoded.text : parsed.project,
        sourcePath: null,
        sourcePathApproximate: true,
        sessionCount: 0,
        itemKeys: [],
      };
      workspaces.set(parsed.project, w);
    }
    w.sessionCount += 1;
    w.itemKeys.push(String(item.key ?? ''));
  }
  return { workspaces: [...workspaces.values()], skips };
}

/**
 * Validate and normalize a user-supplied mapping into Map<projectKey,targetCwd>.
 * `from` may be an exact projectKey token or a real source path (re-encoded via
 * projectKey). `to` must be an absolute, traversal-free, credential-free path.
 */
export function validateMapping(mapping) {
  let entries;
  if (mapping instanceof Map) entries = [...mapping.entries()];
  else if (Array.isArray(mapping)) {
    entries = mapping.map((e) => {
      if (!isObj(e) || typeof e.from !== 'string' || typeof e.to !== 'string') throw new TypeError('mapping 项必须是 {from,to}');
      return [e.from, e.to];
    });
  } else if (isObj(mapping)) entries = Object.entries(mapping);
  else throw new TypeError('mapping 必须是对象、数组或 Map');

  const out = new Map();
  for (const [from, to] of entries) {
    if (typeof from !== 'string' || typeof to !== 'string') throw new TypeError('mapping 的 from/to 必须是字符串');
    if (!to || !/^([A-Za-z]:[\\/]|\/)/.test(to)) throw new TypeError(`目标路径必须是绝对路径：${to}`);
    const segments = to.split(/[\\/]+/).filter(Boolean);
    if (segments.some((s) => s === '..' || s === '.' || CREDENTIAL_RE.test(s))) throw new TypeError('目标路径包含遍历或凭据片段');
    let key;
    if (PROJECT_TOKEN_RE.test(from)) key = from;
    else key = projectKey(from);
    out.set(key, to);
  }
  return out;
}

/**
 * Rewrite the *placement path* of supported session items so they land under
 * the target workspace's projectKey on the new machine. Nothing else changes:
 * content bytes, digest, label and virtual items are untouched. Session header
 * cwd inside the compressed log is NOT rewritten (see `limitations`).
 *
 * @returns {{items:Array, skips:Array<{key:string,reason:string}>, transformed:string[], limitations:string[]}}
 */
export function transformSessionItems(bundle, mapping) {
  if (!isObj(bundle) || !Array.isArray(bundle.items)) throw new TypeError('bundle must be an unpacked bundle with items[]');
  const map = mapping instanceof Map ? mapping : validateMapping(mapping);
  const items = [];
  const skips = [];
  const transformed = [];

  for (const item of bundle.items) {
    if (!isObj(item) || item.category !== 'sessions' || item.kind !== 'file') {
      items.push(item); // non-session items pass through unchanged
      continue;
    }
    const parsed = parseSessionRelative(item.relative);
    if (!parsed || !PROJECT_TOKEN_RE.test(parsed.project)) {
      skips.push({ key: String(item.key ?? ''), reason: '会话条目相对路径不符合已验证结构，未改写' });
      continue; // fail closed: do not emit an unverifiable session item
    }
    const target = map.get(parsed.project);
    if (!target) {
      // No mapping: keep the item byte-identical (no data loss) but report it
      // as a skip so the UI can warn that this workspace was not relocated.
      items.push(item);
      skips.push({ key: String(item.key ?? ''), reason: '未提供该源工作区的目标路径映射；会话保留原始位置，未改写' });
      continue;
    }
    let newProject;
    try { newProject = projectKey(target); } catch (e) {
      skips.push({ key: String(item.key ?? ''), reason: `目标工作区无法编码：${e.message}` });
      continue;
    }
    if (newProject === parsed.project) {
      // Same placement; still a verified, mapped item — leave byte-identical.
      items.push(item);
      continue;
    }
    const newRelative = parsed.filename
      ? `sessions/${newProject}/${parsed.rest}`
      : `rewind-snapshots/${newProject}/${parsed.rest}`;
    const newKey = hashKey('sessions', item.root, newRelative);
    const row = { ...item, relative: newRelative, key: newKey };
    if (!KEY_PREFIX_RE.test(newKey)) {
      skips.push({ key: String(item.key ?? ''), reason: '重写后的资产 key 无效，未改写' });
      continue;
    }
    items.push(row);
    transformed.push(String(item.key ?? ''));
  }

  return {
    items,
    skips,
    transformed,
    limitations: transformed.length
      ? ['会话文件已按目标工作区重新放置；压缩包头部记录的 cwd 属于不可验证的内部字段，未改写。恢复后如需在目标工作区继续会话，请由 DSH 会话后端确认 cwd。']
      : [],
  };
}

export default { projectKey, decodeProjectKey, listSourceWorkspaces, validateMapping, transformSessionItems };
