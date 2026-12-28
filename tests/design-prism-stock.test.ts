import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { Builds, encodePublication } from '../server/builds.js';
import { capturedPrismStock, frozenPublication } from '../server/design-context.js';
import { Events } from '../server/events.js';
import { exportRoutes } from '../server/exports.js';
import { History } from '../server/history.js';
import { manifestReader, modelRecord } from '../server/native-export.js';
import { checkSelection, NativePlugins, type NativeInput, type NativeHistoryFeature } from '../server/native-plugins.js';
import { offeredToken } from './native-selection.js';
import { Store, jsonWrite } from '../server/storage.js';
import { parseDesignRecord, type DesignFeature } from '../shared/design-record.js';

const python=process.env.STUDIO_TEST_OCP_PYTHON;
const model=`import cadflow as cad
# ---- params ----
Slot = 8
# ---- feature: rounded casting ----
with cad.Model() as m:
    block = m.box(48, 30, 12)
    base = m.fillet(block, 1)
    assert base.validate().ok and block.volume > base.volume > 0
    base.export_step("before.step")
    positioned = m.translate(base, 5, -3, 2)
    tool = m.translate(m.box(Slot, 9, 18), 16, 8, -1)
    cut = m.cut(positioned, tool)
    assert cut.validate().ok and 0 < cut.volume < base.volume
    rib = m.translate(m.box(6, 4, 5), 37, 7, 13)
    joined = m.union(cut, rib)
    assert joined.validate().ok and joined.volume > cut.volume
    final = m.rotate(joined, 27, (2, -1, 3), (1, 4, -3))
    final.export_step("result.step")
`;
const graph=`import cadflow as cad
# ---- params ----
Depth = 24
# ---- feature: tapered stock ----
with cad.GraphSession():
    lower = cad.make_rectangle_rwire(48, 34)
    upper = cad.make_rectangle_rwire(40, 28, (0, 0, 16))
    base = cad.loft_rsolid([lower, upper], ruled=True)
    cad.export_step(base, "before.step")
    wire = cad.make_polyline_rwire([(-4,-6,-3),(7,-6,-3),(4,5,-3)], closed=True)
    tool = cad.extrude_rsolid(cad.make_face_from_wire_rface(wire), direction=(0,0,1), distance=Depth)
    cut = cad.cut_rsolid(base, tool)
    cad.export_step(cad.rotate_shape(cut, 31, (3,1,-2), (7,0,1)), "result.step")
`;

