import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { History } from '../server/history.js';
import { publicationDiff, workspaceDiff } from '../server/design-diff.js';
import { parseDesignRecord } from '../shared/design-record.js';
import { Store, inside, jsonRead, jsonWrite } from '../server/storage.js';
import { createApp } from '../server/app.js';
import { Parameters } from '../server/parameters.js';
import type { RevisionComparison } from '../shared/types.js';

async function fixture() {
  const base = path.resolve('.studio/test-runs'); await fs.mkdir(base, { recursive: true });
  const root = await fs.mkdtemp(path.join(base, 'history-'));
  const store = new Store(root); await store.init(); const project = await store.createProject('历史测试');
  const workspace = store.workspace(project.id), history = new History(store), id = project.id;
  return { root, store, history, id, workspace, cleanup: async () => { assert(inside(base, root)); await fs.rm(root, { recursive: true, force: true }); } };
}
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const frame = {origin: [0, 0, 0], x_axis: [1, 0, 0], y_axis: [0, 1, 0], z_axis: [0, 0, 1]};
function designRecord(width: number, index = 1, name = 'base') {
  const block = 'name:' + name + ':box', move = 'section:move:translate:' + index;
  return {version: 2, engine: 'Model', root: 'name:finish:fillet',
    parameters: [{name: 'width', value: width, label: 'Plate width', unit: 'mm'}],
    nodes: [
      {id: block, id_source: 'name', label: 'Base plate', op: 'box', frame, inputs: [],
        params: {width, depth: 10, height: 4}, parameter_refs: {width: ['width']}, direct_parameters: {width: 'width'}},
      {id: move, id_source: 'section', label: 'Position', op: 'translate', frame, inputs: [block],
        params: {x: 8, y: 2, z: -1}, parameter_refs: {}},
      {id: 'name:finish:fillet', id_source: 'name', label: 'Edge finish', op: 'fillet', frame, inputs: [move],
        params: {radius: 1}, parameter_refs: {}},
    ]};
}
const plateSource = (width: number) => '# ---- params: dimensions ----\nwidth = ' + width + ' # mm, Plate width\n';
async function publishDesign(f: Awaited<ReturnType<typeof fixture>>, width: number, base: string | null,
  override: Record<string, unknown> = {}, source = 'plate.py') {
  const run = randomUUID(), archive = 'builds/' + run, text = plateSource(width), model = Buffer.from('model-' + width);
  await fs.writeFile(path.join(f.workspace, source), text);
  await jsonWrite(path.join(f.workspace, archive, 'studio-build-manifest.json'), {
    id: run, source, sourceHash: sha(text), source_sha256: sha(model), design_record: designRecord(width), ...override,
  });
  return f.history.publish(f.id, {requestId: run, primarySource: source, sources: [source], archive},
    new Map([['part.step', model]]), base);
}

test('published design comparison uses frozen records across edits, archive replacement and restore', async t => {
  const f = await fixture();
  try {
    const first = await publishDesign(f, 20, null);
    const second = await publishDesign(f, 35, first.id, {design_record: designRecord(35, 9)});
    const same = await f.history.compare(f.id, first.id, {design: true});
    assert.deepEqual(same.design?.map(d => d.published?.after), [second.id]);
    await fs.writeFile(path.join(f.workspace, first.archive, 'studio-build-manifest.json'), 'unrelated');
    await fs.writeFile(path.join(f.workspace, 'plate.py'), plateSource(48));
    await fs.writeFile(path.join(f.workspace, 'other.py'), plateSource(800));
    const lookup = t.mock.method(f.history, 'publications');
    assert.equal((await f.history.compare(f.id, first.id)).design, undefined);
    assert.equal(lookup.mock.callCount(), 0);
    lookup.mock.restore();
    const result = await f.history.compare(f.id, first.id, {design: true});
    const release = result.design!.find(d => d.published)!;
    assert.deepEqual(release.published, {before: first.id, after: second.id});
    assert.deepEqual(release.parameters, [{name: 'width',
      before: {value: 20, unit: 'mm', label: 'Plate width'}, after: {value: 35, unit: 'mm', label: 'Plate width'}}]);
    assert.deepEqual(release.features.map(n => [n.label, n.status]),
      [['Base plate', 'modified'], ['Position', 'affected'], ['Edge finish', 'affected']]);
    const draft = result.design!.find(d => !d.published && d.source === 'plate.py')!;
    assert.equal(draft.parameters[0].after?.value, 48);
    assert.deepEqual(draft.features.map(n => n.label), ['Base plate', 'Position', 'Edge finish']);
    assert.deepEqual(result.design!.find(d => d.source === 'other.py')?.features, []);
    await fs.writeFile(path.join(f.workspace, 'plate.py'), plateSource(35));
    const restored = await f.history.restorePublication(f.id, first.id, second.id, randomUUID());
    const restoredDiff = await f.history.compare(f.id, second.id, {design: true});
    const back = restoredDiff.design!.find(d => d.published)!;
    assert.deepEqual(back.published, {before: second.id, after: restored.id});
    assert.equal(back.parameters[0].after?.value, 20);
    assert.equal((await f.history.compare(f.id, first.id, {design: true})).design?.some(d => d.published), false);
  } finally { await f.cleanup(); }
});

