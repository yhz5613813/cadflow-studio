import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Builds } from '../server/builds.js';
import { DESIGN_ARCHIVE_FILE, DESIGN_INLINE_BYTES, DESIGN_MAX_BYTES, readDesignManifest } from '../server/design-storage.js';
import { Events } from '../server/events.js';
import { History } from '../server/history.js';
import { jsonWrite, Store } from '../server/storage.js';

test('single CAD STEP feedback follows the completed preview and the frozen publication independently', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'studio-feedback-'));
  const store = new Store(root);
  await store.init();
  const events = new Events(), history = new History(store), builds = new Builds(store,history,events);
  t.after(async () => {
    await builds.dispose();
    events.dispose();
    await fs.rm(root,{recursive:true,force:true});
  });
  const python = process.env.STUDIO_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  await jsonWrite(path.join(root,'runtime.json'),{executable:python});
  const step = '#1=MANIFOLD_SOLID_BREP(1)';
  const hash = createHash('sha256').update(step).digest('hex');
  const file = '.cadflow-preview/'+hash+'.json';
  const common = {id_source:'section',label:'private heading',parameter_refs:{},
    frame:{origin:[2,3,5],x_axis:[0,1,0],y_axis:[0,0,1],z_axis:[1,0,0]}};
  const record = {source_sha256:hash,design_record:{version:2,engine:'Model',root:'result',
    parameters:[{name:'a',label:'private label',value:2},{name:'b',label:'private label',value:3},{name:'c',label:'c',value:4}],
    nodes:[
      {...common,id:'stock',op:'box',inputs:[],params:{width:2,depth:3,height:4}},
      {...common,id:'tool',op:'cylinder',inputs:[],params:{radius:1,height:5}},
      {...common,id:'result',op:'cut',inputs:['stock','tool'],params:{}},
    ]}};
  async function build(payload?: string, extra = '', engine: 'cadflow'|'gmsh' = 'cadflow', saved: string | null = null) {
    const {id} = await store.createProject('Feedback');
    const source = [
      'from pathlib import Path',
      'Path("body.stp").write_text("'+step+'")',
      'Path(".cadflow-preview").mkdir(exist_ok=True)',
      payload && 'Path("'+file+'").write_text('+JSON.stringify(payload)+')',
      extra,
    ].filter(Boolean).join('\n');
    if (saved !== null) await fs.writeFile(path.join(store.workspace(id),'body.py'),saved);
    const {id:run} = await builds.start(id,'body.py',saved,undefined,engine,source);
    let result = await builds.read(id,run);
    const deadline = Date.now()+30000;
    while (['preparing','running'].includes(result.state) && Date.now()<deadline) {
      await new Promise(resolve=>setTimeout(resolve,30));
      result = await builds.read(id,run);
    }
    assert.equal(result.state,'succeeded',result.error);
    return {id,run,feedback:result.designFeedback,preview:path.join(root,'build-work',run,file)};
  }
  const first = await build(JSON.stringify(record));
  assert.deepEqual(first.feedback,{stage:'build',status:'captured',parameterCount:3,
    parametersWithoutDistinctLabel:1,duplicateParameterLabels:1,sameStockCutHeadings:1});
  const large = JSON.stringify({...record,native_tree:'x'.repeat(DESIGN_INLINE_BYTES)});
  await fs.writeFile(first.preview,large);
  // A failed snapshot leaves no exclusive-create archive blocking the next attempt.
  const snapshot = t.mock.method(history,'snapshot',async () => { throw new Error('snapshot failed'); });
  await assert.rejects(builds.publish(first.id,first.run),/snapshot failed/);
  snapshot.mock.restore();
  const receipt = await builds.publish(first.id,first.run);
  assert.deepEqual(receipt.designFeedback,{...first.feedback,stage:'published'});
  const files = await history.revisionFiles(first.id,receipt.revision!);
  const manifest = await files.file(receipt.path+'/studio-build-manifest.json');
  assert.ok(manifest.length <= DESIGN_INLINE_BYTES);
  assert.ok(JSON.parse(manifest.toString()).design_archive);
  const expanded = JSON.parse((await readDesignManifest(manifest,receipt.path,files.file)).toString());
  assert.deepEqual(expanded.design_record,record.design_record);
  assert.equal(expanded.native_tree,'x'.repeat(DESIGN_INLINE_BYTES));
  assert.equal(expanded.source_sha256,hash);
  await fs.writeFile(first.preview,'{}');
  assert.deepEqual(await builds.publish(first.id,first.run),receipt);
  assert.deepEqual((await builds.read(first.id,first.run)).designFeedback,first.feedback);

  const collisions = await build(JSON.stringify({...record,design_record:{...record.design_record,parameters:[
    {name:'hole_diameter',value:5},{name:'drain',label:'孔径',value:8},
    {name:'Vent_gap',label:'Vent_gap',value:4},{name:'clearance',label:'Vent gap',value:2},
    {name:'width',value:10},{name:'WIDTH',value:12},
    {name:'height',label:'Outlet height',value:3},{name:'other',label:'Height',value:6},
  ]}}));
  // The width pair collides in both locales; the explicitly renamed height does not.
  assert.equal(collisions.feedback?.duplicateParameterLabels,3);
  assert.equal((await builds.publish(collisions.id,collisions.run)).designFeedback?.duplicateParameterLabels,3);

  const growing = await build(JSON.stringify(record));
  const readFile = fs.readFile;
  const read = t.mock.method(fs,'readFile',async (...args: Parameters<typeof readFile>) => {
    // Grow after stat with valid JSON whitespace that won't enlarge the serialized manifest.
    if (args[0] === growing.preview) await fs.appendFile(growing.preview,Buffer.alloc(DESIGN_MAX_BYTES,32));
    return readFile(...args);
  });
  const grown = await builds.publish(growing.id,growing.run);
  read.mock.restore();
  assert.deepEqual(grown.designFeedback,{stage:'published',status:'too-large'});

  const [stock, tool, result] = record.design_record.nodes;
  const equalInputs = {...record,design_record:{...record.design_record,
    parameters:['a','b','c','d','e','f','g','h'].map(name=>({name,value:2})),
    nodes:[
      {...stock,parameter_refs:{width:['a'],depth:['b'],height:['a','b']},
        direct_parameters:{width:'a'},parameter_scales:{depth:{parameter:'b',op:'multiply',constant:1.5}},
        parameter_combinations:{height:{terms:[{parameter:'a',scale:1},{parameter:'b',scale:1}],offset_mm:0}}},
      {...tool,parameter_refs:{radius:['a']},parameter_affines:{radius:{parameter:'a',scale:1,offset_mm:-1}}},
      result,
    ]}};
  const mapped = await build(JSON.stringify(equalInputs));
  assert.ok(mapped.feedback?.status === 'captured');
  assert.equal('parameterGaps' in mapped.feedback,false);
  const gaps = {...record,design_record:{...equalInputs.design_record,nodes:[
    {...stock,id_source:'auto',label:undefined,parameter_refs:{width:['c','b'],depth:['b']},untraced_parameters:['c']},
    {...tool,parameter_refs:{height:['d','e','f','g']},untraced_parameters:['b']},
    {...result,untraced_parameters:['h','c']},
  ]}};
  const traced = await build(JSON.stringify(gaps));
  assert.deepEqual(traced.feedback?.parameterGaps,{parameterCount:7,examples:[
    {parameter:'c',featureId:'stock',kind:'untraced'},
    {parameter:'b',featureId:'stock',kind:'dependencyOnly',path:'width'},
    ...['d','e','f','g'].map(parameter=>({parameter,featureId:'tool',kind:'dependencyOnly',path:'height'})),
  ]});
  await jsonWrite(traced.preview,{...record,design_record:{...equalInputs.design_record,
    nodes:[...equalInputs.design_record.nodes.slice(0,2),{...result,untraced_parameters:['f']}]}});
  const frozen = await builds.publish(traced.id,traced.run);
  assert.deepEqual(frozen.designFeedback?.parameterGaps,{parameterCount:1,
    examples:[{parameter:'f',featureId:'result',kind:'untraced'}]});
  await jsonWrite(traced.preview,equalInputs);
  assert.deepEqual(await builds.publish(traced.id,traced.run),frozen);
  assert.deepEqual((await builds.read(traced.id,traced.run)).designFeedback,traced.feedback);

  // h would fall outside the sample. Newly declared g and unchanged f have the same value.
  const mixed = {...gaps,design_record:{...gaps.design_record,nodes:[
    gaps.design_record.nodes[0],
    {...tool,parameter_refs:{height:['d','e','f','g','h'],radius:['h']},untraced_parameters:['b']},
    gaps.design_record.nodes[2],
  ]}};
  const edited = await build(JSON.stringify(mixed),'# ---- params ----\nf = 2\ng = 2\nh = 2','cadflow',
    '# ---- params ----\nf = 2\nh = 0');
  const editedGaps = {parameterCount:7,examples:[
    {parameter:'h',featureId:'tool',kind:'dependencyOnly',path:'height'},
    {parameter:'h',featureId:'result',kind:'untraced'},
    {parameter:'c',featureId:'stock',kind:'untraced'},
    {parameter:'b',featureId:'stock',kind:'dependencyOnly',path:'width'},
    ...['d','e'].map(parameter=>({parameter,featureId:'tool',kind:'dependencyOnly',path:'height'})),
  ]};
  assert.deepEqual(edited.feedback?.parameterGaps,editedGaps);
  const published = await builds.publish(edited.id,edited.run);
  assert.deepEqual(published.designFeedback?.parameterGaps,editedGaps);
  await jsonWrite(edited.preview,record);
  assert.deepEqual(await builds.publish(edited.id,edited.run),published);

  const sparse = await build(JSON.stringify({...gaps,design_record:{...gaps.design_record,nodes:[
    gaps.design_record.nodes[0],{...tool,untraced_parameters:['b']},{...result,untraced_parameters:['c']},
  ]}}));
  assert.deepEqual(sparse.feedback?.parameterGaps,{parameterCount:2,examples:[
    {parameter:'c',featureId:'stock',kind:'untraced'},
    {parameter:'b',featureId:'stock',kind:'dependencyOnly',path:'width'},
    {parameter:'c',featureId:'stock',kind:'dependencyOnly',path:'width'},
    {parameter:'b',featureId:'tool',kind:'untraced'},
  ]});

  const missing = await build();
  assert.deepEqual(missing.feedback,{stage:'build',status:'missing'});
  await jsonWrite(missing.preview,record);
  assert.deepEqual((await builds.publish(missing.id,missing.run)).designFeedback,{...first.feedback,stage:'published'});
  const retry = await build(JSON.stringify(record));
  const workspace = store.workspace(retry.id);
  await fs.writeFile(path.join(workspace,'body.step'),'external CAD edit');
  let confirmFiles = '';
  await assert.rejects(builds.publish(retry.id,retry.run),(error: Error & {confirmFiles:string})=>!!(confirmFiles=error.confirmFiles));
  assert.equal('archivedDesign' in await builds.read(retry.id,retry.run),false);
  await fs.writeFile(path.join(workspace,'builds',retry.run,'studio-build-manifest.json'),'{}');
  assert.equal((await builds.publish(retry.id,retry.run,false,{confirmFiles})).designFeedback,undefined);
  const archived = await build(JSON.stringify(record),`import json
p = Path("${file}")
p.write_text(json.dumps(dict(json.loads(p.read_text()), native_tree="x" * ${DESIGN_INLINE_BYTES})))`);
  assert.deepEqual(archived.feedback,first.feedback);
  const archivedWorkspace = store.workspace(archived.id);
  await fs.writeFile(path.join(archivedWorkspace,'body.step'),'external CAD edit');
  await assert.rejects(builds.publish(archived.id,archived.run),(error: Error & {confirmFiles:string})=>!!(confirmFiles=error.confirmFiles));
  await fs.writeFile(path.join(archivedWorkspace,'builds',archived.run,DESIGN_ARCHIVE_FILE),'changed');
  assert.equal((await builds.publish(archived.id,archived.run,false,{confirmFiles})).designFeedback,undefined);
  const unreadable = await build(JSON.stringify(record));
  const index = t.mock.method(history,'revisionFiles',async () => {
    throw Object.assign(new Error('revision index read failed'),{code:'EIO'});
  });
  const committed = await builds.publish(unreadable.id,unreadable.run);
  index.mock.restore();
  assert.equal(committed.revision,(await history.publications(unreadable.id))[0].id);
  assert.equal(committed.designFeedback,undefined);
  assert.deepEqual(await builds.publish(unreadable.id,unreadable.run),committed);
  for (const status of ['unavailable','failed']) {
    assert.deepEqual((await build(JSON.stringify({source_sha256:hash,design_status:status}))).feedback,{stage:'build',status});
  }
  assert.deepEqual((await build(JSON.stringify({source_sha256:hash,design_record:{}}))).feedback,{stage:'build',status:'invalid'});
  const multi = await build(JSON.stringify(record),'Path("other.step").write_text("'+step+'")');
  assert.equal(multi.feedback,undefined);
  assert.equal((await builds.publish(multi.id,multi.run,false,{primaryModel:'body.stp'})).designFeedback,undefined);
  const executable = execFileSync(python,['-c','import sys; print(sys.executable)'],{encoding:'utf8'}).trim();
  await jsonWrite(path.join(root,'thermal-runtime.json'),{executable});
  const thermal = await build(JSON.stringify(record),'','gmsh');
  assert.equal(thermal.feedback,undefined);
  assert.equal((await builds.publish(thermal.id,thermal.run)).designFeedback,undefined);
});
