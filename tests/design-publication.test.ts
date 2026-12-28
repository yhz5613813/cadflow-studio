import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.js';
import { encodePublication, verifiedCapture } from '../server/builds.js';
import { jsonWrite } from '../server/storage.js';
import type { DesignRecord } from '../shared/design-record.js';

const python = process.env.STUDIO_TEST_OCP_PYTHON;
const provider = 'capture-reader';
async function studio(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'studio capture-'));
  const {app,store,history,events,builds,parametric} = await createApp(root);
  const server = createServer(app);
  t.after(async()=>{
    events.dispose();
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await builds.dispose();
    await parametric.dispose();
    await fs.rm(root,{recursive:true,force:true});
  });
  await jsonWrite(path.join(root,'runtime.json'),{executable:python});
  await jsonWrite(path.join(root,'parametric-runtime.json'),{python});
  const dir = path.join(root,'native-plugins',provider);
  await jsonWrite(path.join(dir,'provider.json'),{id:provider,version:'1.0.0',apiVersion:1,entry:'provider.ts',
    settings:'client/settings.json',resources:[],format:'json'});
  await jsonWrite(path.join(dir,'client/settings.json'),{});
  await jsonWrite(path.join(dir,'config.json'),{});
  await jsonWrite(path.join(dir,'package.json'),{type:'module'});
  await fs.writeFile(path.join(dir,'provider.ts'),`
export function createProvider(host) {
  return {
    async actions(input) {
      const {root,source,bytes,archive,readPublished,revision} = input;
      const record = await host.modelRecord(root,source,bytes,archive,readPublished);
      let identityChecks;
      if (record?.observedStock) {
        const replay = await host.modelRecord(root,source,bytes,archive,name=>readPublished(name));
        const alias = await host.modelRecord(root,'copy.step',bytes,archive,readPublished);
        identityChecks = [replay,alias].map(item=>({
          version:item?.design?.version, observed:item?.observedParameters, stock:item?.observedStock,
          control:item?.observedControlAnalysis
        }));
      }
      const detail = JSON.stringify({revision, observed:record?.observedParameters, stock:record?.observedStock,
        control:record?.observedControlAnalysis, design:record?.design, identityChecks});
      return {offers:[{id:'inspect',label:'Capture',detail,source:true}],warnings:[]};
    },
    async exportModel() { throw Error('Inspection must never export'); },
    async saveCopy() { throw Error('Inspection must never save'); }
  };
}`);
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const {id,partId} = await store.createProject('Block');
  const workspace = store.workspace(id);
  const url = 'http://127.0.0.1:'+(server.address() as AddressInfo).port+'/api/projects/'+id;
  async function request(route:string, body?:object) {
    const res = await fetch(url+route,body ? {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)} : {});
    const result = await res.json();
    assert.ok(res.ok,JSON.stringify(result));
    return result;
  }
  async function finish(route:string) {
    const end = Date.now()+120000;
    for (;;) {
      const status = await request(route);
      const job = status.job ?? status;
      if (!['running','preparing'].includes(job.state) || Date.now()>end) {
        assert.equal(job.state,'succeeded',job.error || job.log);
        return job;
      }
      await new Promise(resolve=>setTimeout(resolve,150));
    }
  }
  async function inspect(source:string) {
    const menu = await request('/native-export/actions?path='+encodeURIComponent(source));
    const offer = menu.offers.find((item:{provider:string})=>item.provider===provider);
    assert.ok(offer?.token,JSON.stringify(menu.warnings));
    return JSON.parse(offer.detail);
  }
  async function publishSource() {
    const status = await request('/parametric');
    assert.equal(status.running,false);
    assert.ok(Object.hasOwn(status,'currentRevision'));
    await request('/parametric/publish',{partId,baseRevision:status.currentRevision,editorId:null});
    await finish('/parametric');
    return (await history.publications(id))[0];
  }
  return {id,workspace,history,request,finish,inspect,publishSource};
}

