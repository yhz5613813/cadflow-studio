import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import express, { type ErrorRequestHandler } from 'express';
import { encodePublication, verifiedCapture } from '../server/builds.js';
import { designContextRoutes, frozenDesign, frozenPublication, observedDesign } from '../server/design-context.js';
import { DESIGN_ARCHIVE_FILE, DESIGN_INLINE_BYTES, InvalidDesignArchive, readDesignManifest, storePublication } from '../server/design-storage.js';
import { History } from '../server/history.js';
import { manifestReader, modelRecord } from '../server/native-export.js';
import { bindPart } from '../server/relations.js';
import { Store } from '../server/storage.js';
import { parseDesignRecord, type DesignFrame, type DesignRecord } from '../shared/design-record.js';

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const source = 'coil.py', model = 'coil.step';
const frame: DesignFrame = {origin:[0,0,0], x_axis:[1,0,0], y_axis:[0,1,0], z_axis:[0,0,1]};

function coil(offset: number): DesignRecord {
  const points = Array.from({length: 40000}, (_, i) => {
    const angle = i * Math.PI / 1000;
    return [10 * Math.cos(angle), 10 * Math.sin(angle), angle / 3];
  });
  const record: DesignRecord = {version: 2, engine: 'GraphSession', root: 'placed', parameters: [{name:'offset', value:offset}],
    nodes: [
      {id:'coil', id_source:'name', label:'Coil', op:'make_polyline_wire', inputs:[], frame,
        params:{points, closed:false}, parameter_refs:{}},
      {id:'placed', id_source:'name', label:'Position', op:'make_translate_rshape', inputs:['coil'], frame,
        params:{vector:[offset,0,0]}, parameter_refs:{'vector.0':['offset']}, direct_parameters:{'vector.0':'offset'}},
    ]};
  assert.ok(parseDesignRecord(record));
  assert.ok(Buffer.byteLength(JSON.stringify(record)) > 2 * 1024 * 1024);
  return record;
}

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'design-storage-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  const store = new Store(dir), history = new History(store);
  await store.init();
  const project = await store.createProject('Spring'), part = await store.createPart(project.id, 'Coil');
  const root = store.workspace(part.id), client = 'design-storage';
  await bindPart(store, project.id, client, {partId:part.partId!});
  const app = express();
  designContextRoutes(app, history);
  const errors: ErrorRequestHandler = (error, _req, res, _next) => res.status(error.status ?? 500).json({error:error.message});
  app.use(errors);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/projects/' + project.id + '/target/design?';
  const context = (revision: string) => fetch(url + new URLSearchParams({client, partId:part.partId!, revision, parameter:'offset'}));
  async function prepare(offset: number) {
    const requestId = randomUUID(), archive = 'builds/' + requestId;
    const directory = path.join(root, archive);
    await fs.mkdir(directory, {recursive:true});
    const script = '# ---- params ----\noffset = ' + offset + '\n# ---- feature: Position ----\n';
    const step = Buffer.from('STEP ' + offset), record = coil(offset);
    const capture = {version:1, analysis:4, control_analysis:2 as const, parameters:['offset'], heading_ids:['placed']};
    const encoded = encodePublication({id:requestId, source, sourceHash:sha(script), source_sha256:sha(step),
      design_record:record, design_status:'captured', design_capture:capture}, capture);
    const index = await storePublication(directory, encoded);
    assert.ok(index.length <= DESIGN_INLINE_BYTES);
    const metadata = JSON.parse(index.toString());
    assert.ok(metadata.design_archive);
    assert.equal(metadata.design_record, undefined);
    assert.equal(metadata.design_capture, undefined);
    await fs.writeFile(path.join(root, source), script);
    await fs.writeFile(path.join(directory, 'studio-build-manifest.json'), index);
    const publish = (base: string | null) => history.publish(part.id, {requestId, archive, primarySource:source, sources:[source]},
      new Map([[model, step]]), base);
    return {archive, record, step, index, sidecar:path.join(directory, DESIGN_ARCHIVE_FILE), publish};
  }
  return {history, root, id:part.id, context, prepare};
}

