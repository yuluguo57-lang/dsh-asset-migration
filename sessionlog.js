/**
 * sessionlog.js — lossless re-packing of DSH session logs for small exports.
 *
 * Why this exists
 * ---------------
 * DSH appends every event batch to `session.vN.jsonl.zstd` as its own zstd
 * frame (`appendLines` uses open(path,'a')). A long conversation therefore
 * carries hundreds or thousands of independent frames, each with its own
 * header and compression window — 32 MB of files for 145 MB of JSON means a
 * lot of that data is compressed thousands of times over tiny blocks.
 *
 * The DSH reader only requires that the *first* frame is exactly one header
 * line and that frames are laid out back to back
 * (`assertIndependentHeaderFrame`: `plaintext.indexOf('\n') === len - 1`).
 * Every later frame may hold any number of records. So we can decode all
 * frames and re-emit "header frame + one record frame": same plaintext, far
 * better ratio, still a file DSH opens natively.
 *
 * Guarantees
 * ----------
 * - The plaintext is verified byte-for-byte before the packing result is used
 *   (`repackSession` throws otherwise); the caller then falls back to storing
 *   the original bytes.
 * - A partially written (torn) last frame is a decode error, not silent data
 *   loss: the caller stores the original bytes in that case.
 * - Nothing here reads or writes the filesystem.
 */

import * as zlib from 'node:zlib';
import { promisify } from 'node:util';
import crypto from 'node:crypto';

const zstdDecompress = zlib.zstdDecompress ? promisify(zlib.zstdDecompress) : null;
const zstdCompress = zlib.zstdCompress ? promisify(zlib.zstdCompress) : null;

export const ZSTD_MAGIC = 0xfd2fb528;
export const MAX_SESSION_PLAIN = 256 * 1024 * 1024;

export const zstdAvailable = () => Boolean(zstdDecompress && zstdCompress);

const params = (level, windowLog) => ({
  params: {
    [zlib.constants.ZSTD_c_checksumFlag]: 1,
    ...(Number.isInteger(level) ? { [zlib.constants.ZSTD_c_compressionLevel]: level } : {}),
    ...(Number.isInteger(windowLog) ? { [zlib.constants.ZSTD_c_windowLog]: windowLog } : {}),
  },
});

/** Frame boundaries of a zstd buffer, per RFC 8878 (no padding allowed). */
export function frameSpans(bytes) {
  if (!Buffer.isBuffer(bytes)) throw Error('不是二进制数据');
  const spans = [];
  let pos = 0;
  while (pos < bytes.length) {
    const start = pos;
    if (pos + 5 > bytes.length) throw Error('会话压缩帧被截断');
    if (bytes.readUInt32LE(pos) !== ZSTD_MAGIC) throw Error('未知压缩帧');
    const descriptor = bytes[pos + 4];
    pos += 5;
    if (descriptor & 0x08) throw Error('无效压缩帧');
    const single = Boolean(descriptor & 0x20);
    const sizeFlag = descriptor >> 6;
    pos += Number(!single) + [0, 1, 2, 4][descriptor & 3] + [Number(single), 2, 4, 8][sizeFlag];
    for (;;) {
      if (pos + 3 > bytes.length) throw Error('会话压缩块被截断');
      const block = bytes.readUIntLE(pos, 3);
      pos += 3;
      const type = (block >> 1) & 3;
      if (type === 3) throw Error('无效压缩块');
      pos += type === 1 ? 1 : block >> 3;
      if (pos > bytes.length) throw Error('会话压缩块被截断');
      if (block & 1) break;
    }
    if (descriptor & 0x04) pos += 4;
    if (pos > bytes.length) throw Error('会话压缩帧被截断');
    spans.push([start, pos]);
  }
  return spans;
}