const script = `import cadflow as cad
from pathlib import Path
# ---- params ----
Span = 18
# ---- feature: stock ----
out = Path("nested parts")
out.mkdir()
with cad.Model() as model:
    block = model.box(Span,12,5)
    block.export_step(str(out / "stock.step"))
    (out / "copy.step").write_bytes((out / "stock.step").read_bytes())
`;

test('control analysis requires exact witnessed inputs and an independent matching receipt',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'control-capture-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const receipt=path.join(dir,'receipt.json'), model='part.step';
  const declared=[{name:'Radius',value:4}];
  const design:DesignRecord={version:2,engine:'Model',root:'body',parameters:declared,nodes:[{
    id:'body',id_source:'name',label:'Boss',op:'cylinder',params:{radius:4,height:12},inputs:[],
    frame:{origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]},
    parameter_refs:{radius:['Radius']},direct_parameters:{radius:'Radius'},
  }]};
  const base={version:1,analysis:4,parameters:['Radius']};
  const current={...base,control_analysis:2};
  async function witness(claim:object) {
    const payload=Buffer.from(JSON.stringify({design_record:design,design_capture:claim}));
    await jsonWrite(receipt,{[model]:createHash('sha256').update(payload).digest('hex')});
    return payload;
  }
  for (const claim of [base,{...base,stock_operand_analysis:1},...([1,3,true,'2'].map(control_analysis=>({...base,control_analysis})))]) {
    assert.deepEqual(await verifiedCapture(receipt,model,await witness(claim),claim,design,declared),base);
  }
  const headings={...current,parameters:[],heading_ids:['body']};
  assert.deepEqual(await verifiedCapture(receipt,model,await witness(headings),headings,design,[],declared),
    {version:1,analysis:4,parameters:[],heading_ids:['body']});
  const oversized={...current,stock:{node:'body',step:'A'.repeat(4*Math.ceil(8*1024*1024/3))}};
  assert.deepEqual(await verifiedCapture(receipt,model,await witness(oversized),oversized,design,declared),current);
  const payload=await witness(current);
  assert.deepEqual(await verifiedCapture(receipt,model,payload,current,design,declared),current);
  assert.equal(await verifiedCapture(receipt,model,payload,base,design,declared),undefined);
  assert.equal(await verifiedCapture(receipt,model,payload,current,design,[{name:'Radius',value:5}]),undefined);
  assert.equal(await verifiedCapture(receipt,model,payload,current,{...design,root:'other'},declared),undefined);
  await jsonWrite(receipt,{[model]:'0'.repeat(64)});
  assert.equal(await verifiedCapture(receipt,model,payload,current,design,declared),undefined);
});

test('real script capture follows the chosen nested export through Studio and ignores a copied STEP', {skip:!python}, async t=>{
  const {id,workspace,history,request,finish,inspect} = await studio(t);
  const run = await request('/builds',{source:'block.py',expectedSource:null,engine:'cadflow',candidate:script+'\nimport sys\nsys.exit(0)\n'});
  await finish('/builds/'+run.id);
  await request('/builds/'+run.id+'/publish',{primaryModel:'nested parts/stock.step'});
  const [release] = await history.publications(id);
  const file = release.archive+'/studio-build-manifest.json';
  const manifest = JSON.parse((await history.file(id,release.id,file)).toString());
  assert.deepEqual(manifest.design_capture,{version:1,analysis:4,parameters:['Span'],control_analysis:2});
  const result = await inspect('block.step');
  assert.equal(result.revision,release.id);
  assert.deepEqual(result.observed,['Span']);
  assert.equal(result.control,2);
  assert.equal(result.stock,undefined);
  assert.deepEqual(result.design,manifest.design_record);
  await fs.copyFile(path.join(workspace,'block.step'),path.join(workspace,'copy.step'));
  assert.equal((await inspect('copy.step')).observed,undefined);
});