test('large published graphs keep their original source, complete geometry and capture through restore', async t => {
  const {history, root, id, context, prepare} = await fixture(t);
  const a = await prepare(12), first = await a.publish(null);
  const b = await prepare(30), second = await b.publish(first.id);
  await fs.copyFile(b.sidecar, a.sidecar);
  const diff = (await history.compare(id, first.id, {design:true})).design?.find(d => d.published);
  assert.deepEqual(diff?.published, {before:first.id, after:second.id});
  assert.deepEqual(diff?.parameters, [{name:'offset', before:{value:12}, after:{value:30}}]);
  assert.deepEqual(diff?.features.map(f => [f.id, f.status]), [['placed', 'modified']]);
  assert.equal((await context(first.id)).status, 409);

  const restored = await history.restorePublication(id, first.id, second.id, randomUUID());
  const releases = await history.publications(id);
  for (const [release, expected] of [[first,a], [second,b], [restored,a]] as const) {
    const frozen = await frozenPublication(history, id, release, releases);
    const design = await frozenDesign(frozen);
    assert.ok(design);
    assert.deepEqual(design.record, expected.record);
    const read = manifestReader(frozen, root, model);
    const saved = await modelRecord(root, model, await frozen.selected.file(model), release.archive, read, true);
    assert.ok(saved?.design);
    assert.ok(saved.manifest && saved.manifest.length > DESIGN_INLINE_BYTES);
    assert.equal(saved.manifestInfo?.hasCapture, true);
    assert.equal(saved.manifestInfo?.design_status, 'captured');
    assert.deepEqual(saved.design, expected.record);
    assert.deepEqual(saved.observedParameters, ['offset']);
    assert.deepEqual(saved.observedHeadingIds, ['placed']);
    assert.equal(saved.observedControlAnalysis, 2);
  }
  const response = await context(restored.id);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.available, true);
  assert.equal(body.revision, restored.id);
  assert.equal(body.modelHash, sha(a.step));
  assert.deepEqual(body.parameters, a.record.parameters);
  assert.equal(body.controlAnalysis, 'recorded');
  assert.equal(body.features[0].id, 'placed');
});

test('frozen notebook drivers require agreement between the archived pointer and the build manifest', async t => {
  const {history, root, id} = await fixture(t);
  const entry = 'parametric/blank.py', script = 'offset = 12\n', step = Buffer.from('notebook STEP');
  const record = coil(12), claim = {version:1, analysis:4, control_analysis:2, parameters:['offset']};
  const payload = Buffer.from(JSON.stringify({design_record:record, design_capture:claim}));
  const receipt = path.join(root, '.receipt.json');
  await fs.writeFile(receipt, JSON.stringify({[model]:sha(payload)}));
  const capture = await verifiedCapture(receipt, model, payload, claim, record, record.parameters);
  assert.deepEqual(capture, claim);
  const manifest = {template:'blank', notebook_sha256:sha(script), source_sha256:sha(step), parameters:{offset:12},
    design_record:record, design_capture:capture};
  let base: string | null = null;
  for (const matches of [true, false]) {
    const requestId = randomUUID(), archive = 'parametric/exports/' + requestId, directory = path.join(root, archive);
    await fs.mkdir(directory, {recursive:true});
    await fs.writeFile(path.join(root, entry), script);
    const pointer = await storePublication(directory, encodePublication({template:'blank', source:archive+'/blank.step', manifest}, capture), true);
    const index = JSON.parse(pointer.toString()).manifest;
    assert.ok(index.design_archive);
    // Keep the STEP, slider and capture identical. Only the build's geometry disagrees.
    const alternate = {...record, nodes:[{...record.nodes[0], params:{points:[[0,0,0],[1,1,1]], closed:false}}, record.nodes[1]]};
    assert.ok(parseDesignRecord(alternate));
    const build = matches ? index : {...manifest, design_record:alternate};
    await fs.writeFile(path.join(directory, 'blank.build.json'), JSON.stringify(build));
    const release = await history.publish(id, {requestId, archive, primarySource:entry, sources:[entry]},
      new Map([[model, step]]), base, new Map([['parametric/published.json', pointer]]));
    base = release.id;
    const frozen = await frozenPublication(history, id, release, await history.publications(id));
    const load = t.mock.method(frozen.origin, 'file');
    const design = await frozenDesign(frozen);
    assert.ok(design);
    assert.deepEqual(design.record, record);
    const evidence = await observedDesign(frozen, design);
    assert.equal(load.mock.calls.filter(call=>call.arguments[0] === archive+'/'+DESIGN_ARCHIVE_FILE).length,1);
    assert.deepEqual(evidence, matches ? {observedAnalysis:4, observedControlAnalysis:2, observedParameters:['offset']} : undefined);
    const saved = await modelRecord(root, model, await frozen.selected.file(model), archive, manifestReader(frozen, root, model));
    assert.ok(saved?.design);
    assert.deepEqual(saved.observedParameters, matches ? ['offset'] : undefined);
    assert.equal(saved.observedControlAnalysis, matches ? 2 : undefined);
    if (matches) assert.deepEqual(saved.design, record);
    else assert.equal(saved.design.nodes[1].direct_parameters, undefined);
  }
});