test('published renames require stable named IDs and do not propagate impact', () => {
  const before = parseDesignRecord(designRecord(20))!;
  const after = parseDesignRecord(designRecord(20, 7))!;
  const published = {before: 'first', after: 'second'};
  after.nodes[1].label = 'Locate plate';
  assert.equal(publicationDiff('plate.py', published, before, after), undefined);
  after.nodes[0].label = 'Mounting plate';
  const features = [{id: before.nodes[0].id, op: 'box', status: 'renamed', previousLabel: 'Base plate', label: 'Mounting plate'}];
  assert.deepEqual(publicationDiff('plate.py', published, before, after), {source: 'plate.py', published, parameters: [], features});
  after.parameters[0].label = 'Mounting width';
  const draft = workspaceDiff('plate.py', before.parameters, after.parameters, before)!;
  assert.deepEqual(draft.features, []);
  assert.equal(draft.parameters[0].after?.label, 'Mounting width');
  assert.deepEqual(publicationDiff('plate.py', published, before, after), {...draft, published, features});
  const rekeyed = parseDesignRecord(designRecord(20, 7, 'replacement'))!;
  rekeyed.nodes[0].label = 'Mounting plate';
  assert.deepEqual(publicationDiff('plate.py', published, before, rekeyed)!.features.map(f => f.status), ['added', 'affected', 'modified', 'removed']);
});

test('geometry changes propagate through renamed features and retain proven previous titles', () => {
  const before = parseDesignRecord(designRecord(20))!;
  const after = parseDesignRecord(designRecord(20))!;
  after.nodes[0].params.depth = 12;
  after.nodes[0].label = 'Mounting plate';
  after.nodes[2].label = 'Round edges';
  const diff = publicationDiff('plate.py', {before: 'first', after: 'second'}, before, after)!;
  assert.deepEqual(diff.features.map(f => [f.status, f.previousLabel, f.label]), [
    ['modified', 'Base plate', 'Mounting plate'], ['affected', undefined, 'Position'],
    ['affected', 'Edge finish', 'Round edges'],
  ]);
});

test('coincident features with duplicate titles retain distinct parameter bindings and ordered inputs', () => {
  const record = designRecord(20);
  record.parameters.push({...record.parameters[0], name: 'other'});
  const block = record.nodes[0];
  const second = {...block, id: 'name:second:box', parameter_refs: {width: ['other']}, direct_parameters: {width: 'other'}};
  const join = {id: 'name:join:union', id_source: 'name', label: 'Join', op: 'union', frame,
    inputs: [block.id, second.id], params: {}, parameter_refs: {}};
  const before = parseDesignRecord({...record, root: join.id, nodes: [block, second, join]})!;
  const after = structuredClone(before);
  const published = {before: 'first', after: 'second'};
  after.nodes[0].parameter_refs = second.parameter_refs;
  after.nodes[0].direct_parameters = second.direct_parameters;
  assert.deepEqual(publicationDiff('plate.py', published, before, after)!.features.map(f => [f.id, f.status]),
    [[block.id, 'modified'], [join.id, 'affected']]);
  const reordered = structuredClone(before);
  reordered.nodes[2].inputs.reverse();
  assert.deepEqual(publicationDiff('plate.py', published, before, reordered)!.features.map(f => f.id), [join.id]);
});