test('published GraphSession inputs require current analysis while older records stay readable', {skip:!python}, async t=>{
  const {id,workspace,history,request,finish,inspect} = await studio(t);
  const candidate = `import cadflow as cad
# ---- params ----
Diameter = 9
# ---- feature: turned stock ----
with cad.GraphSession():
    body = cad.make_cylinder_rsolid(Diameter/2, 24)
    cad.export_step(cad.rotate_shape(body, 37, (1, 2, 3)), "shaft.step")
`;
  const run = await request('/builds',{source:'shaft.py',expectedSource:null,engine:'cadflow',candidate});
  await finish('/builds/'+run.id);
  await request('/builds/'+run.id+'/publish',{primaryModel:'shaft.step'});
  const [release] = await history.publications(id);
  const file = 'studio-build-manifest.json';
  const manifest = JSON.parse((await history.file(id,release.id,release.archive+'/'+file)).toString());
  assert.deepEqual(manifest.design_capture,{version:1,analysis:4,parameters:['Diameter'],control_analysis:2});
  const current = await inspect('shaft.step');
  assert.equal(current.design.engine,'GraphSession');
  assert.deepEqual(current.observed,['Diameter']);
  assert.equal(current.stock,undefined);
  assert.equal(current.control,2);

  const requestId = randomUUID(), archive = 'builds/'+requestId;
  await jsonWrite(path.join(workspace,archive,file),{...manifest,id:requestId,
    design_capture:{...manifest.design_capture,analysis:3}});
  const step = await history.file(id,release.id,'shaft.step');
  await history.publish(id,{requestId,archive,primarySource:release.primarySource,sources:release.sources},
    new Map([['shaft.step',step]]),release.id);
  const previous = await inspect('shaft.step');
  const expected:DesignRecord = structuredClone(current.design);
  assert.ok(expected.nodes.some(node=>Object.keys(node.parameter_refs).length));
  for (const node of expected.nodes) {
    node.parameter_refs = {};
    delete node.direct_parameters;
    delete node.parameter_scales;
    delete node.parameter_affines;
    delete node.parameter_combinations;
    if (node.id===expected.root) node.untraced_parameters=['Diameter'];
  }
  assert.deepEqual(previous.design,expected);
  assert.equal(previous.observed,undefined);
  assert.ok(!Object.hasOwn(previous,'control'));
});

test('published GraphSession stock belongs only to the verified export before the entire cut suffix', {skip:!python}, async t=>{
  const {id,history,request,finish,inspect} = await studio(t);
  const candidate = `import cadflow as cad
# ---- params ----
D = 10
E = 10
# ---- feature: turned extrusion ----
with cad.GraphSession():
    wire = cad.make_polyline_rwire([(-49,-28,0),(34,-28,0),(51,8,0),(27,31,0),(-43,24,0)], closed=True)
    blank = cad.extrude_rsolid(cad.make_face_from_wire_rface(wire), direction=(0,0,1), distance=17)
    a = cad.make_cylinder_rsolid(D/2,90,(-21,2,-30))
    b = cad.make_cylinder_rsolid(E/2,90,(19,1,-30))
    cut = cad.cut_rsolid(cad.cut_rsolid(blank,b),a)
    cad.export_step(cad.rotate_shape(cut,37,(1,-2,3),(4,8,-6)), "input.step")
`;
  const run = await request('/builds',{source:'part.py',expectedSource:null,engine:'cadflow',candidate});
  await finish('/builds/'+run.id);
  await request('/builds/'+run.id+'/publish',{primaryModel:'input.step'});
  const [release] = await history.publications(id);
  const published = await inspect('part.step');
  assert.equal(published.revision,release.id);
  assert.equal(published.design.engine,'GraphSession');
  assert.deepEqual(published.observed,['D','E']);
  assert.ok(published.stock);
  assert.equal(published.stock.node,published.design.nodes.find((n:{op:string})=>n.op==='make_extrude_rsolid').id);
  const manifest = JSON.parse((await history.file(id,release.id,release.archive+'/studio-build-manifest.json')).toString());
  assert.deepEqual(published.stock,manifest.design_capture.stock);
  assert.equal(manifest.design_capture.control_analysis,2);
  assert.ok(!Object.hasOwn(manifest.design_capture,'stock_operand_analysis'));
  assert.equal(published.control,2);
  assert.deepEqual(published.identityChecks,[{version:2},{version:2}]);
  const {heading_ids,...capture} = manifest.design_capture;
  const padded = {...manifest,design_capture:capture,padding:''};
  const budget = 2*1024*1024;
  padded.padding = 'x'.repeat(budget-Buffer.byteLength(JSON.stringify(padded)));
  const atLimit = JSON.stringify(padded);
  assert.equal(encodePublication(padded,capture,[],budget),atLimit);
  padded.padding += 'x';
  const full = JSON.stringify(padded);
  assert.equal(encodePublication(padded,capture),full);
  const trimmed = JSON.parse(encodePublication(padded,capture,[],budget)).design_capture;
  assert.deepEqual(trimmed,{version:1,analysis:4,parameters:['D','E'],control_analysis:2});
});

