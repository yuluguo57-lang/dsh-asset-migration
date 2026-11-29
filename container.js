/**
 * container.js — the archive envelope for a DSH asset-migration bundle.
 *
 * v1 (legacy, still readable) was `gzip(JSON{doc with entries[].data as base64})`.
 * That shape is inherently wasteful: base64 inflates every binary by 33% before
 * the JSON is compressed, and the compressor then has nothing left to find.
 * Measured on a real profile, `gzip(base64, 3)` produced 31.37 MB for 31.35 MB
 * of input — compression contributing nothing.
 *
 * v2 (this module) keeps the same JSON *manifest* but stores file payloads as
 * raw contiguous bytes in one solid stream:
 *
 *   "DSHPM" 0x02                     6-byte magic + format version
 *   <one zstd frame>                 payload, checksummed by zstd itself
 *
 * and the payload is:
 *
 *   <manifest JSON> "\n" <entry bytes><entry bytes>...
 *
 * Solid compression is what makes the difference: one window across the whole
 * export instead of per-file framing, plus (for session logs) the re-packing
 * done by ./sessionlog.js before the bytes ever get here.
 *
 * The manifest stays plain JSON so any future version can read the entry table
 * without understanding byte layout, and so a corrupt payload is detectable
 * (zstd frame checksum) rather than silently half-read.
 */

import * as zlib from 'node:zlib';
import { promisify } from 'node:util';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);
const zstdCompress = zlib.zstdCompress ? promisify(zlib.zstdCompress) : null;
const zstdDecompress = zlib.zstdDecompress ? promisify(zlib.zstdDecompress) : null;

export const MAGIC = Buffer.from([0x44, 0x53, 0x48, 0x50, 0x4d, 0x02]); // "DSHPM" + version 2
export const MANIFEST_MAX = 32 * 1024 * 1024;

/** Compression preset tuned by measurement, not by folklore. */
const ZSTD_LEVEL = 12;
const ZSTD_WINDOW_LOG = 27;
const GZIP_LEVEL = 9;

export const zstdAvailable = () => Boolean(zstdCompress && zstdDecompress);

async function squeeze(payload) {
  if (zstdAvailable()) {
    return zstdCompress(payload, {
      params: {
        [zlib.constants.ZSTD_c_checksumFlag]: 1,
        [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
        [zlib.constants.ZSTD_c_windowLog]: ZSTD_WINDOW_LOG,
      },
    });
  }
  return gzip(payload, { level: GZIP_LEVEL });
}

async function unsqueeze(body, maxOutputLength) {
  if (body.length > 4 && body.readUInt32LE(0) === 0xfd2fb528) {
    if (!zstdAvailable()) throw Error('当前运行时不支持 Zstandard 备份');
    return zstdDecompress(body, { maxOutputLength });
  }
  return gunzip(body, { maxOutputLength });
}

/**
 * Build the final archive bytes.
 *
 * @param {object} manifest    JSON-serializable manifest (entry table included)
 * @param {Array<{entry:object,bytes:Buffer}>} parts ordered payload parts;
 *        each `entry` receives `offset`/`length` for its bytes.
 */
export async function encodeContainer(manifest, parts) {
  // Payload offsets depend on the length of the manifest text, and writing the
  // offsets into the manifest changes that length. Serialize until it is stable
  // (the length only grows as numbers gain digits, so this terminates), then the
  // recorded offsets describe the bytes we are about to write.
  let manifestText = Buffer.from(JSON.stringify(manifest), 'utf8');
  for (let pass = 0; ; pass++) {
    let offset = manifestText.length + 1;
    for (const part of parts) {
      part.entry.offset = offset;
      part.entry.length = part.bytes.length;
      offset += part.bytes.length;
    }
    const next = Buffer.from(JSON.stringify(manifest), 'utf8');
    if (next.length === manifestText.length) { manifestText = next; break; }
    if (pass > 16) throw Error('备份索引无法稳定写入');
    manifestText = next;
  }
  if (manifestText.length > MANIFEST_MAX) throw Error('备份索引超过上限，请分批导出');
  let total = manifestText.length + 1;
  for (const part of parts) {
    if ((part.entry.offset ?? -1) < total) throw Error('备份条目定位无效');
    total += part.bytes.length;
  }
  const payload = Buffer.alloc(total);
  manifestText.copy(payload, 0);
  payload[manifestText.length] = 0x0a;
  for (const part of parts) part.bytes.copy(payload, part.entry.offset);
  const body = await squeeze(payload);
  return Buffer.concat([MAGIC, body]);
}

/**
 * Read the manifest and payload of a v2 archive.
 *
 * @returns {{manifest:object, payload:Buffer, manifestEnd:number}}
 */
export async function decodeContainer(data, maxOutputLength) {
  if (!Buffer.isBuffer(data) || data.length <= MAGIC.length) throw Error('备份文件为空或已损坏');
  if (!data.subarray(0, MAGIC.length).equals(MAGIC)) throw Error('不是受支持的备份格式版本');
  const payload = await unsqueeze(data.subarray(MAGIC.length), maxOutputLength);
  if (!Buffer.isBuffer(payload) || !payload.length) throw Error('备份内容为空');
  const end = payload.indexOf(10);
  if (end < 0 || end > MANIFEST_MAX) throw Error('备份索引无效');
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(0, end)));
  } catch {
    throw Error('备份索引损坏');
  }
  return { manifest, payload, manifestEnd: end + 1 };
}

/** True when `data` looks like a v2 archive. */
export const isV2 = (data) => Buffer.isBuffer(data) && data.length > MAGIC.length && data.subarray(0, MAGIC.length).equals(MAGIC);

export default { MAGIC, encodeContainer, decodeContainer, isV2, zstdAvailable };