const shell=`import cadflow as cad
with cad.Model() as m:
    base = m.shell(m.box(48, 30, 12), 1, [5])
    base.export_step("before.step")
    shifted = m.translate(base, 3, -2, 4)
    slot = m.translate(m.box(8, 9, 20), 12, 9, 0)
    m.rotate(m.cut(shifted, slot), 29, (1, -2, 4)).export_step("result.step")
`;
const mixed=`import cadflow as cad
with cad.GraphSession(), cad.Workplane(origin=(5,-4,7),normal=(1,2,3),x_dir=(2,-1,0)):
    lower = cad.make_rectangle_rwire(48, 34)
    upper = cad.make_rectangle_rwire(40, 28, (0, 0, 16))
    base = cad.loft_rsolid([lower, upper], ruled=True)
    cad.export_step(base, "before.step")
    slot = cad.make_box_rsolid(6, 8, 22, (-9,0,-2))
    bit = cad.make_cylinder_rsolid(2, 22, (9,0,-2))
    cut = cad.cut_rsolid(base, slot, bit, skip_non_intersecting=False)
    cad.export_step(cad.rotate_shape(cut, 23, (2,-1,3)), "result.step")
`;
const complex=`import cadflow as cad
with cad.GraphSession():
    blank = cad.make_box_rsolid(50, 38, 16)
    crown = cad.make_sphere_rsolid(7, (12,0,15))
    base = cad.union_rsolid(blank, crown)
    cad.export_step(base, "before.step")
    slot = cad.make_box_rsolid(5, 6, 20, (-12,0,-2))
    cad.export_step(cad.cut_rsolid(base, slot), "result.step")
`;
const intersection=`import cadflow as cad
with cad.Model() as m:
    block = m.box(42, 30, 12)
    limit = m.translate(m.cylinder(18, 20), 19, 14, -2)
    base = m.intersect(block, limit)
    base.export_step("before.step")
    pad = m.translate(m.cylinder(2, 4), 10, 10, 11)
    joined = m.union(base, pad)
    tool = m.translate(m.box(8, 7, 20), 20, 10, -3)
    m.cut(joined, tool).export_step("result.step")
`;
for (const [operation,candidate] of [['fillet',model],['make_loft_rsolid',graph],['shell',shell],
                                    ['make_loft_rsolid',mixed],['make_union_rsolid',complex],['intersect',intersection]]) {
  const manual=!candidate.includes('# ---- params');
  test('Studio freezes only the unplaced '+operation+' for the '+(manual?'manual':'declared')+' prismatic publication',{skip:!python},async t=>{
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'studio-prism-'));
    const store=new Store(root), history=new History(store), builds=new Builds(store,history,new Events());
    t.after(async()=>{ await builds.dispose(); await fs.rm(root,{recursive:true,force:true}); });
    await store.init();
    await jsonWrite(path.join(root,'runtime.json'),{executable:python});
    const {id}=await store.createProject('housing');
    const run=await builds.start(id,'housing.py',null,undefined,'cadflow',candidate);
    let status=await builds.read(id,run.id);
    while (status.state==='preparing' || status.state==='running') {
      await delay(100);
      status=await builds.read(id,run.id);
    }
    assert.equal(status.state,'succeeded',status.error || status.log);
    await builds.publish(id,run.id,false,{primaryModel:'result.step'});
    const releases=await history.publications(id), release=releases[0];
    const frozen=await frozenPublication(history,id,release,releases);
    const workspace=store.workspace(id), source='housing.step', archive=release.archive;
    const bytes=await frozen.selected.file(source);
    const read=manifestReader(frozen,workspace,source);
    const record=await modelRecord(workspace,source,bytes,archive,read);
    const witness=record?.observedPrismStock;
    assert.ok(witness,status.log);
    assert.equal(record.observedStock,undefined);
    if (manual) {
      assert.deepEqual(record.design?.parameters,[]);
      assert.equal(record.observedParameters,undefined);
      assert.equal(record.observedControlAnalysis,undefined);
      assert.ok(record.design?.nodes.every(n=>!Object.keys(n.parameter_refs).length));
      const manifest:{design_capture:Parameters<typeof capturedPrismStock>[0]} =
        JSON.parse((await frozen.origin.file(archive+'/studio-build-manifest.json')).toString());
      for (const wrong of record.design!.nodes.filter(n=>n.id!==witness.node)) {
        const changed:typeof manifest.design_capture & {prism_stock:{node:string;step:string}} =
          {...manifest.design_capture,prism_stock:{...witness,node:wrong.id}};
        assert.equal(capturedPrismStock(changed,record.design!,true),undefined);
      }
    }
    assert.equal(witness.node,record.design?.nodes.find(n=>n.op===operation)?.id);
    assert.deepEqual(Object.keys(witness).sort(),['node','step']);
    await fs.writeFile(path.join(root,'stock.step'),Buffer.from(witness.step,'base64'));
    await fs.writeFile(path.join(root,'before.step'),await frozen.origin.file(archive+'/before.step'));
    await fs.writeFile(path.join(root,'result.step'),bytes);
    execFileSync(python!,['-I','-B','-c',`import cadflow as cad
with cad.Model() as m:
    before, stock, result = [m.import_step(name+".step") for name in ("before","stock","result")]
    assert stock.validate().ok and result.validate().ok
    assert stock.bbox == before.bbox and stock.volume == before.volume > result.volume > 0
`],{cwd:root});
    assert.equal((await modelRecord(workspace,source,bytes,archive))?.observedPrismStock,undefined);
    assert.equal((await modelRecord(workspace,source,bytes,archive,file=>read(file)))?.observedPrismStock,undefined);
    assert.equal((await modelRecord(workspace,'alias.step',bytes,archive,read))?.observedPrismStock,undefined);
    const file=path.join(store.projectRoot(id),archive,'run.json');
    const input=async()=>({root:workspace,source,archive,revision:release.id,bytes:Buffer.from(bytes),readPublished:read});
    const offered=await offeredToken(t,input);
    await checkSelection(input,offered);
    const app=express();
    app.use(express.json());
    exportRoutes(app,store,history,async (_id,fn)=>fn(),new Events());
    app.use((error:Error & {status?:number},_req:express.Request,res:express.Response,_next:express.NextFunction)=>
      res.status(error.status ?? 500).send(error.message));
    const server=createServer(app);
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>server.close());
    const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/api/projects/'+id+'/native-export';
    const label='Imported stock - Housing';
    const first:NativeHistoryFeature={step:1,sourceId:witness.node,kind:'stock',label,treeName:label,placements:[record.design!.root],
      inputs:undefined,sketchName:undefined,driverInputs:[]};
    const provider={exportModel:async (_action:string,input:NativeInput,parameters:{rows:NativeHistoryFeature[]})=>{
      input.reportHistory!(parameters.rows);
      return Buffer.from('CATPart fixture');
    }};
    t.mock.method(NativePlugins.prototype,'load',async()=>({provider,format:'CATPart',actionFormats:new Map()}));
    const post=(rows:object[],action='stock-prism')=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({provider:'coserve-catia',path:source,token:offered,action,parameters:{rows}})});
    for (const extra of [{kind:'pad'},{step:2},{sourceId:'other'},{treeName:'Pad.1'},{inputs:[1]},{treeNames:['Pad.1']},
      {profileStep:2},{profileSources:[]},{sketchName:'Sketch.1'},{primitiveId:'tool'},{groupIds:['inherited']},
      {driverInputs:[{name:'Slot',formula:'Slot'}]}])
      assert.equal((await post([{...first,...extra}])).status,502);
    assert.equal((await post([first,first])).status,502);
    assert.equal((await post([first],'history')).status,502);
    await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
    const response=await post([first]);
    assert.equal(response.status,201);
    const receipt=JSON.parse(await fs.readFile(path.join(workspace,(await response.json()).path+'.json'),'utf8'));
    assert.deepEqual(receipt.historyFeatures,[JSON.parse(JSON.stringify(first))]);
    const saved=JSON.parse(await fs.readFile(file,'utf8'));
    saved.archivedDesign.manifestHash='0'.repeat(64);
    await jsonWrite(file,saved);
    assert.equal((await modelRecord(workspace,source,bytes,archive,read))?.observedPrismStock,undefined);
    await assert.rejects(checkSelection(input,offered),{status:409});
  });
}

