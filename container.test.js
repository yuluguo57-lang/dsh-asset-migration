import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { gunzipSync,gzipSync } from 'node:zlib'
import * as zlib from 'node:zlib'
import { decodeContainer,isV2 } from './container.js'
import { decodeSession,encodeSession,frameSpans,repackSession,sessionDigest } from './sessionlog.js'
import { projectKey } from './workspace.js'
import { makeEngine,MAX_PAYLOAD } from './engine.js'

const zstd = typeof zlib.zstdCompressSync === 'function'
const frame = text => zlib.zstdCompressSync(Buffer.from(text))
const roots = where => ({home:where,profile:path.join(where,'profiles','desktop'),agents:path.join(where,'.agents'),deliverables:path.join(where,'migration-deliverables')})
const ctx = {pluginManager:{listBundles:async()=>[],listPlugins:async()=>[]}}
const HEADER = '{"type":"session","version":4,"id":"many-frames","cwd":"/old/place"}\n'
const headerFor = cwd => `{"type":"session","version":4,"id":"many-frames","cwd":${JSON.stringify(cwd)}}\n`

async function fixture(t) {
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'dsh-migrate-zstd-'))
 t.after(()=>fs.rm(tmp,{recursive:true,force:true}))
 return [roots(path.join(tmp,'a')),roots(path.join(tmp,'b'))]
}

// A log in the shape DSH actually writes: header frame, then one frame per
// appended batch. This is the case that wastes the most space on disk.
function appendStyleLog(events, header = HEADER) {
 const parts=[frame(header)]
 for (const e of events) parts.push(frame(e))
 return Buffer.concat(parts)
}

test('repacking a many-frame log is lossless and shrinks it',{skip:!zstd},async()=>{
 const events=Array.from({length:120},(_,i)=>`{"type":"message","seq":${i},"text":"${'repeatable payload '.repeat(12)}${i}"}\n`)
 const source=appendStyleLog(events)
 assert.equal(frameSpans(source).length,121,'fixture must look like an appended log')
 const plaintext=await decodeSession(source)
 assert.equal(plaintext.toString(),HEADER+events.join(''))
 const packed=await repackSession(source)
 assert.equal(packed.ok,true,packed.reason)
 assert.equal(packed.plaintext.equals(plaintext),true,'repacked plaintext is identical')
 assert.equal(frameSpans(packed.stored).length,2,'repacked log is one header frame plus one record frame')
 assert.ok(packed.stored.length<source.length,'repacking must not grow the log')
 // DSH's reader requires the first frame to be exactly one header line.
 const [first]=frameSpans(packed.stored)
 const header=await zlib.zstdDecompressSync(packed.stored.subarray(first[0],first[1]))
 assert.equal(header.indexOf(10),header.length-1)
 assert.equal((await decodeSession(packed.stored)).equals(plaintext),true)
})

test('encodeSession produces a log DSH can read and a stable content digest',{skip:!zstd},async()=>{
 const plaintext=Buffer.from(HEADER+'{"type":"message","text":"one"}\n{"type":"message","text":"two"}\n')
 const stored=await encodeSession(plaintext)
 assert.equal(frameSpans(stored).length,2)
 assert.equal((await decodeSession(stored)).equals(plaintext),true)
 // The same content must yield the same digest no matter how it was framed.
 assert.equal(await sessionDigest(stored),await sessionDigest(appendStyleLog(['{"type":"message","text":"one"}\n','{"type":"message","text":"two"}\n'])))
})

test('a session archive is written as content, and restore keeps every record',{skip:!zstd},async t=>{
 const [a,b]=await fixture(t)
 const session='many-frames', name='session.v4.jsonl.zstd', old=path.join(a.home,'old'), dest=path.join(b.home,'new')
 await fs.mkdir(dest,{recursive:true})
 const events=Array.from({length:120},(_,i)=>`{"type":"message","seq":${i},"text":"${'payload '.repeat(20)}"}\n`)
 const source=appendStyleLog(events,headerFor(old))
 const sourcePath=path.join(a.home,'sessions',projectKey(old),session,name)
 await fs.mkdir(path.dirname(sourcePath),{recursive:true});await fs.writeFile(sourcePath,source)

 const from=makeEngine(ctx,a,{dshVersion:'0.2.2-rc.5'}), to=makeEngine(ctx,b,{dshVersion:'0.2.2-rc.5'})
 const archive=await from.exportArchive(['sessions'])
 assert.ok(isV2(archive.data))
 assert.ok(archive.data.length<source.length,'archive must be smaller than the appended log')
 assert.equal(archive.sourceBytes,source.length)
 const {manifest,payload}=await decodeContainer(archive.data,MAX_PAYLOAD)
 const entry=manifest.entries[0]
 assert.equal(entry.encoding,'session-jsonl')
 assert.ok(entry.payloadDigest,'content digest is recorded')
 // The archive holds decoded JSONL, never a copy of the framed bytes.
 const stored=payload.subarray(entry.offset,entry.offset+entry.length)
 assert.equal(stored.toString(),(await decodeSession(source)).toString())

 const bundle=await to.unpack(archive.data)
 assert.equal(bundle.items.length,1)
 const plan=await to.preview(bundle,{[projectKey(old)]:dest})
 assert.equal(plan.public.counts.new,1)
 // apply takes the bundle the preview produced, which holds the relocated items.
 assert.equal((await to.apply(plan.bundle,plan.rows,{},false)).applied,1)
 // Locate the restored log by walking the target project folders: Windows may
 // report either the long or the 8.3 form of the same path, so the test must
 // not rebuild the folder name itself.
 const found=[]
 for (const dir of await fs.readdir(path.join(b.home,'sessions'))) {
  const candidate=path.join(b.home,'sessions',dir,session,name)
  try { await fs.stat(candidate); found.push(candidate) } catch {}
 }
 assert.equal(found.length,1,'exactly one restored session log')
 const restored=await fs.readFile(found[0])
 // Relocation deliberately rewrites the header cwd; every record must survive.
 const lines=text=>text.split(String.fromCharCode(10))
 const after=lines((await decodeSession(restored)).toString())
 assert.equal(after.length,122,'header plus every record is restored')
 assert.deepEqual(after.slice(1),lines((await decodeSession(source)).toString()).slice(1))
 assert.equal(JSON.parse(after[0]).cwd,await fs.realpath(dest).catch(()=>dest))
})