test('notebook publication rejects archive replacement before snapshot and preserves the previous revision', async t => {
  const {history, root, id} = await fixture(t);
  const entry = 'parametric/blank.py', published = 'parametric/published.json', build = 'blank.build.json';
  const script = 'offset = 12\n', record = coil(12);
  await fs.mkdir(path.join(root, 'parametric'), {recursive:true});
  await fs.writeFile(path.join(root, entry), script);
  async function publish(step: Buffer, base: string | null, replace?: string) {
    const requestId = randomUUID(), archive = 'parametric/exports/' + requestId, directory = path.join(root, archive);
    await fs.mkdir(directory, {recursive:true});
    const manifest = {template:'blank', notebook_sha256:sha(script), source_sha256:sha(step), design_record:record};
    const pointer = await storePublication(directory, encodePublication({template:'blank', source:archive+'/blank.step', manifest}), true);
    const index = JSON.parse(pointer.toString()).manifest, bytes = Buffer.from(JSON.stringify(index));
    await fs.writeFile(path.join(directory, build), bytes);
    const hashes = new Map<string,string>([[archive+'/'+build, sha(bytes)], [archive+'/'+DESIGN_ARCHIVE_FILE, index.design_archive.sha256]]);
    return history.publish(id, {requestId, archive, primarySource:entry, sources:[entry]}, new Map([[model, step]]),
      base, new Map([[published, pointer]]), async () => {
        if (replace) await fs.writeFile(path.join(directory, replace), 'replaced');
      }, undefined, undefined, hashes);
  }
  const step = Buffer.from('original STEP'), first = await publish(step, null);
  const pointer = await history.file(id, first.id, published);
  for (const file of [build, DESIGN_ARCHIVE_FILE]) {
    await assert.rejects(publish(Buffer.from('updated STEP'), first.id, file), {status:409}, file);
    assert.deepEqual((await history.publications(id)).map(p => p.id), [first.id]);
    assert.deepEqual(await fs.readFile(path.join(root, model)), step);
    assert.deepEqual(await fs.readFile(path.join(root, published)), pointer);
  }
  const frozen = await frozenPublication(history, id, first, await history.publications(id));
  assert.deepEqual((await frozenDesign(frozen))?.record, record);
});

test('valid large archives do not attest to another source or STEP', async t => {
  const {history, root, id, prepare, context} = await fixture(t);
  const build = await prepare(12);
  await fs.writeFile(path.join(root, source), '# ---- params ----\noffset = 12\n# replaced source\n');
  const release = await build.publish(null);
  const frozen = await frozenPublication(history, id, release, await history.publications(id));
  assert.equal(await frozenDesign(frozen), undefined);
  const response = await context(release.id);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).available, false);
  const read = manifestReader(frozen, root, model);
  const saved = await modelRecord(root, model, build.step, build.archive, read);
  assert.equal(saved?.observedParameters, undefined);
  assert.equal(saved?.observedHeadingIds, undefined);
  const stale = await modelRecord(root, model, Buffer.from('other STEP'), build.archive, read);
  assert.equal(stale?.issue, 'stale');
  assert.equal(stale?.design, undefined);
});

test('archive expansion respects the declared byte budget and binds the index to the stored manifest', async t => {
  const {prepare} = await fixture(t);
  const {index, archive, sidecar, record} = await prepare(12);
  const packed = await fs.readFile(sidecar);
  const read = async (name: string) => {
    assert.equal(name, archive + '/' + DESIGN_ARCHIVE_FILE);
    return packed;
  };
  const original = await readDesignManifest(index, archive, read);
  assert.deepEqual(JSON.parse(original.toString()).design_record, record);
  const metadata = JSON.parse(index.toString());
  const ref = metadata.design_archive;
  assert.equal(ref.bytes, original.length);
  assert.equal(ref.stored_bytes, packed.length);
  for (const [reason, edited] of [
    ['expansion exceeds declared bytes', {...metadata, design_archive:{...ref, bytes:original.length - 1}}],
    ['wrong stored_bytes', {...metadata, design_archive:{...ref, stored_bytes:packed.length - 1}}],
    ['unknown redirect key', {...metadata, design_archive:{...ref, redirect:'other.json.gz'}}],
    ['changed STEP digest', {...metadata, source_sha256:sha('other STEP')}],
  ] as const) {
    await assert.rejects(readDesignManifest(Buffer.from(JSON.stringify(edited)), archive, read), InvalidDesignArchive, reason);
  }
});

test('a missing or damaged frozen archive cannot borrow a repaired workspace copy', async t => {
  const {history, root, id, prepare} = await fixture(t);
  let base: string | null = null;
  for (const damage of ['missing', 'truncated', 'wrong digest']) {
    const build = await prepare(12);
    const bytes = await fs.readFile(build.sidecar);
    if (damage === 'missing') await fs.unlink(build.sidecar);
    if (damage === 'truncated') await fs.writeFile(build.sidecar, bytes.subarray(0, -8));
    if (damage === 'wrong digest') {
      const metadata = JSON.parse(build.index.toString());
      metadata.design_archive.sha256 = '0'.repeat(64);
      await fs.writeFile(path.join(root, build.archive, 'studio-build-manifest.json'), JSON.stringify(metadata));
    }
    const release = await build.publish(base);
    base = release.id;
    await fs.writeFile(build.sidecar, bytes);
    await fs.writeFile(path.join(root, build.archive, 'studio-build-manifest.json'), build.index);
    const frozen = await frozenPublication(history, id, release, await history.publications(id));
    const index = await frozen.origin.file(build.archive + '/studio-build-manifest.json');
    await assert.rejects(readDesignManifest(index, build.archive, frozen.origin.file), InvalidDesignArchive, damage);
    assert.equal(await frozenDesign(frozen), undefined, damage);
    const saved = await modelRecord(root, model, build.step, build.archive, manifestReader(frozen, root, model));
    assert.equal(saved?.issue, 'invalid', damage);
    assert.equal(saved?.design, undefined, damage);
    assert.equal(saved?.observedParameters, undefined, damage);
  }
});