test('named features survive order changes, and only names identify additions and removals', async () => {
  const f = await fixture();
  try {
    const first = await publishDesign(f, 20, null);
    const next = await publishDesign(f, 20, first.id, {design_record: designRecord(20, 7)});
    assert.equal((await f.history.compare(f.id, first.id, {design: true})).design, undefined);
    await publishDesign(f, 20, next.id, {design_record: designRecord(20, 8, 'replacement')});
    const comparison = await f.history.compare(f.id, next.id, {design: true});
    const changes = comparison.design![0];
    assert.deepEqual(changes.parameters, []);
    assert.deepEqual(changes.features.map(n => [n.id, n.status]), [
      ['name:replacement:box', 'added'], ['section:move:translate:8', 'affected'],
      ['name:finish:fillet', 'modified'], ['name:base:box', 'removed'],
    ]);
  } finally { await f.cleanup(); }
});

test('missing, invalid or mismatched manifests never borrow a record from another source or revision', async () => {
  const f = await fixture();
  try {
    const first = await publishDesign(f, 20, null);
    let base = first.id;
    for (const invalid of [{design_record: undefined}, {design_record: {version: 1}}, {sourceHash: sha('wrong')},
      {source_sha256: sha('wrong')}, {source: 'other.py'}, {parameters: {hash: 'wrong'}}]) {
      base = (await publishDesign(f, 22, base, invalid)).id;
      const result = await f.history.compare(f.id, first.id, {design: true});
      assert.deepEqual(result.design?.map(d => d.source), ['plate.py']);
      assert.equal(result.design![0].published, undefined);
    }
    await publishDesign(f, 70, base, {}, 'other.py');
    const comparison = await f.history.compare(f.id, first.id, {design: true});
    assert.equal(comparison.design!.some(d => d.published), false);
  } finally { await f.cleanup(); }
});

test('History HTTP comparison reads sidecar edits and unit changes, leaving invalid metadata to file diff', async () => {
  const f = await fixture();
  const { app } = await createApp(f.root), server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const source = 'bracket.py', sidecar = 'bracket.parameters.json', file = path.join(f.workspace, sidecar);
    const width = {name: 'span', label: 'Span', value: 25, type: 'number', unit: 'mm', min: 0, max: 100};
    const count = {...width, name: 'count', label: 'Count', unit: 'unitless', value: 3, type: 'integer'};
    const document = {version: 1, title: 'Bracket', parameters: [width, count], constraints: []};
    await fs.writeFile(path.join(f.workspace, source), 'pass');
    await jsonWrite(file, document);
    const previous = await f.history.snapshot(f.id, 'before');
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/projects/' + f.id + '/history/' + previous.id + '/compare';
    const compare = async (): Promise<RevisionComparison> => {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      return response.json();
    };
    const parameters = new Parameters(f.store, f.history);
    await parameters.save(f.id, source, (await parameters.read(f.id, source)).hash, {span: 32, count: 3});
    const edited = await compare();
    assert.deepEqual(edited.design, [{source: sidecar, features: [], parameters: [{name: 'span',
      before: {label: 'Span', unit: 'mm', value: 25}, after: {label: 'Span', unit: 'mm', value: 32}}]}]);
    await jsonWrite(file, {...document, parameters: [{...count, name: 'rows'}, {...width, unit: 'cm'}]});
    const changed = (await compare()).design![0].parameters;
    assert.deepEqual(changed.map(p => [p.name, p.before?.unit, p.after?.unit]),
      [['span', 'mm', 'cm'], ['count', 'unitless', undefined], ['rows', undefined, 'unitless']]);
    await fs.writeFile(file, '{');
    const invalid = await compare();
    assert.equal(invalid.design, undefined);
    assert.deepEqual(invalid.changes.map(c => c.path), [sidecar]);
    await f.history.restore(f.id, previous.id, invalid.fingerprint);
    await jsonWrite(path.join(f.workspace, 'unrelated.json'), document);
    await fs.writeFile(path.join(f.workspace, 'helper.py'), 'width = 100');
    assert.equal((await compare()).design, undefined);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await f.cleanup();
  }
});

