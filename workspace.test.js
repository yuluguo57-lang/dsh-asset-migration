import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  projectKey,
  decodeProjectKey,
  listSourceWorkspaces,
  validateMapping,
  transformSessionItems,
} from './workspace.js';

const hash = (category, root, relative) =>
  `${category}-${crypto.createHash('sha256').update(`${root}/${relative}`.normalize('NFC'), 'utf8').digest('hex').slice(0, 24)}`;

const fileItem = (category, root, relative, extra = {}) => ({
  category,
  kind: 'file',
  root,
  relative,
  key: hash(category, root, relative),
  label: `${category} - ${relative.split('/').at(-1)}`,
  ...extra,
});

// projectKey from the installed DSH format.ts, verified against the observed
// on-disk directory for D:\亚声威格.
const SOURCE_A = 'D:\\亚声威格';
const KEY_A = projectKey(SOURCE_A);
const SOURCE_B = 'C:\\Users\\me\\projects\\demo';
const KEY_B = projectKey(SOURCE_B);
const TARGET_A = '/home/me/relocated/work';

function bundleWith(items) {
  return { format: 'dsh-asset-migration', version: 1, source: { createdAt: '', platform: '', profile: '' }, entries: [], items };
}

test('projectKey matches the installed DSH encoding', () => {
  assert.equal(projectKey(SOURCE_A), '--D-~4E9A~58F0~5A01~683C--');
  assert.equal(projectKey('relative/path'), '--relative-path--');
  assert.throws(() => projectKey(''), /non-empty/);
});

test('decodeProjectKey is display-only approximation, never a write path', () => {
  const d = decodeProjectKey('--D-~4E9A~58F0~5A01~683C--');
  assert.equal(d.approximate, true);
  assert.match(d.text, /亚声威格/);
  assert.equal(decodeProjectKey('not-a-key'), null);
});

test('listSourceWorkspaces groups sessions by verified projectKey and skips unknowns', () => {
  const s1 = fileItem('sessions', 'home', `sessions/${KEY_A}/abc123/session.v4.jsonl.zstd`);
  const s2 = fileItem('sessions', 'home', `sessions/${KEY_A}/def456/session.v4.jsonl.zstd`);
  const s3 = fileItem('sessions', 'home', `sessions/${KEY_B}/ghi789/session.v3.jsonl`);
  const snap = fileItem('sessions', 'home', `rewind-snapshots/${KEY_A}/meta.json`);
  const invalid = fileItem('sessions', 'home', 'sessions/../evil/session.v4.jsonl.zstd');
  const skill = fileItem('skills', 'agents', 'skills/demo/SKILL.md');
  const { workspaces, skips } = listSourceWorkspaces(bundleWith([s1, s2, s3, snap, invalid, skill]));
  assert.equal(workspaces.length, 2);
  const a = workspaces.find((w) => w.projectKey === KEY_A);
  assert.equal(a.sessionCount, 3); // 2 sessions + 1 rewind snapshot
  assert.deepEqual(a.itemKeys, [s1.key, s2.key, snap.key]);
  assert.equal(a.sourcePath, null);
  assert.equal(a.sourcePathApproximate, true);
  assert.equal(workspaces.find((w) => w.projectKey === KEY_B).sessionCount, 1);
  assert.equal(skips.length, 1);
  assert.equal(skips[0].key, invalid.key);
});

test('validateMapping accepts object/array/Map and re-encodes source paths', () => {
  const m1 = validateMapping({ [SOURCE_A]: TARGET_A });
  assert.equal(m1.get(KEY_A), TARGET_A);
  const m2 = validateMapping([{ from: SOURCE_B, to: 'C:\\new\\work' }]);
  assert.equal(m2.get(KEY_B), 'C:\\new\\work');
  const m3 = validateMapping(new Map([[KEY_A, 'D:\\new']]));
  assert.equal(m3.get(KEY_A), 'D:\\new');
});