const drilled = script.replace('    block.export_step',`    blank = model.fillet(block,0.6)
    placed = model.translate(blank,7,-3,2)
    cutter = model.translate(model.cylinder(1.5,9),15,3,0)
    cut = model.cut(placed,cutter)
    model.rotate(cut,29,(1,2,3)).export_step`);

test('frozen nested Model export retains the unplaced fillet after sys.exit(0) only for its published identity', {skip:!python}, async t=>{
  const {id,workspace,history,request,finish,inspect} = await studio(t);
  const candidate = drilled+'\nimport sys\nsys.exit(0)\n';
  const run = await request('/builds',{source:'block.py',expectedSource:null,engine:'cadflow',candidate});
  await finish('/builds/'+run.id);
  await request('/builds/'+run.id+'/publish',{primaryModel:'nested parts/stock.step'});
  const [release] = await history.publications(id);
  const file = release.archive+'/studio-build-manifest.json';
  const manifest = JSON.parse((await history.file(id,release.id,file)).toString());
  const {stock,...coverage} = manifest.design_capture;
  assert.deepEqual(coverage,{version:1,analysis:4,parameters:['Span'],control_analysis:2});
  const nodes = manifest.design_record.nodes;
  assert.deepEqual(nodes.map((n:{op:string})=>n.op),['box','fillet','translate','cylinder','translate','cut','rotate']);
  assert.equal(stock.node,nodes[1].id);
  const bytes = Buffer.from(stock.step,'base64');
  assert.ok(bytes.length<=8*1024*1024 && bytes.toString('ascii',0,13)==='ISO-10303-21;');
  assert.ok(!bytes.equals(await history.file(id,release.id,release.archive+'/nested parts/stock.step')));
  const published = await inspect('block.step');
  assert.equal(published.revision,release.id);
  assert.deepEqual(published.observed,['Span']);
  assert.deepEqual(published.stock,stock);
  assert.equal(published.control,2);
  assert.deepEqual(published.identityChecks,[{version:2},{version:2}]);
  assert.deepEqual(published.design,manifest.design_record);
  t.diagnostic('published stock '+stock.node+' ('+bytes.length+' STEP bytes), revision '+release.id);
  await jsonWrite(path.join(workspace,file),{...manifest,design_capture:{...coverage,stock:{...stock,node:nodes[0].id}}});
  assert.deepEqual((await inspect('block.step')).stock,stock);
  const spoof = await inspect(release.archive+'/nested parts/copy.step');
  assert.equal(spoof.observed,undefined);
  assert.equal(spoof.stock,undefined);
  assert.ok(!Object.hasOwn(spoof,'control'));
});