test('a sidecar edit follows the dependencies of its own published source only', async () => {
  const f = await fixture();
  try {
    const source = 'plate.py', sidecar = 'plate.parameters.json', run = randomUUID(), archive = 'builds/' + run;
    const model = Buffer.from('plate'), text = 'pass';
    const input = {name: 'width', label: 'Plate width', value: 40, type: 'number', unit: 'mm', min: 1, max: 100};
    const data = JSON.stringify({version: 1, title: 'plate', parameters: [input], constraints: []});
    await fs.writeFile(path.join(f.workspace, source), text);
    await fs.writeFile(path.join(f.workspace, sidecar), data);
    await jsonWrite(path.join(f.workspace, archive, 'studio-build-manifest.json'), {
      id: run, source, sourceHash: sha(text), source_sha256: sha(model), design_record: designRecord(40),
      parameters: {path: sidecar, hash: sha(data), values: [{name: 'width', value: 40, unit: 'mm'}]},
    });
    const saved = await f.history.publish(f.id, {requestId: run, primarySource: source, sources: [source, sidecar], archive},
      new Map([['plate.step', model]]), null);
    const parameters = new Parameters(f.store, f.history);
    await parameters.save(f.id, source, sha(data), {width: 50});
    const result = await f.history.compare(f.id, saved.id, {design: true});
    assert.deepEqual(result.design?.[0].features.map(f => f.label), ['Base plate', 'Position', 'Edge finish']);
    assert.equal(result.design?.[0].source, sidecar);
    assert.equal(result.design?.[0].published, undefined);
  } finally { await f.cleanup(); }
});

test('parametric notebook comparisons use the selected publication pointer and frozen STEP', async () => {
  const f = await fixture();
  try {
    const source = 'parametric/plate.py', pointer = 'parametric/published.json';
    await fs.mkdir(path.join(f.workspace, 'parametric'));
    async function publish(width: number, base: string | null) {
      const archive = 'parametric/exports/' + randomUUID(), model = Buffer.from('step-' + width);
      const text = '# same notebook, changed override';
      const manifest = {notebook_sha256: sha(text), source_sha256: sha(model), design_record: designRecord(width)};
      const published = {source: archive + '/plate.step', template: 'plate', manifest};
      await fs.writeFile(path.join(f.workspace, source), text);
      return f.history.publish(f.id, {requestId: randomUUID(), primarySource: source, sources: [source], archive},
        new Map([['plate.step', model]]), base, new Map([[pointer, Buffer.from(JSON.stringify(published))]]));
    }
    const before = await publish(30, null);
    await publish(70, before.id);
    await fs.writeFile(path.join(f.workspace, pointer), '{}');
    const changes = (await f.history.compare(f.id, before.id, {design: true})).design!;
    assert.equal(changes.length, 1);
    assert.equal(changes[0].parameters[0].before?.value, 30);
    assert.equal(changes[0].parameters[0].after?.value, 70);
    assert.equal(changes[0].features.at(-1)?.label, 'Edge finish');
  } finally { await f.cleanup(); }
});