test('prism witnesses reject shared profile ancestry, wrong boundaries and noncanonical transport',()=>{
  function node(id:string,op:string,params:DesignFeature['params'],...inputs:string[]):DesignFeature {
    return {id,id_source:'auto',op,params,inputs,parameter_refs:{},
      frame:{origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]}};
  }
  const graph=parseDesignRecord({version:2,engine:'Model',root:'result',parameters:[{name:'W',value:4}],nodes:[
    node('profile','polyline',{closed:true,points:[[0,0,0],[4,0,0],[2,3,0]]}),
    node('face','face',{},'profile'),node('blank','extrude',{x:0,y:0,z:8},'face'),
    node('base','fillet',{radius:1},'blank'),node('tool','extrude',{x:0,y:0,z:12},'face'),
    node('result','cut',{},'base','tool'),
  ]});
  assert.ok(graph);
  const step=Buffer.from('ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n#1 = TEST();\nENDSEC;\nEND-ISO-10303-21;').toString('base64');
  const claim={version:1,analysis:4,parameters:['W'],control_analysis:2,prism_stock:{node:'base',step}} as const;
  const capture={...claim,parameters:['W']};
  assert.equal(capturedPrismStock(capture,graph),undefined);
  graph.nodes[4]=node('tool','box',{width:4,depth:2,height:10});
  assert.deepEqual(capturedPrismStock(capture,graph),capture.prism_stock);
  const cylinder=node('boss','cylinder',{radius:2,height:5});
  const placed=node('placed','translate',{x:1,y:2,z:3},'boss');
  const blank=graph.nodes.slice(0,4);
  const raised=node('raised','union',{},'base','placed');
  const finished=node('finish','fillet',{radius:0.5},'raised');
  const bit=node('bit','cylinder',{radius:1,height:14});
  const drilled=node('drilled','cut',{},'base','bit');
  const cases=[
    [...blank,cylinder,placed,raised],
    [...blank,cylinder,placed,raised,finished],
    [...blank,bit,drilled,cylinder,placed,node('mixed','union',{},'drilled','placed')],
    [...blank,bit,drilled,node('finishedBore','chamfer',{distance:0.25},'drilled')],
    [...blank,bit,drilled],
    [cylinder,node('base','fillet',{radius:0.5},'boss'),placed,raised],
  ];
  for (const [index,nodes] of cases.entries()) {
    const design=parseDesignRecord({...graph,nodes,root:nodes.at(-1)!.id});
    assert.ok(design);
    assert.deepEqual(capturedPrismStock(capture,design),index<4 ? capture.prism_stock : undefined);
  }
  const boundaries=execFileSync(process.env.STUDIO_TEST_PYTHON ?? 'python3',['-B','-c',`
import json, sys
from bridge import prism_stock_node
print(json.dumps([prism_stock_node(d) for d in json.load(sys.stdin)]))
`],{cwd:new URL('../resources/parametric/',import.meta.url),
    input:JSON.stringify(cases.map(nodes=>({...graph,nodes,root:nodes.at(-1)!.id}))),encoding:'utf8'});
  assert.deepEqual(JSON.parse(boundaries),['base','base','base','base',null,null]);
  for (const prism_stock of [{node:'blank',step},{node:'base',step:step+' '},{node:'base',step,extra:true}]) {
    const altered={...capture,prism_stock};
    assert.equal(capturedPrismStock(altered,graph),undefined);
  }
  const budget=2*1024*1024;
  const record={design_capture:capture,padding:''};
  record.padding=' '.repeat(budget-Buffer.byteLength(JSON.stringify(record))+1);
  const full=JSON.stringify(record);
  assert.equal(encodePublication(record,capture),full);
  const trimmed=JSON.parse(encodePublication(record,capture,[],budget));
  assert.deepEqual(trimmed.design_capture,{version:1,analysis:4,parameters:['W'],control_analysis:2});
});