for (const [gap,selected,extra] of [
  ['copied output','copy.step',''],
  ['changed stock','stock.step',`
import base64, hashlib, json
key = hashlib.sha256((out / "stock.step").read_bytes()).hexdigest()
file = Path(".cadflow-preview",key+".json")
data = json.loads(file.read_bytes())
data["design_capture"]["stock"]["step"] = base64.b64encode((out / "stock.step").read_bytes()).decode("ascii")
file.write_text(json.dumps(data))
`],
  ['changed preview','stock.step',`
import hashlib, json
key = hashlib.sha256((out / "stock.step").read_bytes()).hexdigest()
file = Path(".cadflow-preview",key+".json")
data = json.loads(file.read_bytes())
node = data["design_record"]["nodes"][0]
node["parameter_refs"] = {}
node.pop("direct_parameters")
file.write_text(json.dumps(data))
`],
  ['unexecuted declaration','stock.step',''],
]) {
  test('real publication withholds coverage for '+gap,{skip:!python},async t=>{
    const {id,history,request,finish,inspect} = await studio(t);
    const candidate = gap==='unexecuted declaration' ? drilled.replace('Span = 18','Span = 18\nif False:\n    Missing = 5') : drilled+extra;
    const run = await request('/builds',{source:'block.py',expectedSource:null,engine:'cadflow',candidate});
    await finish('/builds/'+run.id);
    await request('/builds/'+run.id+'/publish',{primaryModel:'nested parts/'+selected});
    const [release] = await history.publications(id);
    const manifest = JSON.parse((await history.file(id,release.id,release.archive+'/studio-build-manifest.json')).toString());
    assert.equal(manifest.design_capture,undefined);
    const result = await inspect('block.step');
    assert.equal(result.design.version,2);
    if (gap==='unexecuted declaration') assert.ok(result.design.parameters.some((p:{name:string})=>p.name==='Missing'));
    assert.equal(result.observed,undefined);
    assert.equal(result.stock,undefined);
    assert.ok(!Object.hasOwn(result,'control'));
  });
}

test('real notebook Model capture binds the exported surface to its numeric slider names', {skip:!python}, async t=>{
  const {workspace,request,publishSource,inspect} = await studio(t);
  await request('/parametric/template',{template:'blank'});
  const source = path.join(workspace,'parametric','blank.py');
  const prefix = (await fs.readFile(source,'utf8')).split('    # ---- feature:')[0];
  await fs.writeFile(source,prefix+`    model = cad.Model()
    body = model.bezier_surface([
        [(0, 0, 0), (0, WIDTH, HEIGHT)],
        [(LENGTH, 0, HEIGHT/2), (LENGTH, WIDTH, 0)]])
    return (body,)

# cadflow: surface
`);
  const release = await publishSource();
  const result = await inspect(release.formats[0]);
  assert.equal(result.design.engine,'Model');
  assert.deepEqual(result.observed,['HEIGHT','LENGTH','WIDTH']);
  assert.equal(result.control,2);
  assert.deepEqual(result.design.nodes[0].parameter_refs['points.1.0.2'],['HEIGHT']);
});

test('real notebook capture survives renaming, a different publication, restore and a spoofed workspace manifest', {skip:!python}, async t=>{
  const {id,workspace,history,request,publishSource,inspect} = await studio(t);
  await request('/parametric/template',{template:'blank'});
  const first = await publishSource();
  const step = first.formats.find(name=>name.endsWith('.step'))!;
  const names = ['HEIGHT','LENGTH','WIDTH'];
  const recordPath = first.archive+'/blank.build.json';
  const manifest = JSON.parse((await history.file(id,first.id,recordPath)).toString());
  const pointer = JSON.parse((await history.file(id,first.id,'parametric/published.json')).toString());
  assert.deepEqual(manifest.design_capture,{version:1,analysis:4,parameters:names,control_analysis:2,
    heading_ids:['name:body:make_box_rsolid']});
  assert.deepEqual(pointer.manifest,manifest);
  assert.deepEqual((await inspect(step)).observed,names);
  const source = path.join(workspace,first.primarySource);
  await fs.writeFile(source,(await fs.readFile(source,'utf8')).replaceAll('HEIGHT','rise').replace('rise = 20.0','rise = 35.0'));
  const next = await publishSource();
  assert.deepEqual((await inspect(step)).observed,['LENGTH','WIDTH','rise']);
  await jsonWrite(path.join(workspace,recordPath),{...manifest,design_capture:{version:1,analysis:4,parameters:['WIDTH']}});
  const restored = await history.restorePublication(id,first.id,next.id,randomUUID());
  const result = await inspect(step);
  assert.equal(result.revision,restored.id);
  assert.deepEqual(result.observed,names);
  assert.equal(result.control,2);
  assert.deepEqual(result.design,manifest.design_record);
  const spoof = await inspect(first.archive+'/blank.step');
  assert.deepEqual(spoof.design,manifest.design_record);
  assert.equal(spoof.observed,undefined);
});