test('feature history follows saved source rather than live edits or STEP face order', async () => {
  const f = await fixture();
  try {
    const source = '# ---- params: plate ----\nWIDTH = 20\ndef _(WIDTH):\n    # ---- feature: ears (add) ----\n    # constraint: x = ±WIDTH/2';
    const file = path.join(f.workspace, 'plate.py');
    await fs.writeFile(file, source);
    const revision = await f.history.publish(f.id, { requestId: 'plate', primarySource: 'plate.py', sources: ['plate.py'], archive: 'builds/plate' },
      new Map([['plate.step', Buffer.from('step')]]), null);
    await fs.writeFile(file, 'draft');
    const { nodes, models, parameterLinks } = await f.history.features(f.id, revision.id);
    assert.equal(parameterLinks[0].value, 20);
    assert.deepEqual(parameterLinks[0].features, [{ name: 'ears (add)', line: 4 }]);
    assert.equal(models[0].path, 'plate.step');
    assert.match(models[0].hash, /^[a-f0-9]{64}$/);
    assert.deepEqual(nodes[0].parameters, ['WIDTH = 20']);
    assert.deepEqual(nodes[1], { source: 'plate.py', line: 4, kind: 'feature', name: 'ears (add)', inputs: ['WIDTH'], parameters: [], constraints: ['x = ±WIDTH/2'] });
  } finally { await f.cleanup(); }
});

test('bare parameter headings preserve distinct source labels across repeated operations', async () => {
  const f=await fixture();
  try {
    const source=['# ---- params ----','D = 8.0 # ui: number(unit="mm", label="安装孔径")',
      'E = 8.0 # mm, 排气孔径','# ---- feature: 安装 ----','for station in stations:',
      '    drill(station,D/2)','# ---- feature: 排气 ----','drill(vent,E/2)'].join('\n');
    await fs.writeFile(path.join(f.workspace,'holes.py'),source);
    const revision=await f.history.publish(f.id,{requestId:'holes',primarySource:'holes.py',sources:['holes.py'],archive:'builds/holes'},
      new Map([['holes.step',Buffer.from('step')]]),null);
    const {parameterLinks:links}=await f.history.features(f.id,revision.id);
    assert.deepEqual(links.map(l=>[l.name,l.label,l.features]),[
      ['D','安装孔径',[{name:'安装',line:4}]],['E','排气孔径',[{name:'排气',line:7}]],
    ]);
  } finally { await f.cleanup(); }
});

test('feature links warn about indirect impact without authorizing derived or equal independent dimensions', async () => {
  const f = await fixture();
  try {
    const source = ['# ---- params ----', 'D = 8', 'R = D / 2', 'E = 8',
      '# ---- feature: seat ----', 'seat(D)', '# ---- feature: bore ----', 'bore(R)',
      '# ---- feature: vent ----', 'vent(E)'].join('\n');
    await fs.writeFile(path.join(f.workspace, 'body.py'), source);
    const revision = await f.history.publish(f.id, { requestId: 'body', primarySource: 'body.py', sources: ['body.py'], archive: 'builds/body' },
      new Map([['body.step', Buffer.from('step')]]), null);
    const view = await f.history.features(f.id, revision.id);
    assert.deepEqual(view.parameterLinks.map(p => [p.name, p.value, p.features]), [
      ['D', 8, [{ name: 'seat', line: 5 }]], ['E', 8, [{ name: 'vent', line: 9 }]],
    ]);
    assert.deepEqual(view.nodes[2].inputs, ['R']);
    assert.match(view.parameterLinksAdvisory, /source declarations.*saved overrides.*direct lexical references.*Derived parameters.*published graph.*authorizes parameterEdit/);
  } finally { await f.cleanup(); }
});

test('feature history excludes call keywords but retains computed reassignments that invalidate links', async () => {
  const f = await fixture();
  try {
    const source = ['# ---- params ----', 'width = 7', 'rise = 2', 'rise = width / 2',
      'shape = make(', '    width=4,', '    # ---- feature: ignored ----', '    depth=9', ')',
      '"""', '# ---- params: ignored ----', 'ghost = 3', '"""',
      '# ---- feature: plate ----', 'plate(width, rise, depth, ghost)'].join('\r\n');
    await fs.writeFile(path.join(f.workspace, 'body.py'), source);
    const revision = await f.history.publish(f.id, { requestId: 'body', primarySource: 'body.py', sources: ['body.py'], archive: 'builds/body' },
      new Map([['body.step', Buffer.from('step')]]), null);
    const { nodes, parameterLinks } = await f.history.features(f.id, revision.id);
    assert.equal(nodes.length, 2);
    assert.deepEqual(nodes[0].parameters, ['width = 7', 'rise = 2', 'rise = width / 2', 'shape = make(']);
    assert.deepEqual(nodes[1].inputs, ['width','rise']);
    assert.deepEqual(parameterLinks.map(p => [p.name,p.value,p.features]), [['width',7,[{name:'plate',line:14}]]]);
  } finally { await f.cleanup(); }
});