test('re-framed but identical sessions count as the same, not as a conflict',{skip:!zstd},async t=>{
 const [a,b]=await fixture(t)
 const session='same-content', name='session.v4.jsonl.zstd'
 const events=['{"type":"message","text":"alpha"}\n','{"type":"message","text":"beta"}\n']
 // Both sides hold the same records; only the framing differs. They also share
 // one project folder so the incoming item maps onto a real local file.
 const shared=headerFor('/shared/proj'), folder=projectKey('/shared/proj')
 for (const [r,log] of [[a,appendStyleLog(events,shared)],[b,await encodeSession(Buffer.from(shared+events.join('')))]]) {
  const p=path.join(r.home,'sessions',folder,session,name)
  await fs.mkdir(path.dirname(p),{recursive:true});await fs.writeFile(p,log)
 }
 const from=makeEngine(ctx,a,{dshVersion:'0.2.2-rc.5'}), to=makeEngine(ctx,b,{dshVersion:'0.2.2-rc.5'})
 const bundle=await to.unpack((await from.exportArchive(['sessions'])).data)
 const plan=await to.preview(bundle)
 assert.equal(plan.public.counts.same,1,'different framing with the same records is not a conflict')
 assert.equal(plan.public.counts.conflict,0)
 assert.equal((await to.apply(bundle,plan.rows,{},false)).applied,0)
})

test('an unreadable session log is reported instead of silently copied',{skip:!zstd},async t=>{
 const [a,b]=await fixture(t)
 const session='broken', name='session.v4.jsonl.zstd'
 const sourcePath=path.join(a.home,'sessions',projectKey(path.join(a.home,'proj')),session,name)
 await fs.mkdir(path.dirname(sourcePath),{recursive:true})
 await fs.writeFile(sourcePath,Buffer.concat([frame(HEADER),Buffer.from('not a zstd frame')]))
 const from=makeEngine(ctx,a,{dshVersion:'0.2.2-rc.5'})
 const archive=await from.exportArchive(['sessions'])
 const {manifest,payload}=await decodeContainer(archive.data,MAX_PAYLOAD)
 const entry=manifest.entries[0]
 // Falls back to the original bytes, so the backup is still restorable.
 assert.equal(entry.encoding,undefined)
 assert.ok(archive.warnings.some(w=>/原始字节/.test(w)))
 assert.equal(payload.subarray(entry.offset,entry.offset+entry.length).length,entry.length)
 const to=makeEngine(ctx,b,{dshVersion:'0.2.2-rc.5'})
 assert.equal((await to.unpack(archive.data)).items.length,1)
})

test('v1 archives from the previous release still import',async t=>{
 const [a,b]=await fixture(t)
 const skillPath=path.join(a.agents,'skills','portable','SKILL.md')
 await fs.mkdir(path.dirname(skillPath),{recursive:true});await fs.writeFile(skillPath,'legacy body')
 // v1 entries carried the same allowlisted identity fields plus base64 data.
 const key='skills-'+crypto.createHash('sha256').update('agents/skills/portable/SKILL.md','utf8').digest('hex').slice(0,24)
 const body=Buffer.from('legacy body')
 const doc={format:'dsh-asset-migration',version:1,source:{createdAt:'2026-01-01T00:00:00.000Z',platform:'win32',profile:'desktop',dshVersion:'0.4.4'},entries:[{kind:'file',category:'skills',key,label:'skills - SKILL.md',relative:'skills/portable/SKILL.md',root:'agents',digest:crypto.createHash('sha256').update(body).digest('hex'),data:body.toString('base64')}],notices:[]}
 const v1=gzipSync(Buffer.from(JSON.stringify(doc)))
 const to=makeEngine(ctx,b)
 const bundle=await to.unpack(v1)
 assert.equal(bundle.items.length,1)
 const plan=await to.preview(bundle)
 assert.equal(plan.public.counts.new,1)
 assert.equal((await to.apply(bundle,plan.rows,{},false)).applied,1)
 assert.equal(await fs.readFile(path.join(b.agents,'skills','portable','SKILL.md'),'utf8'),'legacy body')
})