test('validateMapping fails closed on unsafe targets', () => {
  assert.throws(() => validateMapping({ [SOURCE_A]: 'relative/path' }), /绝对路径/);
  assert.throws(() => validateMapping({ [SOURCE_A]: '/home/me/../etc' }), /遍历/);
  assert.throws(() => validateMapping({ [SOURCE_A]: '/home/.env' }), /凭据/);
  assert.throws(() => validateMapping({ [SOURCE_A]: 123 }), /字符串/);
  assert.throws(() => validateMapping(null), /mapping/);
});

test('transformSessionItems rewrites placement paths and recomputes keys', () => {
  const s1 = fileItem('sessions', 'home', `sessions/${KEY_A}/abc123/session.v4.jsonl.zstd`);
  const snap = fileItem('sessions', 'home', `rewind-snapshots/${KEY_A}/meta.json`);
  const skill = fileItem('skills', 'agents', 'skills/demo/SKILL.md');
  const bundle = bundleWith([s1, snap, skill]);
  const result = transformSessionItems(bundle, { [SOURCE_A]: TARGET_A });
  assert.equal(result.items.length, 3);
  assert.deepEqual(result.transformed, [s1.key, snap.key]);
  assert.deepEqual(result.skips, []);
  const newKey = projectKey(TARGET_A);
  const out1 = result.items.find((x) => x.label === s1.label);
  assert.equal(out1.relative, `sessions/${newKey}/abc123/session.v4.jsonl.zstd`);
  assert.equal(out1.key, hash('sessions', 'home', out1.relative));
  assert.equal(out1.digest, undefined); // untouched when not present
  const outSnap = result.items.find((x) => x.label === snap.label);
  assert.equal(outSnap.relative, `rewind-snapshots/${newKey}/meta.json`);
  assert.equal(outSnap.key, hash('sessions', 'home', outSnap.relative));
  assert.equal(result.items.find((x) => x.label === skill.label), skill); // passthrough
  assert.match(result.limitations[0], /cwd/);
});

test('transformSessionItems fails closed on unknown shapes and reports unmapped workspaces', () => {
  const good = fileItem('sessions', 'home', `sessions/${KEY_A}/abc/session.v4.jsonl.zstd`);
  const unmapped = fileItem('sessions', 'home', `sessions/${KEY_B}/def/session.v4.jsonl.zstd`);
  const malformed = fileItem('sessions', 'home', 'sessions/bad/session.v4.jsonl.zstd');
  const bundle = bundleWith([good, unmapped, malformed]);
  const result = transformSessionItems(bundle, { [SOURCE_A]: TARGET_A });
  assert.equal(result.items.length, 2); // mapped session + unmapped session kept unchanged (no data loss)
  assert.equal(result.items[0].key, hash('sessions', 'home', result.items[0].relative));
  assert.ok(result.items.some((x) => x.key === unmapped.key)); // unmapped preserved byte-identical
  assert.equal(result.skips.length, 2);
  assert.deepEqual(result.skips.map((s) => s.key), [unmapped.key, malformed.key]);
  assert.match(result.skips[0].reason, /未提供/);
  assert.match(result.skips[1].reason, /不符合已验证结构/);
});

test('transformSessionItems is a pure function: the input bundle is unchanged', () => {
  const s = fileItem('sessions', 'home', `sessions/${KEY_A}/abc/session.v4.jsonl.zstd`);
  const bundle = bundleWith([s]);
  const snapshot = JSON.stringify(bundle);
  transformSessionItems(bundle, { [SOURCE_A]: TARGET_A });
  assert.equal(JSON.stringify(bundle), snapshot);
});

test('transformSessionItems keeps same-target sessions byte-identical', () => {
  const s = fileItem('sessions', 'home', `sessions/${KEY_A}/abc/session.v4.jsonl.zstd`);
  const result = transformSessionItems(bundleWith([s]), { [SOURCE_A]: SOURCE_A });
  assert.equal(result.items[0], s);
  assert.deepEqual(result.transformed, []);
  assert.deepEqual(result.limitations, []);
});