test('feature inputs distinguish Python keyword labels and attributes from comparisons and argument values', async () => {
  const f = await fixture();
  try {
    const source = ['# ---- params: profile ----', 'radius = 4.0', 'height = 12', 'edge = 3',
      '# ---- feature: boss ----', 'boss = m.cylinder(radius=radius, height=12)',
      '# ---- feature: blend ----', 'boss.fillet(radius = 2.0)', 'size = obj.radius + obj . height',
      '# ---- feature: check ----', 'ok = radius == 2 and height==12',
      '# ---- feature: finish ----', 'boss.fillet(', '    radius = edge,', ')'].join('\n');
    await fs.writeFile(path.join(f.workspace, 'body.py'), source);
    const revision = await f.history.publish(f.id, { requestId: 'body', primarySource: 'body.py', sources: ['body.py'], archive: 'builds/body' },
      new Map([['body.step', Buffer.from('step')]]), null);
    const { nodes, parameterLinks } = await f.history.features(f.id, revision.id);
    assert.deepEqual(nodes.slice(1).map(node => node.inputs), [['radius'], [], ['radius', 'height'], ['edge']]);
    assert.deepEqual(parameterLinks[0].features.map(feature => feature.line), [5, 10]);
  } finally { await f.cleanup(); }
});

test('failed publication rolls back only managed files and a committed journal keeps the new revision', async t => {
  const f = await fixture();
  try {
    const spec = { requestId: 'first', primarySource: 'plate.py', sources: ['plate.py'], archive: 'builds/first' };
    await fs.writeFile(path.join(f.workspace, 'plate.py'), 'old');
    const first = await f.history.publish(f.id, spec, new Map([['plate.step', Buffer.from('old')]]), null);
    const original = fs.rename;
    const rename = t.mock.method(fs, 'rename', async (from: string, to: string) => {
      if (to.endsWith('publications.json')) {
        await fs.writeFile(path.join(f.workspace, 'notes.txt'), 'independent');
        throw Error('simulated index failure');
      }
      return original(from, to);
    });
    await assert.rejects(f.history.publish(f.id, { ...spec, requestId: 'second' }, new Map([['plate.step', Buffer.from('new')]]), first.id,
      new Map([['plate.py', Buffer.from('new')]])), /index failure/);
    rename.mock.restore();
    assert.deepEqual(await f.history.publications(f.id), [first]);
    assert.equal(await fs.readFile(path.join(f.workspace, 'plate.py'), 'utf8'), 'old');
    assert.equal(await fs.readFile(path.join(f.workspace, 'plate.step'), 'utf8'), 'old');
    assert.equal(await fs.readFile(path.join(f.workspace, 'notes.txt'), 'utf8'), 'independent');
    const second = await f.history.publish(f.id, { ...spec, requestId: 'second' }, new Map([['plate.step', Buffer.from('new')]]), first.id);
    await jsonWrite(path.join(f.store.projectRoot(f.id), 'history', 'pending.json'), { backup: first.id, paths: ['plate.step'], requestId: second.requestId });
    await new History(f.store).recover(f.id);
    assert.equal(await fs.readFile(path.join(f.workspace, 'plate.step'), 'utf8'), 'new');
  } finally { await f.cleanup(); }
});