/** Decode every frame of a session log into one plaintext buffer. */
export async function decodeSession(bytes) {
  if (!zstdDecompress) throw Error('当前运行时不支持 Zstandard');
  const spans = frameSpans(bytes);
  if (!spans.length) throw Error('会话文件没有压缩帧');
  const parts = [];
  let total = 0;
  for (const [start, end] of spans) {
    const part = await zstdDecompress(bytes.subarray(start, end), { maxOutputLength: MAX_SESSION_PLAIN });
    total += part.length;
    if (total > MAX_SESSION_PLAIN) throw Error('会话内容过大');
    parts.push(part);
  }
  return Buffer.concat(parts, total);
}

/**
 * Re-emit a session log as "header frame + one record frame".
 * Returns null when the log is already in that shape (nothing to gain).
 */
export async function encodeSession(plaintext) {
  if (!zstdCompress) throw Error('当前运行时不支持 Zstandard');
  if (!Buffer.isBuffer(plaintext) || !plaintext.length) throw Error('会话内容为空');
  const end = plaintext.indexOf(10);
  if (end < 0 || end !== plaintext.length - 1 && end > 1024 * 1024) throw Error('会话缺少独立头部行');
  const header = plaintext.subarray(0, end + 1);
  const body = plaintext.subarray(end + 1);
  // FIX (host OOM / exit 0xE0000008): windowLog 27 reserves a 128 MiB zstd
  // compression window per call. Sessions are re-framed into small independent
  // frames, so a 1 MiB window (windowLog 20) keeps the ratio virtually identical
  // while capping memory. Combined with the sequential unpack in engine.js this
  // prevents the host from being killed during import.
  const ZSTD_WINDOW_LOG = 20;
  // FIX (speed): level 12 buys negligible extra ratio on already-decoded JSONL
  // but dominates import time. Level 6 keeps the small 1 MiB window (memory is
  // unchanged) while compressing several times faster.
  const ZSTD_LEVEL = 6;
  const frames = [await zstdCompress(header, params(ZSTD_LEVEL, ZSTD_WINDOW_LOG))];
  if (body.length) frames.push(await zstdCompress(body, params(ZSTD_LEVEL, ZSTD_WINDOW_LOG)));
  return Buffer.concat(frames);
}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/**
 * Prepare a session log for storage in a bundle: decode, re-pack, and prove the
 * result round-trips to exactly the same plaintext.
 *
 * @returns {{ok:true, plaintext:Buffer, stored:Buffer, digest:string, plainBytes:number, savedBytes:number}
 *          | {ok:false, reason:string}}
 */
export async function repackSession(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) return { ok: false, reason: '会话文件为空' };
  if (!zstdAvailable()) return { ok: false, reason: '目标运行时不支持 Zstandard' };
  let plaintext;
  try {
    plaintext = await decodeSession(bytes);
  } catch (error) {
    return { ok: false, reason: `会话压缩帧无法完整解码（${error.message}）` };
  }
  if (!plaintext.length || plaintext[plaintext.length - 1] !== 10) return { ok: false, reason: '会话正文不是完整的行集合' };
  let stored;
  try {
    stored = await encodeSession(plaintext);
  } catch (error) {
    return { ok: false, reason: `会话无法重新打包（${error.message}）` };
  }
  // Prove the round trip before trusting the smaller representation.
  let verified;
  try {
    verified = await decodeSession(stored);
  } catch (error) {
    return { ok: false, reason: `重新打包的会话无法读取（${error.message}）` };
  }
  if (!verified.equals(plaintext)) return { ok: false, reason: '重新打包的会话与原文不一致' };
  return {
    ok: true,
    plaintext,
    stored,
    // Identity is taken from the plaintext: two files that carry the same
    // records are the same session even if their frame layout differs.
    digest: sha256(plaintext),
    plainBytes: plaintext.length,
    savedBytes: bytes.length - stored.length,
  };
}

/** Plaintext digest of an on-disk session log, or null when it cannot be read. */
export async function sessionDigest(bytes) {
  try {
    const repacked = await repackSession(bytes);
    if (repacked.ok) return repacked.digest;
  } catch { /* fall through */ }
  return null;
}

export default { frameSpans, decodeSession, encodeSession, repackSession, sessionDigest, zstdAvailable, MAX_SESSION_PLAIN };