test('snapshots persist, deduplicate binary geometry, diff sources and restore all files with a recoverable backup', async () => {
  const f = await fixture();
  try {
    await fs.writeFile(path.join(f.workspace, 'part.py'), 'diameter = 6\n');
    const geometry = Buffer.from([0, 1, 2, 255]); await fs.writeFile(path.join(f.workspace, 'artifacts', 'part.glb'), geometry);
    await fs.writeFile(path.join(f.workspace, '.env'), 'PRIVATE');
    await fs.mkdir(path.join(f.workspace, '.venv')); await fs.writeFile(path.join(f.workspace, '.venv', 'dependency'), 'preserve');
    const baseline = await f.history.snapshot(f.id, '初版'); assert.equal(baseline.files, 2);
    await f.history.snapshot(f.id, '相同几何');
    assert.equal((await fs.readdir(path.join(f.store.projectRoot(f.id), 'history', 'blobs'))).length, 2);
    await fs.writeFile(path.join(f.workspace, 'part.py'), 'diameter = 8\n');
    await fs.unlink(path.join(f.workspace, 'artifacts', 'part.glb'));
    await fs.writeFile(path.join(f.workspace, 'new.txt'), 'later result');
    const reopened = new History(new Store(f.root)); assert.equal((await reopened.list(f.id)).length, 2);
    const comparison = await reopened.compare(f.id, baseline.id);
    assert.deepEqual(comparison.changes.map(c => [c.path, c.status]), [['artifacts/part.glb', 'deleted'], ['new.txt', 'added'], ['part.py', 'modified']]);
    assert.deepEqual(await reopened.file(f.id, baseline.id, 'artifacts/part.glb'), geometry);
    assert.deepEqual(await reopened.diff(f.id, baseline.id, 'part.py'), { path: 'part.py', before: 'diameter = 6\n', after: 'diameter = 8\n', binary: false, truncated: false });
    const restored = await reopened.restore(f.id, baseline.id, comparison.fingerprint);
    assert.equal(await fs.readFile(path.join(f.workspace, 'part.py'), 'utf8'), 'diameter = 6\n');
    assert.deepEqual(await fs.readFile(path.join(f.workspace, 'artifacts', 'part.glb')), geometry);
    await assert.rejects(fs.access(path.join(f.workspace, 'new.txt')));
    assert.equal(await fs.readFile(path.join(f.workspace, '.env'), 'utf8'), 'PRIVATE');
    assert.equal(await fs.readFile(path.join(f.workspace, '.venv', 'dependency'), 'utf8'), 'preserve');
    // Undo a restore using its automatic backup, including formerly removed files.
    await reopened.restore(f.id, restored.backup.id, (await reopened.compare(f.id, restored.backup.id)).fingerprint);
    assert.equal(await fs.readFile(path.join(f.workspace, 'new.txt'), 'utf8'), 'later result');
    assert.equal(await fs.readFile(path.join(f.workspace, 'part.py'), 'utf8'), 'diameter = 8\n');
    assert.deepEqual((await reopened.compare(f.id, restored.backup.id)).changes, []);
  } finally { await f.cleanup(); }
});
test('stale comparisons, traversal, corrupt blobs and cross-project revisions cannot overwrite current results', async () => {
  const f = await fixture();
  try {
    await fs.writeFile(path.join(f.workspace, 'part.py'), 'a = 1'); const baseline = await f.history.snapshot(f.id, 'v1');
    const stale = await f.history.compare(f.id, baseline.id);
    await fs.writeFile(path.join(f.workspace, 'part.py'), 'a = 2');
    await assert.rejects(f.history.restore(f.id, baseline.id, stale.fingerprint), /发生变化/);
    await assert.rejects(f.history.diff(f.id, baseline.id, '../project.json'), /无效/);
    const other = await f.store.createProject('other'); await assert.rejects(f.history.file(other.id, baseline.id, 'part.py'), /不存在/);
    const manifest = await jsonRead<any>(path.join(f.store.projectRoot(f.id), 'history', `${baseline.id}.json`), null);
    await fs.writeFile(path.join(f.store.projectRoot(f.id), 'history', 'blobs', manifest.entries[0].hash), 'corrupt');
    await assert.rejects(f.history.file(f.id, baseline.id, 'part.py'), /校验失败/);
    await assert.rejects(f.history.restore(f.id, baseline.id, (await f.history.compare(f.id, baseline.id)).fingerprint), /校验失败/);
    assert.equal(await fs.readFile(path.join(f.workspace, 'part.py'), 'utf8'), 'a = 2');
  } finally { await f.cleanup(); }
});
test('an interrupted restore is recovered from the durable journal when the application restarts', async () => {
  const f = await fixture();
  try {
    await fs.writeFile(path.join(f.workspace, 'part.py'), 'original'); const backup = await f.history.snapshot(f.id, '恢复前', 'before-restore');
    await jsonWrite(path.join(f.store.projectRoot(f.id), 'history', 'pending.json'), { backup: backup.id });
    await fs.writeFile(path.join(f.workspace, 'part.py'), 'partial restore');
    await fs.writeFile(path.join(f.workspace, 'partial.txt'), 'partial output');
    await createApp(f.root);
    assert.equal(await fs.readFile(path.join(f.workspace, 'part.py'), 'utf8'), 'original');
    await assert.rejects(fs.access(path.join(f.workspace, 'partial.txt')));
    await assert.rejects(fs.access(path.join(f.store.projectRoot(f.id), 'history', 'pending.json')));
  } finally { await f.cleanup(); }
});
test('HTTP saves checkpoint both states, reject stale editor text, and respect the project mutation lock', async () => {
  const f = await fixture(); const { app, store } = await createApp(f.root); const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${f.id}`;
  const save = (text: string, baseText: string | null) => fetch(`${url}/file`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'part.py', text, baseText }) });
  try {
    assert.equal((await save('radius = 3', null)).status, 200);
    assert.equal((await save('radius = 5', null)).status, 409);
    assert.equal((await save('radius = 5', 'radius = 3')).status, 200);
    const revisions = await fetch(`${url}/history`).then(r => r.json()); assert.equal(revisions.length, 4);
    assert.equal(revisions[0].kind, 'after-save'); assert.equal(revisions[1].kind, 'before-save');
    assert.equal(await fetch(`${url}/history/${revisions[1].id}/file?path=part.py`).then(r => r.text()), 'radius = 3');
    const release = store.acquire(f.id);
    try {
      assert.equal((await save('radius = 9', 'radius = 5')).status, 409);
      assert.equal((await fetch(`${url}/history`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 409);
      const form = new FormData(); form.set('file', new Blob(['test']), 'part.stl');
      assert.equal((await fetch(`${url}/upload`, { method: 'POST', body: form })).status, 409);
    } finally { release(); }
    assert.equal(await fs.readFile(path.join(f.workspace, 'part.py'), 'utf8'), 'radius = 5');
    const diff = await fetch(`${url}/history/${revisions[1].id}/compare`).then(r => r.json());
    const response = await fetch(`${url}/history/${revisions[1].id}/restore`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fingerprint: diff.fingerprint }) });
    assert.equal(response.status, 200, await response.text());
    assert.equal(await fs.readFile(path.join(f.workspace, 'part.py'), 'utf8'), 'radius = 3');
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup(); }
});
test('uploading the same name with identical bytes reuses the earlier import without new revisions', async () => {
  const f = await fixture(); const { app } = await createApp(f.root); const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${f.id}`;
  const upload = async (bytes: string, name: string) => { const form = new FormData(); form.set('file', new Blob([bytes]), name); const r = await fetch(`${url}/upload`, { method: 'POST', body: form }); return { status: r.status, body: await r.json() }; };
  const revisions = async () => (await fetch(`${url}/history`).then(r => r.json())).length;
  try {
    const first = await upload('solid a', 'part.stl'); assert.equal(first.status, 200); assert.equal(first.body.duplicate, undefined);
    const count = await revisions();
    assert.deepEqual(await upload('solid a', 'part.stl'), { status: 200, body: { path: first.body.path, name: 'part.stl', duplicate: true } });
    assert.equal(await revisions(), count);
    const renamed = await upload('solid a', 'other.stl'), changed = await upload('solid b', 'part.stl');
    for (const result of [renamed, changed]) { assert.equal(result.body.duplicate, undefined); assert.notEqual(result.body.path, first.body.path); }
    assert.equal((await fs.readdir(path.join(f.workspace, 'imports'))).length, 3);
    assert.equal(await revisions(), count + 4);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup(); }
});
