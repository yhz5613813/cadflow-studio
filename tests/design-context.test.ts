import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import express, { type ErrorRequestHandler } from 'express';
import { designContextRoutes, frozenPublication } from '../server/design-context.js';
import { manifestReader, modelRecord } from '../server/native-export.js';
import { catpartSource } from '../server/experimental-catpart.js';
import { publishNativeReceipt } from '../server/native-receipt.js';
import { apiGuard } from '../server/app.js';
import { localeMiddleware } from '../server/locale.js';
import { Events } from '../server/events.js';
import { exportRoutes } from '../server/exports.js';
import { NativePlugins, type NativeBore, type NativeHistoryFeature, type NativeInput, type NativeReferenceFrame, type NativeSurfacePoints, type NativeSurfaceUse } from '../server/native-plugins.js';
import { History } from '../server/history.js';
import { bindPart } from '../server/relations.js';
import { Store, jsonWrite } from '../server/storage.js';
import type { DesignRecord, DesignValue } from '../shared/design-record.js';
import { indexHistoryDrivers } from '../shared/native-history.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function record(): DesignRecord {
  const frame = {origin: [0, 0, 0], x_axis: [1, 0, 0], y_axis: [0, 1, 0], z_axis: [0, 0, 1]} satisfies DesignRecord['nodes'][number]['frame'];
  return {version: 2, engine: 'Model', root: 'name:finish:fillet',
    parameters: [{name: 'width', value: 2, unit: 'cm', unit_scale: 10}, {name: 'D', value: 8, unit: 'mm'}],
    nodes: [
      {id: 'name:body:box', id_source: 'name', label: 'Base', op: 'box', inputs: [], frame,
        params: {width: 20, height: 20, depth: 28}, parameter_refs: {width: ['width'], depth: ['width', 'D']},
        direct_parameters: {width: 'width'}},
      {id: 'name:tool:cylinder', id_source: 'name', label: 'Bore', op: 'cylinder', inputs: [], frame,
        params: {radius: 4, height: 40}, parameter_refs: {radius: ['D'], height: ['D']},
        parameter_affines: {height: {parameter: 'D', scale: 4, offset_mm: 8}},
        parameter_scales: {radius: {parameter: 'D', op: 'divide', constant: 2}}},
      {id: 'name:result:cut', id_source: 'name', label: 'Bore', op: 'cut', inputs: ['name:body:box', 'name:tool:cylinder'],
        frame, params: {clean: true, options: [1,2,3,4]}, parameter_refs: {}, untraced_parameters:['width'], role: 'hole'},
      {id: 'name:finish:fillet', id_source: 'name', label: 'Finish', op: 'fillet', inputs: ['name:result:cut'],
        frame, params: {radius: 4}, parameter_refs: {}},
    ]};
}

async function fixture(t: TestContext, native = false) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'design-context-'));
  const store = new Store(dir), history = new History(store);
  await store.init();
  const project = await store.createProject('machine'), part = await store.createPart(project.id, 'shaft');
  const workspace = store.workspace(part.id), client = 'session-one';
  await bindPart(store, project.id, client, {partId: part.partId!});
  const app = express();
  if (native) app.use('/api',apiGuard,localeMiddleware,express.json());
  designContextRoutes(app, history);
  if (native) exportRoutes(app,store,history,async (_id,action)=>action(),new Events());
  const errors: ErrorRequestHandler = (error, _req, res, _next) => { res.status(error.status ?? 500).json({error: error.message,models:error.models}); };
  app.use(errors);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(dir, {recursive: true, force: true});
  });
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/projects/';
  const get = (revision: string, args: Record<string, string> = {}, root = project.id) =>
    fetch(url + root + '/target/design?' + new URLSearchParams({client, partId: part.partId!, revision, ...args}));
  async function publish(overrides: Record<string, unknown> = {}, notebook = false, text = 'source') {
    const run = randomUUID(), archive = (notebook ? 'parametric/exports/' : 'builds/') + run;
    const source = notebook ? 'parametric/part.py' : 'part.py';
    const manifest = {id: run, source, sourceHash: hash(text), notebook_sha256: hash(text),
      source_sha256: hash('step'), design_record: record(), executable: 'private executable', ...overrides};
    await fs.mkdir(path.dirname(path.join(workspace, source)), {recursive: true});
    await fs.writeFile(path.join(workspace, source), text);
    if (notebook) await jsonWrite(path.join(workspace, 'parametric/published.json'), {source: archive + '/blank.step', template: 'blank', manifest});
    else await jsonWrite(path.join(workspace, archive, 'studio-build-manifest.json'), manifest);
    const previous = (await history.publications(part.id))[0];
    return history.publish(part.id, {requestId: run, primarySource: source, sources: [source], archive},
      new Map([['part.step', Buffer.from('step')]]), previous?.id ?? null);
  }
  async function tree(revision:string,receiptPath:string,treeName:string) {
    const response=await get(revision,{receiptPath,treeName});
    assert.equal(response.status,200);
    const {native}=await response.json();
    assert.deepEqual([native.receiptPath,native.treeName,native.provenance,native.liveLinkVerified],
      [receiptPath,treeName,'at_export',false]);
    return native;
  }
  return {get, tree, publish, history, project, part, store, workspace, client, url};
}

test('exact native receipt uses the bound publication, verified export and actual files', async t=>{
  const provider='coserve-catia', tool='name:tool:cylinder';
  const graph=record(), [base,cylinder]=graph.nodes;
  graph.nodes=[base,cylinder];
  const placements=['near','far'];
  for (const [i,id] of placements.entries()) {
    graph.nodes.push({...cylinder,id,op:'translate',label:id,inputs:[tool],params:{x:i*10,y:0,z:0},parameter_refs:{},
      parameter_affines:undefined,parameter_scales:undefined});
    graph.nodes.push({...base,id:'cut'+i,op:'cut',label:'cut'+i,inputs:[i?'cut0':base.id,id],params:{},
      parameter_refs:{},direct_parameters:undefined});
  }
  graph.nodes.push({...base,id:'shift',op:'translate',inputs:['cut1'],params:{x:2,y:3,z:4},parameter_refs:{},direct_parameters:undefined});
  graph.root='shift';
  let spanWalls:number|undefined;
  const plugin={
    async actions(){return {offers:[{id:'history',label:'History',detail:'',source:true}],warnings:[]};},
    async settings(){return {};}, async saveCopy(){return null;},
    async exportModel(action:string,input:NativeInput|undefined) {
      assert(input?.revision);
      if (action==='control-net' || action==='surface-native') {
        input.reportLinks!({linked:[{name:'width',root:'Net_001'}],unbound:['D']});
        return Buffer.from('surface controls');
      }
      input.reportLinks!(action==='bored-solid' ? {linked:[{name:'D',root:'Diameter'}],unbound:['width']}
        : {linked:[{name:'width',root:'Width'}],unbound:['D']});
      if (action==='bored-solid') input.reportBores!([{bodyName:'Body',treeName:'Local',positionSketch:'Position',
        startPlane:'Plane',localSegment:true,diameterMm:8,fixedDepthMm:10,sketchCenterMm:[0,0],
        sketchInPart:{originMm:[0,0,0],x:[1,0,0],y:[0,1,0]}},
        {bodyName:'Body',treeName:'Mapped',positionSketch:'Mapped position',startPlane:'Plane',
          ...(spanWalls===undefined ? {boreKind:'blind' as const,floorDepthMm:8,entryOffsetMm:2}
            : {boreKind:'through' as const,wallCount:spanWalls}),
          diameterMm:8,fixedDepthMm:10,sketchCenterMm:[10,0],sketchInPart:{originMm:[0,0,0],x:[1,0,0],y:[0,1,0]},
          diameterDriver:{featureId:'cut1',parameter:'D',value:8,scale:1,offset:0},
          boreSource:{cut:{id:'cut1',op:'cut'},cutter:{id:tool,op:'cylinder'},
            toolTransforms:[{id:'far',op:'translate'}],resultTransforms:[{id:'shift',op:'translate'}]}}]);
      else input.reportHistory!([
        {step:1,sourceId:base.id,kind:'plate',label:'Base',placements:[]},
        {step:2,sourceId:tool,kind:'round',label:'Bore',treeName:'Near hole',placements:['near']},
        {step:3,sourceId:'cut0',kind:'cut',label:'Cut',inputs:[1,2],placements:[]},
        {step:4,sourceId:tool,kind:'round',label:'Bore',treeName:'Far hole',placements:['far']},
        {step:5,sourceId:'cut1',kind:'cut',label:'Cut',inputs:[3,4],placements:['shift']}]);
      return Buffer.from('simulated native');
    },
  };
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({provider:plugin,format:'CATPart',actionFormats:new Map()}));
  const a=await fixture(t,true), b=await fixture(t,true);
  const {id}=await a.publish({design_record:graph}), other=await b.publish({design_record:graph});
  const endpoint=(f:typeof a)=>f.url+f.part.id+'/native-export';
  const menu=async (f:typeof a)=>(await (await fetch(endpoint(f)+'/actions?path=part.step')).json()).offers[0].token;
  const send=(token:string,action='history')=>fetch(endpoint(a),{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({path:'part.step',provider,action,token})});
  const token=await menu(a);
  assert.equal((await send('forged')).status,409);
  assert.equal((await send(await menu(b))).status,409);
  // Force retries at the exact same export path, including a pre-existing proof.
  const clock=t.mock.method(Date,'now',()=>1700000000000);
  const proofs=path.join(a.store.projectRoot(a.part.id),'native-receipts');
  const exportsDir=path.join(a.workspace,'exports','CATPart');
  const rename=fs.rename;
  for (const fail of ['proof','publish']) {
    let injected=false;
    const fault=t.mock.method(fs,'rename',async (from:Parameters<typeof rename>[0],to:Parameters<typeof rename>[1])=>{
      if (fail==='proof' ? path.basename(String(to))==='proof.json' : path.basename(String(from)).startsWith('.pending-')) {
        injected=true;
        if (fail==='publish') assert.equal((await fs.readdir(proofs)).length,1);
        throw new Error('simulated '+fail+' failure');
      }
      return rename(from,to);
    });
    const failed=await send(token);
    fault.mock.restore();
    assert.equal(injected,true);
    assert.equal(failed.status,500);
    assert.match((await failed.json()).error,new RegExp('simulated '+fail+' failure'));
    assert.deepEqual(await fs.readdir(exportsDir),[]);
    assert.deepEqual(await fs.readdir(proofs),[]);
  }
  const response=await send(token);
  assert.equal(response.status,201);
  assert.equal((await send(token,'bored-solid')).status,409);
  clock.mock.restore();
  const exported=await response.json(), receiptPath=exported.path+'.json';
  const request={receiptPath,feature:tool};
  const query=new URLSearchParams({client:a.client,partId:a.part.partId!,revision:id,...request});
  assert.equal((await fetch(a.url+a.project.id+'/target/design?'+query,{headers:{origin:'https://invalid.example'}})).status,403);
  const before=await (await a.get(id,{feature:tool})).json();
  assert.equal(before.native,undefined);
  const verified=await a.get(id,request);
  assert.equal(verified.status,200);
  assert.equal(verified.headers.get('cache-control'),'no-store');
  const data=await verified.json();
  assert.deepEqual([data.native.provenance,data.native.projectCopyState,data.native.liveLinkVerified,data.native.status],
    ['at_export','as_exported',false,'native_pointer_at_export']);
  assert.match(data.native.warning,/仅核对了项目中的副本|Only the project copy/);
  assert.match(data.native.warning,/外部另存|external Save As/i);
  assert.match(data.native.warning,/尚未保存|unsaved CATIA/i);
  const rejected=async (response:Response,reason:string)=>{
    assert.equal(response.status,409);
    assert.deepEqual(await response.json(),{error:reason});
  };
  assert.equal(data.modelHash,hash('step'));
  assert.equal(data.native.receiptPath,receiptPath);
  assert.deepEqual(data.native.occurrences.map((r:NativeHistoryFeature & {usedBy:number[]})=>[r.treeName,r.placements,r.usedBy]),
    [['Near hole',['near'],[3]],['Far hole',['far'],[5]]]);
  assert.equal(JSON.stringify(data).includes(token),false);
  const boolean=(await (await a.get(id,{receiptPath,feature:'cut0'})).json()).native;
  assert.equal(boolean.status,'history_only');
  assert.equal(boolean.occurrences[0].pointer,'history_only');
  assert.equal(boolean.occurrences[0].treeName,undefined);
  assert.deepEqual(boolean.occurrences[0].inputs,[1,2]);
  assert.equal((await (await a.get(id,{receiptPath,feature:'near'})).json()).native.occurrences[0].match,'placement');
  assert.equal((await (await a.get(id,{receiptPath,parameter:'D'})).json()).native.status,'unbound');
  const width=(await (await a.get(id,{receiptPath,parameter:'width'})).json()).native;
  assert.deepEqual([width.status,width.roots],['parameter_link_at_export',['Width']]);
  assert.deepEqual([width.consumerMapping,width.occurrences],['not_recorded',[]]);
  assert.equal(boolean.consumerMapping,'not_recorded');
  for (const [action,update] of [['control-net','plugin_rebuild_required'],['surface-native','native_surface_at_export']]) {
    const surface=await (await send(token,action)).json();
    const net=(await (await a.get(id,{receiptPath:surface.path+'.json',parameter:'width'})).json()).native;
    assert.deepEqual([net.status,net.roots,net.surfaceUpdate,net.liveLinkVerified],['surface_control_at_export',['Net_001'],update,false]);
    assert.ok(!('consumerMapping' in net));
    if (action==='control-net') {
      const absent=await a.tree(id,surface.path+'.json','Net_001');
      assert.deepEqual([absent.treeState,absent.treeMatchCount,absent.treeMatches],['not_recorded',0,[]]);
      assert.equal(absent.publishedInputs,undefined);
    }
  }
  const named={receiptPath,treeName:'Near hole'};
  assert.equal((await a.get(id,{treeName:named.treeName})).status,400);
  for (const [key,value] of Object.entries({feature:tool,parameter:'D',parameterLabel:'D',controlPoint:'P1',
    bindingOffset:'0',featureOffset:'0',controlOffset:'0'}))
    assert.equal((await a.get(id,{...named,[key]:value})).status,400,key);
  for (const name of ['Near','near hole','Bore','Width']) {
    const miss=await a.tree(id,receiptPath,name);
    assert.deepEqual([miss.treeState,miss.treeMatchCount,miss.treeMatches],['unknown',0,[]]);
    assert.equal(miss.publishedInputs,undefined);
  }
  assert.equal((await a.get(id,{...request,client:'other'})).status,409);
  const invalid:Record<string,string>[]=[{source:'other.step'},{token},{receiptPath:'../'+receiptPath},{receiptPath:'/'+receiptPath},
    {receiptPath:receiptPath.replaceAll('/','\\')},{receiptPath:exported.path},{bindingOffset:'1'}];
  for (const extra of invalid) assert.equal((await a.get(id,{...request,...extra})).status,400);
  const file=path.join(a.workspace,receiptPath), original=await fs.readFile(file);
  const copied='exports/CATPart/1/'+exported.name;
  await fs.mkdir(path.dirname(path.join(a.workspace,copied)),{recursive:true});
  await fs.writeFile(path.join(a.workspace,copied+'.json'),original);
  await fs.writeFile(path.join(a.workspace,copied),'simulated native');
  await a.history.snapshot(a.part.id,'导出后 · '+exported.name,'after-save');
  await rejected(await a.get(id,{...request,receiptPath:copied+'.json'}),'no_export_record');
  const fake=JSON.parse(original.toString());
  fake.historyFeatures[1].treeName='forged';
  await jsonWrite(file,fake);
  await a.history.snapshot(a.part.id,'导出后 · '+exported.name,'after-save');
  await rejected(await a.get(id,{receiptPath,treeName:'forged'}),'receipt_changed');
  await rejected(await a.get(id,request),'receipt_changed');
  await fs.writeFile(file,original);
  await jsonWrite(path.join(b.workspace,receiptPath),{...fake,revision:other.id});
  await fs.writeFile(path.join(b.workspace,exported.path),'simulated native');
  await rejected(await b.get(other.id,request),'no_export_record');
  const manual=await (await send(token,'bored-solid')).json();
  const bore=(await (await a.get(id,{feature:'near',receiptPath:manual.path+'.json'})).json()).native;
  assert.deepEqual([bore.kind,bore.status,bore.manualBores,bore.holes],['reconstructed-bores','no-recorded-link',1,[]]);
  for (const feature of ['far','shift']) {
    const folded=(await (await a.get(id,{feature,receiptPath:manual.path+'.json'})).json()).native;
    const [hole]=folded.holes;
    assert.deepEqual([folded.status,hole.match,hole.pointer],['history_only','placement','history_only']);
    assert.deepEqual(hole.consumer,{treeName:'Mapped',bodyName:'Body',positionSketch:'Mapped position',startPlane:'Plane'});
    assert.ok(!('treeName' in hole) && !('positionSketch' in hole));
  }
  const mapped=(await (await a.get(id,{feature:tool,receiptPath:manual.path+'.json'})).json()).native;
  assert.equal(mapped.status,'native_pointer_at_export');
  assert.equal(mapped.holes.length,1);
  assert.equal(mapped.holes[0].boreSource.cutter.id,tool);
  assert.equal(mapped.holes[0].treeName,'Mapped');
  const local=await a.tree(id,manual.path+'.json','Position');
  assert.deepEqual(local.treeMatches,[{kind:'bore',match:'positionSketch',localSegment:true,diameterMm:8,fixedDepthMm:10}]);
  for (const [name,match,scope] of [['Mapped','treeName','bore-diameter'],['Mapped position','positionSketch','owning-bore-diameter']]) {
    const hit=await a.tree(id,manual.path+'.json',name);
    assert.equal(hit.treeState,'matched');
    assert.deepEqual(hit.publishedInputs,[{name:'D',value:8,unit:'mm'}]);
    assert.deepEqual(hit.treeMatches,[{kind:'bore',match,sourceId:'cut1',driverScope:scope,diameterRoot:'Diameter',
      boreKind:'blind',diameterMm:8,fixedDepthMm:10,floorDepthMm:8,entryOffsetMm:2,
      diameterDriver:{featureId:'cut1',parameter:'D',value:8,scale:1,offset:0},sharedBoreCount:1}]);
  }
  for (const name of ['Body','Plane','Diameter'])
    assert.equal((await a.tree(id,manual.path+'.json',name)).treeState,'unknown');
  const {boreKind,diameterMm,floorDepthMm,entryOffsetMm,fixedDepthMm}=mapped.holes[0];
  assert.deepEqual([boreKind,diameterMm,floorDepthMm,entryOffsetMm,fixedDepthMm],['blind',8,8,2,10]);
  // Simulated provider output exercises receipt publication and lookup only.
  spanWalls=3;
  const span=await (await send(token,'bored-solid')).json();
  const spanPath=span.path+'.json';
  const selectors:Record<string,string>[]=[{feature:tool},{feature:'cut1'},{feature:'shift'},{parameter:'D'}];
  for (const selector of selectors) {
    const native=(await (await a.get(id,{...selector,receiptPath:spanPath})).json()).native;
    assert.deepEqual(native.holes.map((h:NativeBore)=>[h.wallCount,h.boreSource?.cutter.id]),[[3,tool]]);
    if ('parameter' in selector) assert.deepEqual(native.roots,['Diameter']);
  }
  for (const name of ['Mapped','Mapped position']) {
    const hit=await a.tree(id,spanPath,name);
    assert.equal(hit.treeMatchCount,1);
    const [row]=hit.treeMatches;
    assert.deepEqual([row.wallCount,row.sharedBoreCount,row.diameterRoot],[3,1,'Diameter']);
  }
  const model=path.join(a.workspace,exported.path);
  await fs.writeFile(model,'Simulated native');
  for (const projectCopyState of ['changed','missing']) {
    if (projectCopyState==='missing') await fs.rename(model,model+'.moved');
    const historical=await a.get(id,request);
    assert.equal(historical.status,200);
    const {native}=await historical.json();
    assert.match(native.warning,/历史记录|Historical export only/);
    assert.deepEqual(native,{...data.native,projectCopyState,warning:native.warning});
    const past=await a.tree(id,receiptPath,named.treeName);
    assert.deepEqual([past.treeState,past.projectCopyState,past.warning],['matched',projectCopyState,native.warning]);
    assert.equal(past.consumerMapping,'not_recorded');
    assert.equal(past.publishedInputs,undefined);
    assert.deepEqual(past.treeMatches,[{match:'treeName',kind:'round',step:2,sourceId:tool,placements:['near']}]);
    await jsonWrite(file,fake);
    await rejected(await a.get(id,request),'receipt_changed');
    await fs.writeFile(file,original);
  }
  const step=path.join(a.workspace,'part.step');
  await fs.writeFile(step,'changed');
  await rejected(await a.get(id,request),'stale_step');
  assert.equal((await send(token)).status,409);
  await fs.writeFile(step,'step');
  await fs.writeFile(model,'simulated native');
  await fs.rename(file,file+'.moved');
  await rejected(await a.get(id,request),'receipt_missing');
  await fs.rename(file+'.moved',file);
  const next=await a.publish({design_record:graph});
  await rejected(await a.get(id,request),'stale_revision');
  await rejected(await a.get(next.id,request),'stale_revision');
  await rejected(await a.get(id,named),'stale_revision');
  await rejected(await a.get(next.id,named),'stale_revision');
  assert.equal((await send(token)).status,409);
});

test('imported stock is a pointer only, with independent tool drivers and explicit sampling evidence',async t=>{
  const {store,workspace,part,publish,get}=await fixture(t,true);
  const {id:revision}=await publish();
  const links={linked:[{name:'D',root:'Diameter'}],unbound:['width']};
  const stock={step:1,kind:'stock',sourceId:'name:body:box',treeName:'Blank',label:'Blank',placements:[],driverInputs:[]};
  const tool={step:2,kind:'shaft',sourceId:'name:tool:cylinder',treeName:'Cutter',label:'Cutter',placements:[],
    driverInputs:[{name:'D',formula:'Radius'}]};
  const cut={step:3,kind:'cut',sourceId:'name:result:cut',treeName:'Remove',label:'Remove',placements:[],inputs:[1,2],driverInputs:[]};
  let slot=0;
  async function save(first:object,extra:object={}) {
    const file='stock.CATPart',relative=`exports/CATPart/${++slot}/${file}.json`;
    const folder=path.dirname(path.join(workspace,relative)),pending=folder+'.pending';
    const bytes=Buffer.from('synthetic receipt test');
    const json=JSON.stringify({version:1,provider:'coserve-catia',action:'stock-prism',file,revision,
      source:'part.step',sourceSha256:hash('step'),parameterLinks:links,historyFeatures:[first,tool,cut],...extra});
    await fs.mkdir(pending,{recursive:true});
    await fs.writeFile(path.join(pending,file),bytes);
    await fs.writeFile(path.join(pending,file+'.json'),json);
    await publishNativeReceipt(store,part.id,relative,json,bytes,pending,folder);
    return relative;
  }
  const receiptPath=await save(stock);
  const reply=await get(revision,{receiptPath,treeName:'Blank'});
  const {native}=await reply.json();
  assert.equal(native.status,'native_pointer_at_export');
  assert.match(native.editScope,/导入基体不可直接改参/);
  assert.match(native.warning,/未报告采样容差/);
  assert.equal(native.samplingTolerance,undefined);
  assert.deepEqual(native.treeMatches,[{kind:'stock',sourceId:stock.sourceId,step:1,match:'treeName'}]);
  const english=await (await fetch(reply.url,{headers:{'x-cad-locale':'en'}})).json();
  assert.match(english.native.editScope,/not parametrically editable/);
  assert.match(english.native.warning,/not reported/);
  const body=(await (await get(revision,{receiptPath,feature:stock.sourceId})).json()).native;
  assert.equal(body.occurrences[0].drivenBy,undefined);
  assert.equal(body.occurrences[0].cutConsumer,undefined);
  const remove=(await (await get(revision,{receiptPath,treeName:'Remove'})).json()).native.treeMatches[0];
  assert.equal(remove.driverScope,'cut-tool');
  assert.deepEqual(remove.drivenBy.map((d:{step:number})=>d.step),[2]);
  const limits={boundaryMm:0.0002,interiorMm:0.0005};
  const exact=await save(stock,{samplingTolerance:limits});
  const actual=(await (await get(revision,{receiptPath:exact,parameter:'D'})).json()).native;
  assert.deepEqual(actual.samplingTolerance,limits);
  assert.match(actual.warning,/0\.0002 mm.*0\.0005 mm/);
  assert.equal(actual.occurrences.length,1);
  assert.equal(actual.occurrences[0].step,2);
  const boundaryVerification={route:'native-intersections',rawStep:'failed',toleranceMm:0.0001,curveCount:1,
    sampleCount:129,nativeToSourceMm:0.00002,sourceToNativeMm:0.00004};
  const raw=await save(stock,{boundaryVerification});
  const checked=(await (await get(revision,{receiptPath:raw,parameter:'D'})).json()).native;
  assert.equal(checked.samplingTolerance,undefined);
  assert.match(checked.warning,/未报告采样容差.*原始 STEP 复核失败/);
  const legacy=await save({...stock,driverInputs:undefined});
  assert.equal((await (await get(revision,{receiptPath:legacy,treeName:'Blank'})).json()).native.consumerMapping,'not_recorded');
  const conflict={...stock,driverInputs:tool.driverInputs};
  assert.equal(indexHistoryDrivers(links,[conflict,tool,cut]),undefined);
  const bad=await save(conflict);
  const selectors:Record<string,string>[]=[{treeName:'Blank'},{feature:stock.sourceId},{parameter:'D'}];
  for (const selector of selectors) {
    const denied=await get(revision,{receiptPath:bad,...selector});
    assert.equal(denied.status,409);
    assert.deepEqual(await denied.json(),{error:'invalid_export_record'});
  }
});

test('current export resolves only a unique, registered and unchanged part from the bound publication',async t=>{
  const {store,workspace,part,publish,get}=await fixture(t,true);
  const graph=record(), treeName='进油口切除';
  graph.parameters[1].label='进油直径';
  const prior=await publish({design_record:graph});
  const save=async (revision:string,slot:number,title:string,builtin=false)=>{
    const file='油路.CATPart', relative=`exports/CATPart/${slot}/${file}.json`;
    const folder=path.dirname(path.join(workspace,relative)), pending=folder+'.pending';
    const owner=builtin ? {writer:'experimental-catpart',catpartKind:'solid',catiaVerified:false}
      : {provider:'coserve-catia',action:'history'};
    const bytes=Buffer.from('simulated '+slot);
    const json=JSON.stringify({version:1,...owner,file,revision,source:'part.step',sourceSha256:hash('step'),
      parameterLinks:{linked:[{name:'D',root:'孔径'}],unbound:['width']},
      historyFeatures:[{step:1,sourceId:graph.nodes[1].id,kind:'pocket',placements:[],treeName:title,label:title,
        driverInputs:[{name:'D',formula:'Radius',target:{owner:'sketch',dimension:'radius'}}]}]});
    await fs.mkdir(pending,{recursive:true});
    await fs.writeFile(path.join(pending,file),bytes);
    await fs.writeFile(path.join(pending,file+'.json'),json);
    await publishNativeReceipt(store,part.id,relative,json,bytes,pending,folder);
    return relative;
  };
  const query={currentExport:'true',treeName};
  const rejected=async (revision:string,error:string)=>{
    const response=await get(revision,query);
    assert.equal(response.status,409);
    assert.deepEqual(await response.json(),{error});
  };
  await rejected(prior.id,'no_current_export');
  const old=await save(prior.id,900,treeName);
  assert.equal((await (await get(prior.id,query)).json()).native.receiptPath,old);
  const {id}=await publish({design_record:graph});
  await rejected(prior.id,'stale_revision');
  await rejected(id,'no_current_export');
  const receiptPath=await save(id,20,treeName,true);
  const file=path.join(workspace,receiptPath), model=file.slice(0,-5);
  const staleTarget=await get(id,{...query,client:'other'});
  assert.equal(staleTarget.status,409);
  assert.deepEqual(await staleTarget.json(),{error:'stale_target'});
  await fs.cp(path.dirname(file),path.join(workspace,'exports/CATPart/30'),{recursive:true});
  const selectors:Record<string,string>[]=[{treeName},{parameterLabel:'进油直径'},{feature:graph.nodes[1].id},{parameter:'D'}];
  for (const selector of selectors) {
    const auto=await get(id,{...selector,currentExport:'true'});
    assert.equal(auto.status,200);
    assert.deepEqual(await auto.json(),await (await get(id,{...selector,receiptPath})).json());
  }
  const conflicts:Record<string,string>[]=[{currentExport:'true'},{...query,currentExport:'false'},{...query,receiptPath},
    {...query,formulaOffset:'0'},{currentExport:'true',feature:graph.nodes[1].id,bindingOffset:'0'},
    {currentExport:'true',parameter:'D',receiptOffset:'0'},{currentExport:'true',controlPoint:'U01 V03',controlOffset:'0'}];
  for (const invalid of conflicts) assert.equal((await get(id,invalid)).status,400);
  await fs.appendFile(model,' edited');
  await rejected(id,'current_export_unavailable');
  assert.equal((await (await get(id,{treeName,receiptPath})).json()).native.projectCopyState,'changed');
  await fs.writeFile(model,'simulated 20');
  const other=await save(id,21,'另一个操作');
  // Only the first export has this title. The title cannot choose the file.
  async function choices() {
    const response=await get(id,query);
    assert.equal(response.status,409);
    const text=await response.text();
    assert.ok(Buffer.byteLength(text)<=16*1024);
    const conflict=JSON.parse(text);
    assert.equal(conflict.error,'ambiguous_current_export');
    return conflict.models.map((row:string)=>JSON.parse(row)) as {receiptPath:string;total:number}[];
  }
  const pair=await choices();
  const pin={targetId:part.id,revision:id,total:2};
  assert.deepEqual(pair.find(c=>c.receiptPath===receiptPath),{...pin,receiptPath,method:'built-in-solid',action:'experimental-catpart'});
  assert.deepEqual(pair.find(c=>c.receiptPath===other),{...pin,receiptPath:other,action:'history'});
  assert.equal(pair.length,2);
  assert.equal((await (await get(id,{receiptPath:other,treeName})).json()).native.treeState,'unknown');
  const otherPart=path.join(workspace,other.slice(0,-5));
  await fs.appendFile(otherPart,' edited');
  await rejected(id,'current_export_unavailable');
  await fs.rename(otherPart,otherPart+'.moved');
  await rejected(id,'current_export_unavailable');
  await fs.writeFile(otherPart,'simulated 21');
  const step=path.join(workspace,'part.step');
  await fs.writeFile(step,'stale');
  await rejected(id,'current_export_unavailable');
  await fs.writeFile(step,'step');
  const all=[receiptPath,other];
  for (let i=40;i<53;i++) all.push(await save(id,i,treeName));
  const bounded=await choices();
  assert.equal(bounded.length,12);
  assert.ok(bounded.every(c=>c.total===all.length && all.includes(c.receiptPath)));
  const hidden=all.find(file=>!bounded.some(c=>c.receiptPath===file))!;
  const copy=path.join(workspace,hidden.slice(0,-5));
  const bytes=await fs.readFile(copy);
  await fs.appendFile(copy,' edited');
  await rejected(id,'current_export_unavailable');
  await fs.writeFile(copy,bytes);
  await fs.appendFile(path.join(workspace,other),' ');
  await rejected(id,'current_export_unavailable');
  await fs.rename(path.dirname(path.join(workspace,other)),path.join(workspace,'moved-pair'));
  await rejected(id,'current_export_unavailable');
  assert.equal((await get(id,{treeName,receiptPath})).status,200);
});

test('registered built-in spline references resolve exact points, paths and inputs without claiming geometry links',async t=>{
  const {get,publish,store,part,workspace}=await fixture(t,true);
  const points=Array.from({length:6},(_,u)=>Array.from({length:6},(_,v)=>`Pole ${u+1}/${v+1}`));
  points[1][1]='P2_2';
  const common={frame:record().nodes[0].frame,id_source:'auto',parameter_refs:{}};
  const design_record={version:2,engine:'Model',root:'placement',
    parameters:['Chord','Crown','Withheld','P2_2'].map(name=>({name,value:2})),
    nodes:[{...common,id:'skin',op:'bezier_surface',inputs:[],params:{points:points.map((row,u)=>row.map((_,v)=>[u,v,0]))}},
      {...common,id:'placement',op:'translate',inputs:['skin'],params:{x:1,y:2,z:3}}]};
  const {id:revision}=await publish({design_record});
  const grid={path:['placement','skin'],kind:'Bezier',points};
  // The fairing replay's two terms at (2,2), with extra slots to exercise pagination.
  const scales={X:2/7,Y:-3/7,Z:6/7};
  const links=[{name:'Chord',root:'CS_Chord',coordinates:points.flatMap((row,i)=>row.flatMap((_,j)=>
    i===0 && j===0 ? [] : i===1 && j===1 ? [{u:2,v:2,axis:'X',scale:0.2496150883013531},
      {u:2,v:2,axis:'Y',scale:0.16641005886756874}] : [{u:i+1,v:j+1,axis:'X',scale:1}]))},
    {name:'Crown',root:'CS_Crown',coordinates:Object.entries(scales).map(([axis,scale])=>({u:2,v:2,axis,scale}))}];
  let slot=0;
  const save=async (overrides:Record<string,unknown>={},registered=true)=>{
    const file='skin.CATPart', relative=`exports/CATPart/${++slot}/${file}.json`;
    const folder=path.dirname(path.join(workspace,relative)), pending=registered ? folder+'.pending' : folder;
    const bytes=Buffer.from('simulated reference skeleton');
    const json=JSON.stringify({version:1,writer:'experimental-catpart',file,revision,source:'part.step',sourceSha256:hash('step'),
      catiaVerified:false,catpartKind:'surface',sheetKind:'experimental_spline',referenceSkeleton:true,
      liveGeometry:false,linkage:'none',editScope:'reference-poles-only',referenceGrid:grid,referenceLinks:links,
      referenceUnlinked:['Withheld'],...overrides});
    await fs.mkdir(pending,{recursive:true});
    await fs.writeFile(path.join(pending,file),bytes);
    await fs.writeFile(path.join(pending,file+'.json'),json);
    if (registered) await publishNativeReceipt(store,part.id,relative,json,bytes,pending,folder);
    return relative;
  };
  const receiptPath=await save();
  const query=async (args:Record<string,string>)=>{
    const result=await get(revision,args.currentExport ? args : {receiptPath,...args});
    const text=await result.text();
    assert.equal(result.status,200,text);
    return JSON.parse(text).native;
  };
  const point=await query({currentExport:'true',controlPoint:'P2_2'});
  assert.deepEqual([point.receiptPath,point.method,point.status,point.surfaceUpdate,point.pointState],
    [receiptPath,'built-in-reference-net','reference_only','source_rebuild_required','reference']);
  assert.deepEqual([point.catiaVerified,point.liveLinkVerified,point.surfaceTargetCount,point.surfacePointCount],[false,false,2,1]);
  assert.deepEqual(point.referenceSlot,[2,2]);
  assert.deepEqual((await query({controlPoint:points[1][3]})).referenceSlot,[2,4]);
  assert.deepEqual(point.surfaceControls.map((r:{root:string})=>r.root),['CS_Chord','CS_Crown']);
  assert.deepEqual(point.roots,[]);
  assert.deepEqual(point.surfaceControls[1],{patch:1,sourceId:'skin',kind:'Bezier',role:'reference-only',referenceOnly:true,
    name:'Crown',root:'CS_Crown',point:'P2_2',slot:[2,2],axes:['X','Y','Z'],scales});
  const fixed=await query({controlPoint:points[0][0]});
  assert.deepEqual([fixed.pointState,fixed.surfaceTargetCount],['reference',0]);
  assert.deepEqual(fixed.referenceSlot,[1,1]);
  const unknown=await query({controlPoint:'p2_2'});
  assert.equal(unknown.referenceSlot,undefined);
  assert.deepEqual([unknown.status,unknown.pointState,unknown.surfaceUpdate],['no-recorded-link','unknown',undefined]);
  assert.equal((await query({parameter:'Withheld'})).status,'unbound');
  assert.equal((await query({parameter:'P2_2'})).status,'no-recorded-link');
  assert.equal((await query({feature:'placement'})).surfaceControls[0].match,'ancestor');
  assert.equal((await query({feature:'skin'})).surfaceControls[0].match,'surface');
  const first=await query({parameter:'Chord'});
  assert.equal(first.surfaceTargetCount,35);
  assert.equal(first.nextControlOffset,first.surfaceControls.length);
  const last=await query({parameter:'Chord',controlOffset:String(first.nextControlOffset)});
  assert.equal(last.nextControlOffset,undefined);
  assert.deepEqual([...first.surfaceControls,...last.surfaceControls].map(row=>row.point),points.flat().slice(1));
  assert.equal((await get(revision,{receiptPath,controlPoint:'P2_2',controlOffset:'2'})).status,422);
  await fs.appendFile(path.join(workspace,receiptPath.slice(0,-5)),'changed');
  assert.equal((await get(revision,{currentExport:'true',controlPoint:'P2_2'})).status,409);
  assert.equal((await query({controlPoint:'P2_2'})).projectCopyState,'changed');
  // Finished carrier names and indices need not resemble the source grid or parameter names.
  const inventoryGrid={...grid,inventoryOnly:true,points:[['A','B','C'],['D','P2_2','Crown']]};
  const inventory={referenceGrid:inventoryGrid,referenceLinks:undefined,referenceIssue:'unsupported',
    referenceUnlinked:design_record.parameters.map(p=>p.name)};
  const inventoryPath=await save(inventory);
  const identity=await query({receiptPath:inventoryPath,controlPoint:'Crown'});
  assert.deepEqual([identity.status,identity.pointState,identity.referenceSlot,identity.surfaceUpdate],
    ['reference_only','reference',[2,3],'source_rebuild_required']);
  assert.deepEqual([identity.liveGeometry,identity.linkage,identity.liveLinkVerified],[false,'none',false]);
  assert.deepEqual([identity.surfaceControls,identity.surfaceTargetCount,identity.surfacePointCount,identity.roots],[[],0,1,[]]);
  assert.equal(identity.sourceWeightUses,undefined);
  assert.equal(identity.freeAxes,undefined);
  assert.equal(identity.drivenAxes,undefined);
  const missing=await query({receiptPath:inventoryPath,controlPoint:'crown'});
  assert.deepEqual([missing.pointState,missing.referenceSlot,missing.surfaceUpdate],['unknown',undefined,undefined]);
  const input=await query({receiptPath:inventoryPath,parameter:'Crown'});
  assert.deepEqual([input.status,input.referenceSlot,input.surfaceControls],['unbound',undefined,[]]);
  const surface=await query({receiptPath:inventoryPath,feature:'skin'});
  assert.deepEqual([surface.referenceSlot,surface.surfaceControls,surface.surfaceTargetCount],[undefined,[],0]);
  for (const bad of [{referenceGrid:undefined},{referenceGrid:grid},{referenceLinks:[]},{referenceLinks:null},
    {referenceGrid:{...grid,inventoryOnly:true},referenceLinks:links},
    {referenceGrid:{...inventoryGrid,inventoryOnly:false}},{referenceGrid:{...inventoryGrid,path:[]}},
    {referenceGrid:{...inventoryGrid,points:[['A'],['B','C']]}},{referenceGrid:{...inventoryGrid,points:[['A','A']]}}])
    assert.equal((await get(revision,{receiptPath:await save({...inventory,...bad}),controlPoint:'A'})).status,409);
  assert.equal((await get(revision,{receiptPath:await save(inventory,false),controlPoint:'Crown'})).status,409);
  await fs.appendFile(path.join(workspace,inventoryPath),' ');
  assert.equal((await get(revision,{receiptPath:inventoryPath,controlPoint:'Crown'})).status,409);
  for (const bad of [{referenceGrid:undefined},{referenceSkeleton:false},{liveGeometry:true},{linkage:'linked'},
    {editScope:'reference-corners-only'},{sheetKind:'plane'},{catiaVerified:true},{referenceLinks:[]},
    {referenceGrid:{...grid,points:[['same','same']]}},{referenceLinks:[{...links[0],coordinates:[{u:7,v:1,axis:'X',scale:1}]}]}])
    assert.equal((await get(revision,{receiptPath:await save(bad),controlPoint:'P2_2'})).status,409);
  assert.equal((await get(revision,{receiptPath:await save({},false),controlPoint:'P2_2'})).status,409);
  await fs.appendFile(path.join(workspace,receiptPath),' ');
  assert.equal((await get(revision,{receiptPath,controlPoint:'P2_2'})).status,409);
});

test('static spline source weights require observed slot bindings and proven carrier identities',async t=>{
  const {get,publish,store,part,workspace}=await fixture(t,true);
  const common={frame:record().nodes[0].frame,id_source:'auto',parameter_refs:{}};
  const declared='# ---- params ----\nPull = 2\nOther = 2\n';
  const design_capture={version:1,analysis:4,control_analysis:2,parameters:['Pull','Other']};
  const publishGrid=async (size:number,approved=true,slots?:number[][])=>{
    const points=Array.from({length:size},(_,u)=>Array.from({length:3},(_,v)=>[u,v,0]));
    const keys=slots ? slots.map(([u,v])=>`weights.${u-1}.${v-1}`)
      : points.flatMap((row,u)=>row.map((_,v)=>`weights.${u}.${v}`));
    const design_record={version:2,engine:'Model',root:'placement',parameters:design_capture.parameters.map(name=>({name,value:2})),
      nodes:[{...common,id:'skin',op:'bezier_surface',inputs:[],params:{points,weights:points.map(row=>row.map(()=>1))},
        parameter_refs:Object.fromEntries(keys.map(k=>[k,['Pull']])),
        parameter_scales:Object.fromEntries(keys.map(k=>[k,{parameter:'Pull',op:'divide',constant:2}]))},
        {...common,id:'placement',op:'translate',inputs:['skin'],params:{x:1,y:2,z:3}}]};
    return (await publish({design_record,design_status:'captured',
      design_capture:{...design_capture,control_analysis:approved?2:undefined}},false,declared)).id;
  };
  const grid={path:['placement','skin'],kind:'Bezier',inventoryOnly:true,points:[['A','B'],['C','D'],['E','F']]};
  const mapped={name:'Pull',sourceSlot:[2,1],weight:1,carrierSlot:[3,2]};
  const sourceOnly={name:'Pull',sourceSlot:[1,2],weight:1};
  const second={...sourceOnly,carrierSlot:[2,1]};
  const slots=[mapped.sourceSlot,second.sourceSlot];
  let revision=await publishGrid(2,true,slots), index=0;
  const save=async (referenceWeightUses:unknown,referenceGrid:unknown=grid)=>{
    const file='skin.CATPart', relative=`exports/CATPart/${++index}/${file}.json`;
    const folder=path.dirname(path.join(workspace,relative)), pending=folder+'.pending';
    const bytes=Buffer.from('static spline');
    const json=JSON.stringify({version:1,writer:'experimental-catpart',file,revision,source:'part.step',sourceSha256:hash('step'),
      catiaVerified:false,catpartKind:'surface',sheetKind:'experimental_spline',referenceSkeleton:true,
      liveGeometry:false,linkage:'none',editScope:'reference-poles-only',referenceGrid,referenceWeightUses,
      referenceUnlinked:['Pull','Other']});
    await fs.mkdir(pending,{recursive:true});
    await fs.writeFile(path.join(pending,file),bytes);
    await fs.writeFile(path.join(pending,file+'.json'),json);
    await publishNativeReceipt(store,part.id,relative,json,bytes,pending,folder);
    return relative;
  };
  let receiptPath=await save([mapped,second]);
  const query=async (selector:Record<string,string>)=>{
    const response=await get(revision,{receiptPath,...selector});
    const text=await response.text();
    assert.equal(response.status,200,text);
    assert.ok(Buffer.byteLength(text)<=16*1024);
    return JSON.parse(text).native;
  };
  const parameter=await query({parameter:'Pull'});
  assert.deepEqual(parameter.sourceWeightUses,[{...mapped,point:'F'},{...second,point:'C'}]);
  assert.deepEqual([parameter.status,parameter.surfaceUpdate,parameter.sourceWeightUseCount,parameter.sourceWeightUpdate],
    ['unbound',undefined,2,'source_rebuild_required']);
  assert.deepEqual([parameter.surfaceControls,parameter.surfaceTargetCount,parameter.roots,parameter.nextControlOffset],[[],0,[],undefined]);
  const point=await query({controlPoint:'F'});
  assert.deepEqual(point.sourceWeightUses,[{...mapped,point:'F'}]);
  assert.deepEqual([point.status,point.sourceWeightUseCount,point.referenceSlot,point.surfaceControls],['reference_only',1,[3,2],[]]);
  for (const selector of [{feature:'skin'},{parameter:'Other'},{controlPoint:'B'},{controlPoint:'A'}] as Record<string,string>[]) {
    const other=await query(selector);
    assert.equal(other.sourceWeightMapping,undefined);
    assert.deepEqual([other.sourceWeightUses,other.sourceWeightUseCount,other.sourceWeightUpdate],[undefined,undefined,undefined]);
  }
  const unmapped=[{name:'Pull',sourceSlot:mapped.sourceSlot,weight:1},sourceOnly];
  receiptPath=await save(unmapped);
  assert.deepEqual((await query({parameter:'Pull'})).sourceWeightUses,unmapped);
  const identity=await query({controlPoint:'B'});
  assert.deepEqual([identity.sourceWeightMapping,identity.sourceWeightUpdate,identity.status,identity.surfaceControls],
    ['source_only','source_rebuild_required','reference_only',[]]);
  assert.equal('sourceWeightUses' in identity,false);
  assert.equal('sourceWeightUseCount' in identity,false);
  for (const selector of [{controlPoint:'missing'},{feature:'skin'}] as Record<string,string>[]) {
    const other=await query(selector);
    assert.deepEqual([other.sourceWeightMapping,other.sourceWeightUpdate,other.sourceWeightUses],[undefined,undefined,undefined]);
  }
  for (const bad of [[],[mapped,sourceOnly],[mapped,{...second,sourceSlot:mapped.sourceSlot}],
    [{...mapped,sourceSlot:[0,2]}],[{...mapped,carrierSlot:[4,1]}],
    [{...mapped,weight:0}],[{...mapped,point:'A'}],[mapped,{...sourceOnly,carrierSlot:mapped.carrierSlot}]])
    assert.equal((await get(revision,{receiptPath:await save(bad),parameter:'Pull'})).status,409);
  for (const path of [await save([mapped]),await save([mapped,{...second,weight:2}]),
    await save([mapped,{...second,name:'Other'}]),await save([mapped,{...second,sourceSlot:[1,1]}]),
    await save([mapped,second],{...grid,path:['wrong','skin']})]) {
    const rejected=await get(revision,{receiptPath:path,controlPoint:'F'});
    assert.equal(rejected.status,409);
    assert.equal((await rejected.json()).error,'invalid_export_record');
  }
  revision=await publishGrid(2,false,slots);
  receiptPath=await save(unmapped);
  assert.equal((await query({parameter:'Pull'})).sourceWeightUses,undefined);
  assert.equal((await query({controlPoint:'B'})).sourceWeightMapping,undefined);
  revision=await publishGrid(120);
  const many=Array.from({length:360},(_,i)=>({name:'Pull',sourceSlot:[1+Math.floor(i/3),1+i%3],weight:1}));
  receiptPath=await save(many);
  const large=await query({parameter:'Pull'});
  assert.deepEqual([large.sourceWeightUseCount,large.sourceWeightUsesTruncated,large.nextControlOffset],[many.length,true,undefined]);
  assert.ok(large.sourceWeightUses.length>0 && large.sourceWeightUses.length<many.length);
  assert.deepEqual(large.sourceWeightUses,many.slice(0,large.sourceWeightUses.length));
});

test('a built-in publication traces verified length consumers in either direction and rejects replaced receipts',
  {skip:process.platform==='win32'},async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'studio-builtin-history-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const checkout=path.join(dir,'checkout'), python=path.join(dir,'python');
    execFileSync('/usr/bin/git',['init','-q',checkout]);
    for (const [key,value] of Object.entries({STUDIO_CATPART_CHECKOUT:checkout,STUDIO_CATPART_PYTHON:python,
      STUDIO_CATPART_REFERENCE_SKELETON:'0'})) {
      const previous=process.env[key];
      process.env[key]=value;
      t.after(()=>{if (previous===undefined) delete process.env[key]; else process.env[key]=previous;});
    }
    const {get,publish,url,part,workspace}=await fixture(t,true);
    const graph=record(), [blank,tool,cut]=graph.nodes;
    const placed={...tool,id:'placed',op:'translate',inputs:[tool.id],params:{x:8,y:1,z:0},parameter_refs:{},
      parameter_affines:undefined,parameter_scales:undefined};
    const group={...blank,id:'together',op:'union',inputs:[tool.id,placed.id],params:{},parameter_refs:{},direct_parameters:undefined};
    cut.inputs=[blank.id,group.id];
    delete cut.role;
    graph.nodes=[blank,tool,placed,group,cut];
    graph.root=cut.id;
    graph.parameters[1].label='进油孔直径';
    const {id}=await publish({design_record:graph,design_status:'captured'});
    const endpoint=url+part.id+'/native-export';
    const rows=[
      {step:1,kind:'pad',treeName:'Housing',label:'Housing',sourceId:blank.id,placements:[],driverInputs:[]},
      {step:2,kind:'pocket',treeName:'Oil inlet',label:'Oil inlet',sourceId:cut.id,primitiveId:tool.id,placements:[placed.id],groupIds:[group.id],
        driverInputs:[{name:'D',formula:'Inlet radius'}]},
    ];
    // The isolated writer checks the boolean profile before the menu issues a token.
    async function writer() {
      const report={source_sha256:hash('step'),input_verification:{method:'occt'},operations:['Pad','Pocket'],
        format_release:'R21',cross_version_verified:false,catia_verified:false,
        verification_stages:{generated:true,opened:false,parameterUpdated:false,reopened:false,geometryCompared:false},
        parameter_linkage:'partial',parameter_links:{native_constraints:true,unavailable:{width:'untraced'},
          source_parameters:{D:'Inlet diameter'},history_features:rows}};
      await fs.writeFile(python,`#!/bin/sh
set -eu
if [ "$2" = -S ]; then
  grep -q '"design_record"'
  echo supported
  exit 0
fi
printf 'sample' > result.CATPart
echo '${JSON.stringify(report)}'
`,{mode:0o700});
    }
    await writer();
    const token=(await (await fetch(endpoint+'?path=part.step')).json()).experimentalCatpart;
    assert.ok(token);
    const send=()=>fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({path:'part.step',format:'experimental-catpart',token})});
    const response=await send(), saved=await response.json();
    assert.equal(response.status,201,JSON.stringify(saved));
    assert.deepEqual(saved.historyFeatures,rows);
    assert.deepEqual(saved.parameterLinks,{linked:[{name:'D',root:'Inlet diameter',label:'进油孔直径'}],unbound:['width']});
    const receiptPath=saved.path+'.json';
    const query=async (selector:Record<string,string>)=>(await (await get(id,{receiptPath,...selector})).json()).native;
    const diameter=await query({parameter:'D'});
    const labeled=await (await get(id,{receiptPath,parameterLabel:'进油孔直径'})).json();
    assert.equal(labeled.requestedParameterLabel,'进油孔直径');
    assert.equal(labeled.selectedParameter,'D');
    assert.deepEqual(labeled.native,diameter);
    assert.deepEqual([diameter.method,diameter.catiaVerified,diameter.liveLinkVerified,diameter.consumerMapping],
      ['built-in-solid',false,false,'recorded']);
    assert.deepEqual(diameter.occurrences.map((row:NativeHistoryFeature)=>[row.treeName,row.primitiveId]),[['Oil inlet',tool.id]]);
    assert.ok(!('targets' in diameter.occurrences[0])); // Legacy formula text alone proves no radius target.
    assert.equal((await query({parameter:'width'})).status,'unbound');
    const housing=await query({feature:blank.id});
    assert.equal(housing.consumerMapping,'recorded');
    assert.equal(housing.occurrences[0].drivenBy,undefined);
    const inlet=await query({feature:cut.id});
    assert.equal(inlet.consumerMapping,'recorded');
    const cutUse=inlet.occurrences[0], primitive=(await query({feature:tool.id})).occurrences[0];
    assert.equal(cutUse.pointer,'native_name');
    assert.equal(primitive.pointer,'history_only');
    assert.equal(primitive.consumer.treeName,'Oil inlet');
    assert.deepEqual(primitive.drivenBy,cutUse.drivenBy);
    for (const [id,match] of [[placed.id,'placement'],[group.id,'tool_group']]) {
      const row=(await query({feature:id})).occurrences[0];
      assert.equal(row.match,match);
      assert.equal(row.pointer,'history_only');
      assert.equal(row.drivenBy,undefined);
      assert.deepEqual(row.consumer.drivenBy,cutUse.drivenBy);
    }
    assert.deepEqual(cutUse.drivenBy,[{name:'D',root:'Inlet diameter',step:2,formulas:['Inlet radius'],drivenStepCount:1}]);
    const named=await query({treeName:'Oil inlet'});
    assert.deepEqual([named.treeName,named.treeState,named.treeMatchCount,named.treeMatches.length],
      ['Oil inlet','matched',1,1]);
    assert.equal(named.consumerMapping,'recorded');
    assert.deepEqual(named.publishedInputs,[{name:'D',value:8,unit:'mm',label:'进油孔直径'}]);
    assert.deepEqual(named.treeMatches,[{match:'treeName',kind:'pocket',step:2,sourceId:cut.id,placements:[placed.id],
      driverScope:'operation',drivenBy:cutUse.drivenBy}]);
    assert.deepEqual([named.provenance,named.projectCopyState,named.liveLinkVerified,named.warning],
      ['at_export','as_exported',false,inlet.warning]);
    await fs.writeFile(path.join(workspace,saved.path),'edited in CATIA');
    assert.equal((await query({feature:tool.id})).projectCopyState,'changed');
    await fs.appendFile(path.join(workspace,receiptPath),' ');
    assert.equal((await get(id,{receiptPath,parameter:'D'})).status,409);
    rows[1].driverInputs=[];
    await writer();
    assert.equal((await send()).status,503);
  });

test('history driver identity and cut roles survive graph permutations and renaming',()=>{
  for (const size of [0,3,11]) {
    for (const renamed of [false,true]) {
      const [a,b,c]=renamed ? ['z7','q2','v9'] : ['q2','v9','z7'];
      const linked=[a,b,c].map((name,i)=>({name,root:`r${i}`,value:7.25+size}));
      const links={linked:renamed ? linked.reverse() : linked,unbound:[]};
      const node=(i:number,driverInputs:NonNullable<NativeHistoryFeature['driverInputs']>=[])=>({
        step:(i+1)*(size+1),kind:'pad',sourceId:`${renamed?'u':'s'}${i}`,driverInputs,
        label:renamed ? a : b,role:renamed ? 'k8' : 'p3',treeName:`${renamed?'m':'j'}${i}`,
      });
      const noise=Array.from({length:size},(_,i)=>node(i+3));
      const base=node(0,[{name:a,formula:'x5'}]);
      const tool=node(1,[{name:b,formula:'f6'},{name:c,formula:'f6'}]);
      const extra=node(2);
      const prefix=[...(size%2 ? [tool,base] : [base,tool]),extra,...noise];
      prefix.forEach((row,i)=>{row.step=(i+1)*(size+1);});
      const cut={...node(size+3),kind:'cut',inputs:[base.step,tool.step]};
      const reuse={...node(size+4),kind:'cut',inputs:[cut.step,tool.step]};
      const cases:[typeof cut[],typeof cut|undefined][]=[
        [[cut],cut], [[cut,reuse],undefined], [[{...cut,kind:'union'}],undefined],
        [[{...cut,inputs:[base.step,tool.step,extra.step]}],undefined],
      ];
      for (const [tail,consumer] of cases) {
        const index=indexHistoryDrivers(links,[...prefix,...tail]);
        assert.ok(index);
        assert.deepEqual(new Set(index.keys()),new Set([a,b,c]));
        for (const name of [a,b,c]) {
          const uses: ReturnType<typeof index.get> = index.get(name);
          assert.ok(uses);
          assert.equal(uses.length,1);
          assert.equal(uses[0].feature,name===a ? base : tool);
          assert.deepEqual(uses[0].formulas,[name===a ? 'x5' : 'f6']);
          assert.deepEqual(uses[0].cutConsumer,name!==a && consumer ? {step:consumer.step,treeName:consumer.treeName} : undefined);
        }
      }
      assert.equal(indexHistoryDrivers(links,[...prefix,{...cut,driverInputs:undefined}]),undefined);
      const partial={...tool,driverInputs:tool.driverInputs.slice(0,1)};
      assert.equal(indexHistoryDrivers(links,[...prefix.map(row=>row===tool ? partial : row),cut]),undefined);
    }
  }
});

test('history parameters use complete export-time formula registrations per placed step',async t=>{
  const {publish,part,url,get,tree,workspace}=await fixture(t,true);
  const graph=record();
  // Publication order differs from link order. Both dimensions evaluate to 20 mm.
  const sourceWidth=graph.parameters[0], sourceDiameter={name:'D',value:20,unit:'mm'};
  graph.parameters=[sourceDiameter,sourceWidth,{name:'tilt',value:37,unit:'deg'}];
  const base=graph.nodes[0];
  base.params={width:20,depth:20,height:8};
  base.parameter_refs={width:['width'],depth:['D']};
  base.direct_parameters={width:'width',depth:'D'};
  const transform={frame:base.frame,id_source:'auto' as const,parameter_refs:{}};
  graph.root='result';
  graph.nodes=[base,
    {...transform,id:'tilt',op:'rotate',inputs:[base.id],params:{axis:[0.6,0,0.8],origin:[0,0,0],degrees:37},
      parameter_refs:{degrees:['tilt']},direct_parameters:{degrees:'tilt'}},
    {...transform,id:'turn',op:'rotate',inputs:['tilt'],params:{axis:[0,1,0],origin:[0,0,0],degrees:23}},
    {...transform,id:'result',op:'union',inputs:['tilt','turn'],params:{}}];
  const {id}=await publish({design_record:graph});
  const provider='coserve-catia', action='history', endpoint=url+part.id+'/native-export';
  const pad={kind:'pad',sourceId:graph.nodes[0].id,label:'D',placements:['tilt']};
  const first={...pad,step:1,treeName:'Oblique',sketchName:'Section'};
  const second={...pad,step:2,placements:['turn','tilt'],treeNames:['Left','Right']};
  const join={step:3,kind:'union',sourceId:'result',label:'width',placements:[],inputs:[1,2]};
  const shared='P001 input X', other='P001 input Y', repeated='P002 input X';
  const linked=[{name:'width',root:'A'},{name:'D',root:'B'}];
  let features:NativeHistoryFeature[];
  const plugin={
    async actions(){return {offers:[{id:action,label:'History',detail:'',source:true}],warnings:[]};},
    async exportModel(_action:string,input:NativeInput) {
      input.reportLinks!({linked,unbound:['tilt']});
      input.reportHistory!(features);
      return Buffer.from('simulated part');
    },
  };
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({provider:plugin,format:'CATPart',actionFormats:new Map()}));
  const token=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
  const save=async (rows:NativeHistoryFeature[],expectedStatus=201)=>{
    features=rows;
    const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({path:'part.step',provider,action,token})});
    assert.equal(response.status,expectedStatus);
    if (expectedStatus!==201) return '';
    return (await response.json()).path+'.json';
  };
  const read=async (receiptPath:string,parameter:string)=>(await (await get(id,{receiptPath,parameter})).json()).native;
  const a={...first,driverInputs:[{name:'width',formula:shared},{name:'D',formula:shared},{name:'width',formula:other}]};
  const b={...second,driverInputs:[{name:'width',formula:repeated}]};
  const receiptPath=await save([a,b,{...join,driverInputs:[]}]);
  const width=await read(receiptPath,'width'), diameter=await read(receiptPath,'D');
  const match={match:'parameter',pointer:'history_only',usedBy:[3]};
  assert.deepEqual([width.consumerMapping,width.status,width.roots],['recorded','parameter_link_at_export',['A']]);
  assert.deepEqual(width.occurrences,[{...first,...match,formulas:[shared,other]},{...second,...match,formulas:[repeated]}]);
  assert.deepEqual(diameter.occurrences,[{...first,...match,formulas:[shared]}]);
  const tilt=await read(receiptPath,'tilt');
  assert.deepEqual([tilt.status,tilt.consumerMapping,tilt.occurrences],['unbound','not_recorded',[]]);
  await fs.writeFile(path.join(workspace,receiptPath.slice(0,-5)),'edited');
  const changed=await read(receiptPath,'width');
  assert.deepEqual([changed.projectCopyState,changed.provenance,changed.liveLinkVerified],['changed','at_export',false]);
  assert.deepEqual(changed.occurrences,width.occurrences);
  const empty={...join,driverInputs:[]};
  const tool={...b,kind:'shaft',treeNames:undefined,treeName:'Fjord'};
  const cut={...empty,kind:'cut',treeName:'暮色 47'};
  const driven={step:2,sourceId:tool.sourceId,kind:tool.kind,label:tool.label,placements:tool.placements,
    treeName:tool.treeName,...match,formulas:[repeated]};
  const direct=await read(await save([a,tool,cut]),'width');
  assert.deepEqual([direct.provenance,direct.liveLinkVerified],['at_export',false]);
  assert.deepEqual(direct.occurrences,[width.occurrences[0],{...driven,cutConsumer:{step:3,treeName:cut.treeName}}]);
  const later={...cut,step:4,treeName:'Delta'};
  // Both tools reuse a source ID. It is the order of the placed inputs, not
  // record order, tool captions or source IDs, that identifies each Remove.
  const otherTool={...tool,step:3,placements:['far'],treeName:'Nested profile',
    driverInputs:[{name:'D',formula:'A second use'}]};
  const grouped={...empty,kind:'cut',step:4,inputs:[1,3,2],treeNames:['Access','Seat']};
  const radius={owner:'sketch',dimension:'radius'} as const;
  const depth={owner:'operation',dimension:'depth'} as const;
  const point={owner:'construction',dimension:'coordinate'} as const;
  const offset={owner:'support',dimension:'offset'} as const;
  // An invalid new target fails before publication. Reading an older receipt
  // must retain the surrounding verified formulas even with an unknown slot.
  const unsupported=JSON.parse('{"owner":"support","dimension":"diameter"}');
  const future={...a,driverInputs:[
    {name:'width',formula:shared,target:unsupported},{name:'width',formula:other,target:point},
    {name:'D',formula:shared,target:unsupported},
  ]};
  const futureRows=[future,b,{...join,driverInputs:[]}];
  await save(futureRows,422);
  const retained=indexHistoryDrivers({linked,unbound:[]},futureRows);
  assert.deepEqual(retained?.get('width')?.[0].targets,[null,point]);
  assert.deepEqual(retained?.get('D')?.[0].formulas,[shared]);
  assert.equal(retained?.get('D')?.[0].targets,undefined);
  const mixed={...first,driverInputs:[
    {name:'width',formula:shared,target:radius},{name:'D',formula:shared,target:point},
    {name:'width',formula:other},{name:'width',formula:'Third input',target:depth},
  ]};
  const groupedPath=await save([mixed,
    {...tool,driverInputs:[{...tool.driverInputs[0],target:offset}]},
    {...otherTool,driverInputs:[{...otherTool.driverInputs[0],target:radius}]},grouped]);
  const paired=await read(groupedPath,'width');
  const groupedBase={...width.occurrences[0],usedBy:[4]};
  const groupedTool={...driven,usedBy:[4]};
  assert.deepEqual(paired.occurrences,[
    {...groupedBase,formulas:[shared,other,'Third input'],targets:[radius,null,depth]},
    {...groupedTool,targets:[offset],cutConsumer:{step:4,ordinal:2,treeName:'Seat'}},
  ]);
  const pairedD=await read(groupedPath,'D');
  assert.deepEqual(pairedD.occurrences.map((r:{targets?:unknown})=>r.targets),[[point],[radius]]);
  assert.deepEqual(pairedD.occurrences.map((r:{cutConsumer?:unknown})=>r.cutConsumer),
    [undefined,{step:4,ordinal:1,treeName:'Access'}]);
  const byCut=(await (await get(id,{receiptPath:groupedPath,feature:'result'})).json()).native;
  assert.equal(byCut.occurrences[0].driverScope,'cut-tool');
  assert.deepEqual(byCut.occurrences[0].drivenBy,[
    {name:'width',root:'A',step:2,formulas:[repeated],targets:[offset],drivenStepCount:2,ordinal:2},
    {name:'D',root:'B',step:3,formulas:['A second use'],targets:[radius],drivenStepCount:2,ordinal:1},
  ]);
  const sketch=await tree(id,groupedPath,a.sketchName);
  assert.deepEqual(sketch.publishedInputs,[sourceDiameter,{name:'width',value:2,unit:'cm',unit_scale:10}]);
  assert.deepEqual(sketch.treeMatches,[{match:'sketchName',kind:'pad',sourceId:base.id,step:1,placements:['tilt'],
    driverScope:'owning-operation',drivenBy:[
      {name:'width',root:'A',step:1,formulas:[shared,other,'Third input'],targets:[radius,null,depth],drivenStepCount:2},
      {name:'D',root:'B',step:1,formulas:[shared],targets:[point],drivenStepCount:2},
    ]}]);
  for (const [name,ordinal,index] of [['Access',1,1],['Seat',2,0]] as const) {
    const hit=await tree(id,groupedPath,name);
    assert.deepEqual([hit.treeState,hit.treeMatchCount],['matched',1]);
    assert.deepEqual(hit.publishedInputs,[name==='Access' ? sourceDiameter : sourceWidth]);
    assert.deepEqual(hit.treeMatches,[{match:'treeNames',kind:'cut',sourceId:grouped.sourceId,step:4,ordinal,
      driverScope:'cut-tool',drivenBy:[byCut.occurrences[0].drivenBy[index]]}]);
  }
  const duplicates=await save(Array.from({length:13},(_,i)=>({...a,step:i+1})));
  const collision=await tree(id,duplicates,a.treeName);
  assert.deepEqual([collision.treeState,collision.treeMatchCount,collision.treeMatches.length],['ambiguous',13,12]);
  assert.equal(collision.publishedInputs,undefined);
  for (const row of collision.treeMatches) assert.ok(!('drivenBy' in row || 'driverScope' in row));
  // A tool without an editable dimension still has a real, ordered consumer.
  const fixedPath=await save([a,tool,{...otherTool,driverInputs:[]},grouped]);
  const unlinked=await tree(id,fixedPath,'Access');
  assert.equal(unlinked.publishedInputs,undefined);
  assert.deepEqual(unlinked.treeMatches,[{match:'treeNames',kind:'cut',sourceId:grouped.sourceId,step:4,ordinal:1}]);
  const byFeature=async (receiptPath:string)=>(await (await get(id,{receiptPath,feature:base.id})).json()).native;
  const fixed=await byFeature(fixedPath);
  assert.deepEqual(fixed.occurrences.map((r:{cutConsumer?:unknown})=>r.cutConsumer),
    [undefined,{step:4,ordinal:2,treeName:'Seat'},{step:4,ordinal:1,treeName:'Access'}]);
  assert.deepEqual(fixed.occurrences[2].usedBy,[4]);
  assert.equal(fixed.liveLinkVerified,false);
  for (const treeNames of [['Seat'],['Access','  '],['Seat','seat'],['X','Y','Z']]) {
    const path=await save([a,tool,otherTool,{...grouped,treeNames}]);
    const rejected=await read(path,'width');
    assert.deepEqual(rejected.occurrences,[groupedBase,groupedTool]);
    assert.ok((await byFeature(path)).occurrences.every((r:object)=>!('cutConsumer' in r)));
  }
  const repeatedInput=await read(await save([a,tool,otherTool,{...grouped,inputs:[1,3,3,2],treeNames:['L','R','S']}]),'width');
  assert.deepEqual(repeatedInput.occurrences,[groupedBase,groupedTool]);
  for (const tail of [
    [cut,{...later,inputs:[3,2]}],
    [cut,{...later,kind:'union',inputs:[2,3]}],
    [{...cut,inputs:[2,2]}],
    [{...cut,inputs:[9,2]}],
    [{...cut,treeName:'  '}],
    [{...cut,kind:'union'}],
    [{...empty,kind:'shaft',inputs:undefined},{...later,inputs:[1,2,3]}],
  ]) {
    const ambiguous=await read(await save([a,tool,...tail]),'width');
    const usedBy=(step:number)=>tail.filter(f=>f.inputs?.includes(step)).map(f=>f.step);
    assert.deepEqual(ambiguous.occurrences,[{...width.occurrences[0],usedBy:usedBy(1)},{...driven,usedBy:usedBy(2)}]);
  }
  for (const rows of [
    [a,b,join],
    [a,b,{...join,driverInputs:[{name:'A',formula:shared}]}],
    [a,b,{...join,driverInputs:[{name:'width',formula:'   '}]}],
    [a,b,{...empty,step:0}],
    [a,b,{...empty,step:b.step}],
    // Width still has a consumer, but the declared D has none.
    [{...first,driverInputs:[]},b,empty],
  ]) {
    const partial=await read(await save(rows),'width');
    assert.deepEqual([partial.consumerMapping,partial.occurrences,partial.roots],['not_recorded',[],['A']]);
  }
});

test('receipt pages preserve shared port drivers, bores and reference frames in export order',async t=>{
  const {publish,get,part,url,workspace}=await fixture(t,true);
  const graph=record(), [base,tool]=graph.nodes;
  const name='CoolantPortDiameter', label='冷却孔直径', sourceId='name:coolant_port:cylinder';
  graph.parameters=[{name,label,value:8,unit:'mm'}];
  graph.nodes=[{...base,params:{width:200,depth:180,height:12},parameter_refs:{},direct_parameters:undefined},
    {...tool,id:sourceId,label:'Coolant port cutter',params:{radius:4,height:16},parameter_refs:{radius:[name]},
      parameter_scales:{radius:{parameter:name,op:'divide',constant:2}},parameter_affines:undefined}];
  graph.root=base.id;
  const target={owner:'sketch',dimension:'radius'} as const;
  const rows:NativeHistoryFeature[]=[{step:1,sourceId:base.id,kind:'pad',label:'Manifold',placements:[],driverInputs:[]}];
  const frames:NativeReferenceFrame[]=[];
  const bores:Parameters<NonNullable<NativeInput['reportBores']>>[0]=[];
  const placements=Array.from({length:120},(_,i)=>'port_location_'+String(i+1).padStart(3,'0'));
  for (const [i,placement] of placements.entries()) {
    const x=12+16*(i%12), y=12+16*Math.floor(i/12), cut='port_cut_'+(i+1), step=2*i+2;
    const common={frame:base.frame,id_source:'auto' as const,parameter_refs:{}};
    graph.nodes.push({...common,id:placement,op:'translate',inputs:[sourceId],params:{x,y,z:-2}},
      {...common,id:cut,op:'cut',inputs:[graph.root,placement],params:{},role:'hole'});
    graph.root=cut;
    const treeName='冷却孔 '+(i+1);
    rows.push({step,sourceId,kind:'pad',label:'Coolant port cutter',placements:[placement],
      treeName:'Port tool '+(i+1),sketchName:'Port profile '+(i+1),driverInputs:[{name,formula:treeName+' 半径',target}]},
      {step:step+1,sourceId:cut,kind:'cut',label:'Coolant port',treeName,inputs:[step-1,step],placements:[],driverInputs:[]});
    bores.push({treeName,bodyName:'Manifold',positionSketch:treeName+' 定位草图',startPlane:'Manifold face',
      diameterMm:8,fixedDepthMm:12,sketchCenterMm:[x,y],sketchInPart:{originMm:[0,0,12],x:[1,0,0],y:[0,1,0]},
      diameterDriver:{featureId:cut,parameter:name,value:8,scale:1,offset:0},
      boreSource:{cut:{id:cut,op:'cut'},cutter:{id:sourceId,op:'cylinder'},
        toolTransforms:[{id:placement,op:'translate'}],resultTransforms:[]}});
    frames.push({prefix:treeName,groupName:'Port datums',sourceId,placements:[placement],referenceOnly:true});
  }
  const {id}=await publish({design_record:graph,design_status:'captured'});
  const provider='coserve-catia', endpoint=url+part.id+'/native-export';
  const plugin={
    async actions(){return {offers:['history','control-net'].map(id=>({id,label:id,detail:'',source:true})),warnings:[]};},
    async exportModel(action:string,input:NativeInput) {
      input.reportLinks!({linked:[{name,root:'Port diameter'}],unbound:[]});
      if (action==='history') {
        input.reportHistory!(rows);
        input.reportBores!(bores);
        input.reportFrames!(frames);
      } else input.reportMethod!('control-net'); // Legacy surface receipt without a point inventory.
      return Buffer.from('simulated part');
    },
  };
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({provider:plugin,format:'CATPart',actionFormats:new Map()}));
  const save=async (action:string)=>{
    const offers=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers;
    const token=offers.find((offer:{id:string})=>offer.id===action).token;
    const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({path:'part.step',provider,action,token})});
    assert.equal(response.status,201);
    return (await response.json()).path+'.json';
  };
  const receiptPath=await save('history');
  const read=async (args:Record<string,string>)=>{
    const response=await get(id,{receiptPath,...args}), text=await response.text();
    assert.equal(response.status,200,text);
    assert.ok(Buffer.byteLength(text)<=16*1024);
    const page=JSON.parse(text), n=page.native;
    assert.deepEqual([page.partId,page.revision,page.modelHash,n.receiptPath,n.provenance,n.liveLinkVerified,n.projectCopyState],
      [part.partId,id,hash('step'),receiptPath,'at_export',false,'as_exported']);
    return page;
  };
  const selectors:Record<string,string>[]=[{feature:sourceId},{parameter:name},{parameterLabel:label}];
  for (const selector of selectors) {
    const feature=!!selector.feature, count=placements.length;
    const expected=['operation','hole',...(feature?['frame']:[])].flatMap(kind=>placements.map(p=>kind+':'+p));
    const seen:string[]=[];
    do {
      const offset=seen.length;
      const page=await read({...selector,...(offset?{receiptOffset:String(offset)}:{})}), n=page.native;
      assert.equal(page.truncated,true);
      assert.deepEqual([n.receiptOffset,n.occurrenceCount,n.holeCount,n.referenceFrameCount],[offset,count,count,feature?count:0]);
      assert.equal(n.status,feature?'native_pointer_at_export':'parameter_link_at_export');
      assert.equal(n.consumerMapping,'recorded');
      if (feature) assert.deepEqual([n.feature,n.requestedFeature,n.frameMapping],[sourceId,sourceId,'reference-only']);
      else assert.deepEqual([n.parameter,n.roots],[name,['Port diameter']]);
      if (selector.parameterLabel) assert.deepEqual([page.requestedParameterLabel,page.selectedParameter],[label,name]);
      for (const row of n.occurrences) {
        const driver=feature?row.drivenBy[0]:row;
        assert.deepEqual(driver.targets,[target]);
        assert.deepEqual(driver.formulas,[row.cutConsumer.treeName+' 半径']);
        if (feature) assert.equal(driver.drivenStepCount,count);
        seen.push('operation:'+row.placements[0]);
      }
      for (const row of n.holes) {
        assert.equal(row.diameterDriver.parameter,name);
        seen.push('hole:'+row.boreSource.toolTransforms[0].id);
      }
      for (const row of n.referenceFrames) {
        assert.equal(row.referenceOnly,true);
        seen.push('frame:'+row.placements[0]);
      }
      assert.ok(seen.length>offset);
      assert.equal(n.nextReceiptOffset,seen.length<expected.length?seen.length:undefined);
    } while (seen.length<expected.length);
    assert.deepEqual(seen,expected);
  }
  const single={feature:placements[0]};
  const small=await read(single), explicit=await read({...single,receiptOffset:'0'});
  for (const key of ['receiptOffset','nextReceiptOffset','occurrenceCount','holeCount','referenceFrameCount'])
    assert.ok(!(key in small.native));
  assert.ok(!('truncated' in small));
  assert.deepEqual(explicit,{...small,truncated:false,native:{...small.native,receiptOffset:0,occurrenceCount:1,holeCount:1,referenceFrameCount:1}});
  const request={receiptPath,parameter:name,receiptOffset:'120'};
  const invalid:Record<string,string>[]=[{parameter:name},{receiptPath},{receiptPath,treeName:'冷却孔 1'},{receiptPath,controlPoint:'Point'},
    {receiptPath,feature:sourceId,bindingOffset:'0'},{receiptPath,parameter:name,featureOffset:'0'},
    {receiptPath,parameter:name,controlOffset:'0'},{receiptPath,feature:sourceId,parameter:name}];
  for (const args of invalid) assert.equal((await get(id,{...args,receiptOffset:'0'})).status,400);
  for (const receiptOffset of ['-1','1.5','9007199254740992'])
    assert.equal((await get(id,{...request,receiptOffset})).status,400);
  assert.equal((await get(id,{...request,receiptOffset:'240'})).status,422);
  const surface=await save('control-net');
  assert.equal((await get(id,{receiptPath:surface,parameter:name,receiptOffset:'0'})).status,400);
  assert.equal((await get(id,{receiptPath:surface,parameter:name,controlOffset:'0'})).status,200);
  assert.equal((await get(randomUUID(),request)).status,409);
  await fs.appendFile(path.join(workspace,'part.step'),'changed');
  assert.deepEqual(await (await get(id,request)).json(),{error:'stale_step'});
  await fs.appendFile(path.join(workspace,receiptPath),' ');
  assert.deepEqual(await (await get(id,request)).json(),{error:'receipt_changed'});
});

test('formula pages finish one inclined pad before advancing to its next placement',async t=>{
  const {publish,get,part,store,workspace}=await fixture(t,true);
  const {frame}=record().nodes[0], label='齿顶高度', treeName='Inclined rack';
  const node=(id:string,op:string,params:Record<string,DesignValue>,...inputs:string[])=>({
    id,op,params,inputs,frame,id_source:'auto',parameter_refs:{},
  });
  const points=[[0,0,0],...Array.from({length:513},(_,i)=>[i,i%2?12:8,0]),[512,0,0]];
  const design_record={version:2,engine:'GraphSession',root:'join',
    parameters:[{name:'Height',label,value:12,unit:'mm'},{name:'Depth',value:5,unit:'mm'}],nodes:[
      {...node('rack','make_polyline_wire',{points,closed:true}),
        parameter_refs:Object.fromEntries(points.flatMap((p,i)=>p[1]===12?[[`points.${i}.1`,['Height']]]:[]))},
      {...node('pad','make_extrude_rsolid',{direction:[0,0,1],distance:5},'rack'),parameter_refs:{distance:['Depth']}},
      node('tilt','make_rotate_rshape',{origin:[0,0,0],axis:[1,2,3],angle:37},'pad'),
      node('join','make_union_rsolid',{input_count:2},'tilt','pad'),
    ]};
  const {id}=await publish({design_record});
  const coordinates=Array.from({length:256},(_,i)=>({name:'Height',formula:'齿顶 '+(i+1)+' 草图坐标 Y',
    target:{owner:'construction',dimension:'coordinate'} as const}));
  const depth={name:'Depth',formula:'Rack pad depth',target:{owner:'operation',dimension:'depth'} as const};
  const repeat={name:'Height',formula:'Shared profile height',target:{owner:'sketch',dimension:'length'} as const};
  const pad={kind:'pad',sourceId:'pad',primitiveId:'rack',label:'Rack extrusion'};
  const rows:NativeHistoryFeature[]=[
    {...pad,step:1,treeName,placements:['tilt'],driverInputs:[depth,...coordinates]},
    {...pad,step:2,treeName:'Straight rack',placements:[],driverInputs:[repeat]},
    {step:3,kind:'union',sourceId:'join',label:'Join',inputs:[1,2],placements:[],driverInputs:[]},
  ];
  // Stage the writer output through the real receipt proof and file-pair publication.
  const save=async (slot:number,report:object)=>{
    const file='Rack.CATPart', relative=`exports/CATPart/${slot}/${file}.json`;
    const folder=path.dirname(path.join(workspace,relative)), pending=folder+'.pending';
    const bytes=Buffer.from('simulated part');
    const json=JSON.stringify({version:1,file,revision:id,source:'part.step',sourceSha256:hash('step'),...report});
    await fs.mkdir(pending,{recursive:true});
    await fs.writeFile(path.join(pending,file),bytes);
    await fs.writeFile(path.join(pending,file+'.json'),json);
    await publishNativeReceipt(store,part.id,relative,json,bytes,pending,folder);
    return relative;
  };
  const receiptPath=await save(1,{writer:'experimental-catpart',catpartKind:'solid',catiaVerified:false,historyFeatures:rows,
    parameterLinks:{linked:[{name:'Depth',root:'Pad depth'},{name:'Height',root:'Tooth height'}],unbound:[]}});
  const read=async (args:Record<string,string>)=>{
    const response=await get(id,{receiptPath,...args}), text=await response.text();
    assert.equal(response.status,200,text);
    assert.ok(Buffer.byteLength(text)<=16*1024);
    const page=JSON.parse(text), n=page.native;
    assert.deepEqual([page.partId,page.revision,page.modelHash,n.receiptPath,n.provenance,n.liveLinkVerified],
      [part.partId,id,hash('step'),receiptPath,'at_export',false]);
    return page;
  };
  const selectors:Record<string,string>[]=[{parameter:'Height'},{parameterLabel:label},{feature:'pad'},{feature:'tilt'},{feature:'rack'},{treeName}];
  for (const selector of selectors) {
    const direct=!!(selector.parameter || selector.parameterLabel), tree=!!selector.treeName, placed=selector.feature==='tilt';
    const expected=direct?coordinates:[depth,...coordinates];
    const seen:unknown[]=[];
    let page=await read(selector);
    for (;;) {
      const n=page.native;
      assert.equal(page.truncated,true);
      assert.deepEqual([n.formulaOffset,n.formulaCount],[seen.length,expected.length]);
      if (tree) {
        assert.deepEqual([n.treeName,n.treeState,n.treeMatchCount,n.receiptOffset],[treeName,'matched',1,undefined]);
      } else {
        assert.deepEqual([n.receiptOffset,n.occurrenceCount,n.holeCount,n.referenceFrameCount],[0,placed?1:2,0,0]);
        if (selector.parameterLabel) assert.deepEqual([page.requestedParameterLabel,page.selectedParameter],[label,'Height']);
      }
      const matches=tree?n.treeMatches:n.occurrences;
      assert.equal(matches.length,1);
      const row=matches[0];
      assert.deepEqual([row.step,row.sourceId,row.placements],[1,'pad',['tilt']]);
      if (selector.feature==='rack') {
        assert.deepEqual([row.match,row.primitiveId,row.consumer],['primitive','rack',{treeName}]);
        assert.ok(row.drivenBy.length);
      }
      const groups=direct?[row]:placed?row.consumer.drivenBy:row.drivenBy;
      for (const group of groups) {
        assert.ok(group.formulas.length>0);
        assert.equal(group.formulas.length,group.targets.length);
        if (!direct) assert.equal(group.drivenStepCount,group.name==='Height'?2:1);
        for (const [i,formula] of group.formulas.entries())
          seen.push({name:direct?'Height':group.name,formula,target:group.targets[i]});
      }
      assert.ok(seen.length>n.formulaOffset);
      if (seen.length===expected.length) {
        assert.equal(n.nextFormulaOffset,undefined);
        assert.equal(n.nextReceiptOffset,tree || placed?undefined:1);
        break;
      }
      assert.ok(seen.length<expected.length);
      assert.equal(n.nextFormulaOffset,seen.length);
      assert.equal(n.nextReceiptOffset,undefined);
      page=await read({...selector,formulaOffset:String(n.nextFormulaOffset),
        ...(!tree && !selector.parameterLabel?{receiptOffset:String(n.receiptOffset)}:{})});
    }
    assert.deepEqual(seen,expected);
    if (tree || placed) continue;
    const next=await read({...selector,receiptOffset:String(page.native.nextReceiptOffset)}), n=next.native;
    assert.deepEqual([next.truncated,n.receiptOffset,n.occurrenceCount,n.nextReceiptOffset,n.formulaOffset,n.occurrences.length],
      [true,1,2,undefined,undefined,1]);
    const row=n.occurrences[0], group=direct?row:row.drivenBy[0];
    assert.deepEqual([row.step,group.formulas,group.targets],[2,[repeat.formula],[repeat.target]]);
  }
  const small=await read({treeName:'Straight rack'});
  assert.ok(!('formulaOffset' in small.native) && !('truncated' in small));
  const invalid:Record<string,string>[]=[{treeName,receiptOffset:'0'},{parameter:'Height',controlOffset:'0'},
    {feature:'pad',bindingOffset:'0'},{parameter:'Height',featureOffset:'0'},{controlPoint:'P1'},{treeName,feature:'pad'}];
  for (const args of invalid) assert.equal((await get(id,{receiptPath,...args,formulaOffset:'0'})).status,400);
  const request={receiptPath,parameter:'Height',formulaOffset:'1'};
  for (const formulaOffset of ['-1','0.5','9007199254740992'])
    assert.equal((await get(id,{...request,formulaOffset})).status,400);
  assert.equal((await get(id,{...request,formulaOffset:'256'})).status,422);
  assert.equal((await get(id,{...request,receiptOffset:'1'})).status,422);
  assert.equal((await get(id,{receiptPath,treeName,formulaOffset:'257'})).status,422);
  assert.equal((await get(id,{receiptPath,treeName:'Missing rack',formulaOffset:'0'})).status,422);
  const surface=await save(2,{provider:'coserve-catia',action:'control-net'});
  assert.equal((await get(id,{receiptPath:surface,parameter:'Height',formulaOffset:'0'})).status,400);
  assert.equal((await get(id,{receiptPath:surface,treeName:'Missing rack',formulaOffset:'0'})).status,400);
  assert.equal((await get(id,{receiptPath,feature:'join',formulaOffset:'0'})).status,422);
  await fs.appendFile(path.join(workspace,receiptPath),' ');
  const stale=await get(id,request);
  assert.equal(stale.status,409);
  assert.deepEqual(await stale.json(),{error:'receipt_changed'});
});

test('folded profiles point to consuming sketches without claiming a native feature',async t=>{
  const {publish,part,url,get}=await fixture(t,true);
  const {frame}=record().nodes[0];
  const node=(id:string,op:string,params:Record<string,DesignValue>,...inputs:string[])=>({
    id,op,params,inputs,frame,id_source:'auto',parameter_refs:{},
  });
  const pad={direction:[0,0,1],distance:5};
  const length={parameter_refs:{distance:['Length']},direct_parameters:{distance:'Length'}};
  const design_record={version:2,engine:'GraphSession',parameters:[{name:'Length',value:5,unit:'mm'}],root:'join',nodes:[
    node('disk','make_circle_face',{center:[1,0,0],normal:[0,0,1],radius:4}),
    {...node('base','make_extrude_rsolid',pad,'disk'),...length},
    node('slide','make_translate_rshape',{vector:[3,0,0]},'base'),
    node('flip','make_mirror_rshape',{plane_origin:[0,0,0],plane_normal:[1,1,0]},'disk'),
    {...node('rib','make_extrude_rsolid',pad,'flip'),...length},
    node('join','make_union_rsolid',{input_count:3},'base','slide','rib'),
  ]};
  const {id}=await publish({design_record});
  const provider='coserve-catia', action='history', endpoint=url+part.id+'/native-export';
  const base={kind:'pad',label:'Pad',sourceId:'base',placements:[]};
  const rows:NativeHistoryFeature[]=[
    {...base,step:1,treeName:'First',sketchName:'A',profileSources:[{sourceIds:['disk'],placements:[]}]},
    {...base,step:2,treeName:'Second',sketchName:'B',placements:['slide'],profileStep:1},
    {...base,step:3,sourceId:'rib',treeName:'Third',sketchName:'C',profileSources:[{sourceIds:['disk'],placements:['flip']}]},
    {step:4,kind:'union',label:'Join',sourceId:'join',inputs:[1,2,3],placements:[]},
  ];
  let features=rows;
  const plugin={
    async actions(){return {offers:[{id:action,label:'History',detail:'',source:true}],warnings:[]};},
    async exportModel(_action:string,input:NativeInput) {
      input.reportLinks!({linked:[{name:'Length',root:'Pad length'}],unbound:[]});
      input.reportHistory!(features);
      return Buffer.from('simulated part');
    },
  };
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({provider:plugin,format:'CATPart',actionFormats:new Map()}));
  const token=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
  const save=async (history:NativeHistoryFeature[])=>{
    features=history;
    const saved=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({path:'part.step',provider,action,token})});
    assert.equal(saved.status,201);
    const receiptPath=(await saved.json()).path+'.json';
    return async (feature:string)=>(await (await get(id,{receiptPath,feature})).json()).native;
  };
  const read=await save(rows);
  const disk=await read('disk'), flip=await read('flip');
  assert.deepEqual([disk.status,flip.status],['history_only','history_only']);
  assert.deepEqual(disk.occurrences.map((r:{step:number;consumer:{sketchName:string}})=>[r.step,r.consumer.sketchName]),
    [[1,'A'],[2,'B'],[3,'C']]);
  for (const row of [...disk.occurrences,...flip.occurrences]) {
    assert.equal(row.pointer,'history_only');
    assert.ok(!('treeName' in row) && !('sketchName' in row));
  }
  assert.equal(disk.occurrences[0].match,'profile');
  assert.deepEqual(flip.occurrences,[{step:3,kind:'pad',sourceId:'rib',match:'profile_placement',pointer:'history_only',
    consumer:{treeName:'Third',sketchName:'C'},profilePlacements:[['flip']],placements:[],usedBy:[4]}]);
  const slide=await read('slide');
  assert.equal(slide.status,'history_only');
  assert.deepEqual(slide.occurrences,[{step:2,kind:'pad',sourceId:'base',match:'placement',pointer:'history_only',
    consumer:{treeName:'Second',sketchName:'B'},placements:['slide'],usedBy:[4]}]);

  // The disk is fixed. Each consuming pad has its own length formula, even
  // when profileStep shares geometry or the export omitted the pad's names.
  const target={owner:'operation',dimension:'depth'} as const;
  const driven=rows.map(row=>({...row,driverInputs:row.kind==='pad' ? [{name:'Length',formula:'Pad '+row.step+' length',target}] : []}));
  const unnamed={...driven[1],treeName:undefined,sketchName:undefined};
  const linked=await save([driven[0],unnamed,driven[2],driven[3]]);
  const drivers=(step:number)=>[{name:'Length',root:'Pad length',step,formulas:['Pad '+step+' length'],targets:[target],drivenStepCount:3}];
  for (const [feature,match,steps] of [
    ['disk','profile',[1,2,3]],['flip','profile_placement',[3]],['slide','placement',[2]],
  ] as const) {
    const result=await linked(feature);
    assert.equal(result.status,'history_only');
    assert.deepEqual(result.occurrences.map((r:{step:number})=>r.step),steps);
    for (const row of result.occurrences) {
      assert.equal(row.match,match);
      assert.equal(row.pointer,'history_only');
      assert.ok(!('drivenBy' in row) && !('treeName' in row) && !('sketchName' in row));
      assert.deepEqual(row.consumer.drivenBy,drivers(row.step));
      assert.equal(row.consumer.driverScope,'owning-operation');
      if (row.step===2) assert.deepEqual(row.consumer,{driverScope:'owning-operation',drivenBy:drivers(2)});
    }
  }
  const incomplete=await save([driven[0],unnamed,{...driven[2],driverInputs:[{name:'Length',formula:' '}]},driven[3]]);
  const invalid=await incomplete('disk');
  assert.equal(invalid.consumerMapping,'not_recorded');
  assert.deepEqual(invalid.occurrences.map((r:{consumer?:unknown})=>r.consumer),
    [{treeName:'First',sketchName:'A'},undefined,{treeName:'Third',sketchName:'C'}]);
});

test('checked receipt uses the effective method for control-net updates and supports direct legacy actions',async t=>{
  const {publish,part,url,get}=await fixture(t,true);
  const {id}=await publish();
  const provider='coserve-catia', endpoint=url+part.id+'/native-export';
  let reported:string|undefined;
  const plugin={
    async actions(){return {offers:[{id:'control-net',label:'Net',detail:'',source:true}],warnings:[]};},
    async exportModel(_action:string,input:NativeInput) {
      if (reported) input.reportMethod!(reported);
      input.reportLinks!({linked:[{name:'width',root:reported==='rebuild-net'?'Weight_001':'Net_001'}],unbound:['D']});
      return Buffer.from('simulated controls');
    },
  };
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({provider:plugin,format:'CATPart',actionFormats:new Map()}));
  const token=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
  const cases=[
    ['record-frames','control-net','plugin_rebuild_required'],
    ['reference-frames','rebuild-net','plugin_rebuild_required'],
    ['control-net','surface-native','native_surface_at_export'],
    ['record-frames','surface-driven','imported_surface_transform_at_export'],
    ['surface-native','surface-regions','imported_region_transforms_at_export'],
    ['surface-driven',undefined,'imported_surface_transform_at_export'],
    ['surface-regions',undefined,'imported_region_transforms_at_export'],
    ['surface-native','history','not_verified'],
    ['control-net',undefined,'plugin_rebuild_required'],
    ['rebuild-net',undefined,'plugin_rebuild_required'],
    ['record-frames',undefined,'not_verified'],
  ] as const;
  for (const [action,method,expected] of cases) {
    reported=method;
    const saved=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({path:'part.step',provider,action,token})});
    assert.equal(saved.status,201);
    const receiptPath=(await saved.json()).path+'.json';
    const response=await get(id,{receiptPath,parameter:'width'});
    assert.equal(response.status,200);
    const {native}=await response.json();
    assert.deepEqual([native.action,native.method,native.surfaceUpdate],[action,method,expected]);
    assert.equal(native.status,expected==='not_verified'?'parameter_link_at_export':'surface_control_at_export');
    assert.equal(native.liveLinkVerified,false);
  }
});

test('control-net receipts resolve repeated points and per-slot weights without changing the live surface',async t=>{
  const {publish,part,url,get,workspace}=await fixture(t,true);
  const {frame}=record().nodes[0];
  const common={frame,parameter_refs:{},id_source:'auto'};
  const face=(id:string,x:number)=>({...common,id,op:'bezier_surface',inputs:[],
    params:{points:[[[x,0,0],[x,2,0]],[[x+3,0,0],[x+3,2,0]]]}});
  const design_record={version:2,engine:'Model',root:'sewn',
    parameters:[{name:'lift',label:'冠高',value:2},{name:'bias',value:1.7}],
    nodes:[face('A',0),face('B',3),{...common,id:'sewn',op:'sew',inputs:['A','B'],params:{tolerance:1e-6}}]};
  const {id}=await publish({design_record});
  const provider='coserve-catia',action='control-net',endpoint=url+part.id+'/native-export';
  const lift={name:'lift',root:'Net_001'},bias={name:'bias',root:'Weight_001'};
  const reports:NativeSurfaceUse[]=[1,2].map((patch,i)=>({
    patch,path:['sewn',i?'B':'A'],kind:'Bezier',role:'rebuild-control',label:'导流面'.repeat(42),
    drivers:[{...lift,label:'冠高',targets:[{point:'Shared',axes:['X','Z']},
      ...Array.from({length:20},(_,j)=>({point:'P'+patch+'.'+j,axes:['Y' as const]}))]},
    {...bias,targets:[{point:'Shared',axes:[],slot:[1,2],weightScale:patch/2}]}],
  }));
  let uses:NativeSurfaceUse[]|undefined=reports;
  let method=action;
  const inventory=reports.map(({patch,drivers})=>({patch,
    points:[...drivers[0].targets.map(t=>t.point),'Manual'+patch,'Tangent'+patch],dependent:[] as string[]}));
  let linked=[lift,bias];
  const plugin={
    async actions(){return {offers:[{id:action,label:'Net',detail:'',source:true}],warnings:[]};},
    async exportModel(_action:string,input:NativeInput) {
      input.reportMethod!(method);
      input.reportLinks!({linked,unbound:[lift,bias].filter(v=>!linked.includes(v)).map(v=>v.name)});
      if (uses) input.reportSurfaceUses!(uses,inventory);
      return Buffer.from('simulated control-net output');
    },
  };
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({provider:plugin,format:'CATPart',actionFormats:new Map()}));
  const token=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
  const save=()=>fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({path:'part.step',provider,action,token})});
  const res=await save(),saved=await res.json();
  assert.equal(res.status,201,JSON.stringify(saved));
  assert.deepEqual(saved.surfaceUses,reports);
  assert.equal(saved.seamConflictCount,undefined);
  const receiptPath=saved.path+'.json';
  const query=async (selector:Record<string,string>)=>{
    const response=await get(id,{receiptPath,...selector});
    const text=await response.text();
    assert.equal(response.status,200,text);
    assert.ok(Buffer.byteLength(text)<=16*1024);
    return JSON.parse(text).native;
  };
  const point=await query({controlPoint:'Shared'});
  assert.equal(point.controlPoint,'Shared');
  assert.equal(point.surfaceMapping,'recorded');
  assert.equal(point.surfaceUpdate,'plugin_rebuild_required');
  assert.equal(point.liveLinkVerified,false);
  assert.equal(point.surfacePointCount,1);
  assert.equal(point.pointState,'driven');
  assert.deepEqual(point.pointPatches,[1,2]);
  assert.deepEqual(point.drivenAxes,['X','Z']);
  assert.deepEqual(point.freeAxes,['Y']);
  assert.equal(point.seamConflicts,undefined);
  assert.deepEqual(point.surfaceControls.map((row:{name:string;weightScale?:number})=>[row.name,row.weightScale]),
    [['lift',undefined],['bias',0.5],['lift',undefined],['bias',1]]);
  const typo=await query({controlPoint:'shared'});
  assert.equal(typo.surfaceTargetCount,0);
  assert.equal(typo.pointState,'unknown');
  assert.equal(typo.surfaceUpdate,undefined);
  const manual=await query({controlPoint:'Manual2'});
  assert.equal(manual.pointState,'free');
  assert.deepEqual(manual.freeAxes,['X','Y','Z']);
  assert.equal(manual.surfaceUpdate,'plugin_rebuild_required');
  assert.equal((await query({feature:'B'})).surfaceTargetCount,22);
  assert.equal((await query({feature:'sewn'})).surfaceControls[0].match,'ancestor');
  const rows:string[]=[];
  let offset=0;
  do {
    const page=await query({parameterLabel:'冠高',controlOffset:String(offset)});
    assert.equal(page.controlOffset,offset);
    assert.equal(page.surfacePointCount,41);
    assert.deepEqual(page.surfacePatches,[{patch:1,targetCount:21},{patch:2,targetCount:21}]);
    assert.equal(page.surfaceTargetCount,42);
    rows.push(...page.surfaceControls.map((r:{patch:number;point:string})=>r.patch+':'+r.point));
    if (page.nextControlOffset===undefined) break;
    offset=page.nextControlOffset;
    assert.equal(offset,rows.length);
  } while (rows.length<42);
  assert.deepEqual(rows,reports.flatMap(p=>p.drivers[0].targets.map(t=>p.patch+':'+t.point)));
  assert.equal((await get(id,{controlPoint:'Shared'})).status,400);
  assert.equal((await get(id,{receiptPath,feature:'A',controlPoint:'Shared'})).status,400);
  assert.equal((await get(id,{receiptPath,controlPoint:'Shared',controlOffset:'4'})).status,422);
  assert.equal((await get(id,{receiptPath,parameter:'bias',controlOffset:'-1'})).status,400);
  await fs.appendFile(path.join(workspace,receiptPath),' ');
  assert.equal((await get(id,{receiptPath,controlPoint:'Shared'})).status,409);
  uses=undefined;
  const legacy=await (await save()).json();
  const old=await query({receiptPath:legacy.path+'.json',controlPoint:'Shared'});
  assert.equal(old.surfaceMapping,'not_recorded');
  assert.equal(old.surfaceControls,undefined);
  assert.equal(old.pointState,undefined);
  uses=[];
  linked=[];
  const plain=await (await save()).json();
  assert.equal((await query({receiptPath:plain.path+'.json',controlPoint:'Shared'})).pointState,'free');
  linked=[lift,bias];
  assert.equal((await save()).status,502);
  uses=structuredClone(reports);
  uses[1].patch=99;
  assert.equal((await save()).status,502);
  uses[1].patch=2;
  uses[1].path=uses[0].path;
  assert.equal((await save()).status,502);
  uses[1].path=['sewn','A','B'];
  assert.equal((await save()).status,502);
  uses=structuredClone(reports);
  uses[1].drivers[0].root='Weight_001';
  assert.equal((await save()).status,502);
  uses=reports;
  method='surface-driven';
  assert.equal((await save()).status,502);
  for (const [actual,role,update] of [
    ['surface-native','native-control','native_surface_at_export'],
    ['surface-driven','motion-reference','imported_surface_transform_at_export'],
    ['surface-regions','motion-reference','imported_region_transforms_at_export'],
  ] as const) {
    method=actual;
    uses=reports.map(p=>({...p,role,drivers:[p.drivers[0]]}));
    linked=[lift,bias];
    assert.equal((await save()).status,502);
    linked=[lift];
    inventory[0].dependent=role==='native-control' ? ['Tangent1'] : [];
    const attempt=await save(),result=await attempt.json();
    assert.equal(attempt.status,201,JSON.stringify(result));
    const projected=await query({receiptPath:result.path+'.json',controlPoint:'Shared'});
    assert.equal(projected.surfaceUpdate,update);
    assert.equal(projected.surfaceControls.length,2);
    if (role==='native-control') {
      const dependent=await query({receiptPath:result.path+'.json',controlPoint:'Tangent1'});
      assert.equal(dependent.pointState,'dependent');
      assert.equal(dependent.freeAxes,undefined);
    } else {
      assert.equal(projected.status,'reference_only');
      assert.equal(projected.pointState,'reference');
      assert.equal(projected.freeAxes,undefined);
    }
    assert.ok(projected.surfaceControls.every((r:{role:string;referenceOnly?:boolean})=>
      r.role===role && !!r.referenceOnly===(role==='motion-reference')));
  }
});

test('native conic-blend and quadratic surface-native record intrinsic supports without granting direct control of the knot',async t=>{
  const {publish,part,url,get}=await fixture(t,true);
  // Two translated degree-elevated sections, with a C1 join at 3/8 of the domain.
  const rows=[[0,0],[3,4],[6,6],[14,6],[19,4],[24,0]];
  const params={control_points:rows.map(([x,y])=>[[x,y,0],[x+2,y,17]]),
    u_degree:3,u_knots:[1,4,9],u_mults:[4,2,4],v_degree:1,v_knots:[0,1],v_mults:[2,2]};
  const face={id:'sheet',id_source:'auto',op:'make_bspline_surface_rface',inputs:[],frame:record().nodes[0].frame,params};
  const capture={version:1,analysis:4,control_analysis:2,surface_grid_analysis:1,parameters:['rise']};
  const provider='coserve-catia',endpoint=url+part.id+'/native-export';
  const link={name:'rise',root:'Net_001'};
  const a={point:'p7',left:'p9',right:'p2',ratio:3/8},b={point:'p3',left:'p5',right:'p8',ratio:3/8};
  const patch:NativeSurfacePoints={patch:1,points:['p0','p1',a.left,b.left,a.point,b.point,a.right,b.right,'p4','p6'],
    dependent:[a.point,b.point],knotPoles:[a,b]};
  const use:NativeSurfaceUse={patch:1,path:[face.id],kind:'BSpline',role:'native-control',
    drivers:[{...link,targets:[a.left,b.left,a.right,b.right].map(point=>({point,axes:['Y']}))}]};
  let method:string|undefined='surface-native';
  const plugin={
    async actions(){return {offers:['conic-blend','surface-native'].map(id=>({id,label:id,detail:'',source:true})),warnings:[]};},
    async exportModel(_action:string,input:NativeInput) {
      if (method) input.reportMethod!(method);
      input.reportLinks!({linked:[link],unbound:[]});
      input.reportSurfaceUses!([use],[patch]);
      return Buffer.from('simulated native surface');
    },
  };
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({provider:plugin,format:'CATPart',actionFormats:new Map()}));
  async function release(design_capture:Record<string,unknown>=capture) {
    const paths=(indices:number[])=>indices.flatMap(i=>params.control_points[i].map((_,j)=>`control_points.${i}.${j}.1`));
    const quadratic=params.u_degree===2;
    const direct=paths(quadratic ? [1,2] : params.u_mults[1]===2 ? [2,3] : [2,3,4]);
    const scaled=quadratic ? [] : paths([1,params.control_points.length-2]);
    const node={...face,parameter_refs:Object.fromEntries([...direct,...scaled].map(key=>[key,['rise']])),
      direct_parameters:Object.fromEntries(direct.map(key=>[key,'rise'])),
      parameter_scales:Object.fromEntries(scaled.map(key=>[key,{parameter:'rise',op:'multiply',constant:2/3}]))};
    const design_record={version:2,engine:'GraphSession',root:face.id,parameters:[{name:'rise',value:6,unit:'mm'}],nodes:[node]};
    const {id}=await publish({design_record,design_capture,design_status:'captured'},false,'# ---- params: dimensions ----\nrise = 6\n');
    const token=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
    const save=(action='conic-blend')=>fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({path:'part.step',provider,action,token})});
    return {id,save};
  }
  const {id,save}=await release();
  async function commit(releaseId=id,send=save,action='conic-blend') {
    const response=await send(action),saved=await response.json();
    assert.equal(response.status,201,JSON.stringify(saved));
    assert.equal(saved.tangentPoleCount,undefined);
    return async (controlPoint:string)=>{
      const result=await get(releaseId,{receiptPath:saved.path+'.json',controlPoint});
      assert.equal(result.status,200);
      return (await result.json()).native;
    };
  }
  const query=await commit();
  const support=(point:string)=>({point,patches:[1],lookupRequired:false,state:'driven',drivenAxes:['Y'],freeAxes:['X','Z'],
    controls:[{patch:1,role:'native-control',...link,axes:['Y']}]});
  for (const pole of [a,b]) {
    const knot=await query(pole.point);
    assert.deepEqual(knot.knotPole,pole);
    assert.deepEqual(knot.tangentSupports,{left:support(pole.left),right:support(pole.right)});
    assert.deepEqual(knot.pointPatches,[1]);
    assert.equal(knot.pointState,'dependent');
    assert.deepEqual(knot.surfaceControls,[]);
    assert.equal(knot.surfaceTargetCount,0);
    assert.equal(knot.liveLinkVerified,false);
    for (const field of ['tangentPole','drivenAxes','freeAxes']) assert.equal(knot[field],undefined);
  }
  for (const point of [a.left,a.point.toUpperCase()]) {
    const other=await query(point);
    assert.equal(other.knotPole,undefined);
    assert.equal(other.tangentSupports,undefined);
  }
  use.drivers[0].label='高'.repeat(2600);
  const large=await commit();
  assert.deepEqual((await large(a.point)).tangentSupports,{
    left:{point:a.left,lookupRequired:true},right:{point:a.right,lookupRequired:true}});
  assert.equal((await large(a.left)).surfaceControls[0].root,link.root);
  delete use.drivers[0].label;
  const original=patch.points;
  patch.points=[...original.filter((_,i)=>i%2===0),...original.filter((_,i)=>i%2===1)];
  const transposed=await commit();
  assert.deepEqual((await transposed(b.point)).knotPole,b);
  patch.points=original;
  delete patch.knotPoles;
  const legacy=await (await commit())(a.point);
  assert.equal(legacy.pointState,'dependent');
  assert.equal(legacy.knotPole,undefined);
  assert.equal(legacy.tangentSupports,undefined);
  for (const poles of [[],[a],[a,a],[{...a,ratio:5/8},b],[{...a,ratio:0},b],[{...a,ratio:1},b],
    [{...a,left:a.right,right:a.left,ratio:5/8},b],
    [{...a,left:a.right,right:a.left},b],[{...a,right:b.right},{...b,right:a.right}],
    [{...a,right:a.left},b],[{...a,left:b.point},b],[{...a,right:'absent'},b]]) {
    patch.knotPoles=poles;
    assert.equal((await save()).status,502,JSON.stringify(poles));
  }
  patch.knotPoles=[a,b];
  patch.dependent=[a.point,b.left];
  assert.equal((await save()).status,502);
  patch.dependent=[a.point,b.point];
  patch.tangentPoles=[a];
  assert.equal((await save()).status,502);
  delete patch.tangentPoles;
  use.drivers[0].targets.push({point:a.point,axes:['Y']});
  assert.equal((await save()).status,502);
  use.drivers[0].targets.pop();
  use.kind='Bezier';
  assert.equal((await save()).status,502);
  use.kind='BSpline';
  assert.equal((await save('surface-native')).status,502);
  method=undefined;
  assert.equal((await save('surface-native')).status,502);
  assert.equal((await save()).status,502);
  method='control-net';
  assert.equal((await save()).status,502);
  method='surface-native';
  for (const missing of ['surface_grid_analysis','control_analysis','analysis','parameters']) {
    const incomplete=await release({...capture,[missing]:undefined});
    assert.equal((await incomplete.save()).status,502,missing);
  }
  // The same geometry can be authored with a C0 break and an explicit join row.
  params.u_mults=[4,3,4];
  params.control_points.splice(3,0,[[9,6,0],[11,6,17]]);
  const crease=await release();
  assert.equal((await crease.save()).status,502);

  // A directly authored quadratic has no reduction method to report.
  params.u_degree=2;
  params.u_knots=[1,5,15];
  params.u_mults=[3,1,3];
  params.control_points=[[0,0],[4.5,6],[16.5,6],[24,0]].map(([x,y])=>[[x,y,0],[x+2,y,17]]);
  const first={...a,ratio:2/7},middle={...b,ratio:2/7};
  patch.knotPoles=[first,middle];
  const quadratic=await release();
  assert.equal((await quadratic.save('conic-blend')).status,502);
  method=undefined;
  const plain=await commit(quadratic.id,quadratic.save,'surface-native');
  assert.deepEqual((await plain(first.point)).knotPole,first);

  // A second linear span adds a third section. Alias ordering reverses only
  // the middle pair, whose reported fraction is measured from the other end.
  params.v_knots=[0,1,3];
  params.v_mults=[2,1,2];
  for (const row of params.control_points) row.push([row[0][0]+5,row[0][1],31]);
  const c={point:'q5',left:'q1',right:'q9',ratio:2/7};
  const reversed={point:b.point,left:b.right,right:b.left,ratio:1-middle.ratio};
  patch.points=['p0','p1','q0',a.left,b.left,c.left,a.point,b.point,c.point,a.right,b.right,c.right,'p4','p6','q6'];
  patch.dependent=[a.point,b.point,c.point];
  patch.knotPoles=[first,reversed,c];
  use.drivers[0].targets.push({point:c.left,axes:['Y']},{point:c.right,axes:['Y']});
  const multi=await release();
  for (method of [undefined,'surface-native']) {
    const lookup=await commit(multi.id,multi.save,'surface-native');
    for (const pole of [first,reversed,c]) {
      const knot=await lookup(pole.point);
      assert.deepEqual(knot.knotPole,pole);
      assert.deepEqual(knot.tangentSupports,{left:support(pole.left),right:support(pole.right)});
      assert.equal(knot.pointState,'dependent');
      assert.deepEqual(knot.surfaceControls,[]);
      for (const key of ['drivenAxes','freeAxes','tangentPole']) assert.equal(knot[key],undefined);
    }
  }
  for (const poles of [[first,reversed],[first,{...reversed,ratio:middle.ratio},c],
    [{...first,left:c.left},reversed,{...c,left:first.left}],[first,{...reversed,right:b.right},c]]) {
    patch.knotPoles=poles;
    assert.equal((await multi.save('surface-native')).status,502,JSON.stringify(poles));
  }
  patch.knotPoles=[first,reversed,c];
  const unmarked=await release({...capture,surface_grid_analysis:undefined});
  assert.equal((await unmarked.save('surface-native')).status,502);
});

test('only explicit native or control-net creation and verified rebuild register dependent tangent poles',async t=>{
  const {publish,part,url,get,workspace}=await fixture(t,true);
  const common={frame:record().nodes[0].frame,id_source:'auto',parameter_refs:{}};
  const face=(id:string,x:number,y:number)=>({...common,id,op:'bezier_surface',inputs:[],
    params:{points:[[[x,0,2],[x,2,0]],[[y,0,2],[y,2,0]]]},
    parameter_refs:{'points.0.0.2':['lift'],'points.1.0.2':['lift']},
    direct_parameters:{'points.0.0.2':'lift','points.1.0.2':'lift'}});
  const design_record={version:2,engine:'Model',root:'shell',parameters:[{name:'lift',value:2}],
    nodes:[face('A',0,1),face('B',1,4),{...common,id:'shell',op:'sew',inputs:['A','B'],params:{tolerance:1e-6}}]};
  const design_capture={version:1,analysis:4,control_analysis:2,surface_grid_analysis:1,parameters:['lift']};
  const {id}=await publish({design_record,design_capture,design_status:'captured'},false,'# ---- params: dimensions ----\nlift = 2\n');
  const provider='coserve-catia',endpoint=url+part.id+'/native-export';
  const lift={name:'lift',root:'Net_001'};
  const uses:NativeSurfaceUse[]=['A','B'].map((name,i)=>({patch:i+1,path:['shell',name],kind:'Bezier',
    role:'native-control',drivers:[{...lift,targets:[{point:i?'R':'L',axes:['Z']}]}]}));
  const pole={point:'Join',left:'L',right:'R',ratio:.25};
  const end={point:'End',left:'R2',right:'L2',ratio:.75};
  for (const use of uses) use.drivers[0].label='Lift height';
  const inventory:NativeSurfacePoints[]=[
    {patch:1,points:['L','Join','L2','End'],dependent:['Join','End'],tangentPoles:[pole,end]},
    {patch:2,points:['R','End','R2','Join'],dependent:['End','Join']},
  ];
  let method='surface-native', unbound:string[]=[], report=true;
  const plugin={
    async actions(){return {offers:[{id:'surface-native',label:'Blend',detail:'',source:true}],warnings:[]};},
    async exportModel(_action:string,input:NativeInput) {
      if (method) input.reportMethod!(method);
      input.reportLinks!({linked:uses.length?[lift]:[],unbound});
      if (report) input.reportSurfaceUses!(uses,inventory);
      return Buffer.from('simulated native panels');
    },
  };
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({provider:plugin,format:'CATPart',actionFormats:new Map()}));
  const token=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
  const save=(parameters:Record<string,unknown>={seamMode:1},action='surface-native',selection=token)=>
    fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({path:'part.step',provider,action,token:selection,parameters})});
  const response=await save(),saved=await response.json();
  assert.equal(response.status,201,JSON.stringify(saved));
  assert.equal(saved.tangentPoleCount,2);
  assert.equal(saved.seamConflictCount,undefined);
  assert.equal(saved.surfacePoints,undefined);
  const receiptPath=saved.path+'.json';
  const query=async (selector:Record<string,string>)=>{
    const result=await get(id,{receiptPath,...selector});
    assert.equal(result.status,200);
    return (await result.json()).native;
  };
  const driven=(point:string,patch:number,role='native-control')=>({
    point,patches:[patch],lookupRequired:false,state:'driven',drivenAxes:['Z'],freeAxes:['X','Y'],
    controls:[{patch,role,...lift,parameterLabel:'Lift height',axes:['Z']}],
  });
  const free=(point:string,patch:number)=>({point,patches:[patch],lookupRequired:false,
    state:'free',drivenAxes:[],freeAxes:['X','Y','Z'],controls:[]});
  for (const row of [pole,end]) {
    const point=await query({controlPoint:row.point});
    assert.deepEqual(point.tangentPole,row);
    assert.equal(point.knotPole,undefined);
    assert.deepEqual(point.tangentSupports,row===pole
      ? {left:driven('L',1),right:driven('R',2)}
      : {left:free('R2',2),right:free('L2',1)});
    assert.equal(point.pointState,'dependent');
    assert.deepEqual(point.pointPatches,[1,2]);
    assert.deepEqual(point.surfaceControls,[]);
    assert.equal(point.drivenAxes,undefined);
    assert.equal(point.freeAxes,undefined);
    assert.equal(point.liveLinkVerified,false);
  }
  for (const selector of [{controlPoint:'join'},{controlPoint:'L'},{parameter:'lift'},{feature:'B'}] as Record<string,string>[]) {
    const other=await query(selector);
    assert.equal(other.tangentPole,undefined);
    assert.equal(other.tangentSupports,undefined);
  }
  assert.equal((await query({controlPoint:'R'})).surfaceControls[0].root,lift.root);
  assert.equal((await query({controlPoint:'L2'})).pointState,'free');
  // A large expansion that still fits the complete design envelope stays inline.
  for (const use of uses) use.drivers[0].label='升'.repeat(2100);
  const fits=await save();
  assert.equal(fits.status,201);
  const inline=await query({receiptPath:(await fits.json()).path+'.json',controlPoint:'Join'});
  assert.equal(inline.tangentSupports.left.lookupRequired,false);
  assert.equal(inline.tangentSupports.right.controls[0].parameterLabel,uses[1].drivers[0].label);
  for (const use of uses) use.drivers[0].label='升'.repeat(2600);
  const large=await save();
  assert.equal(large.status,201);
  const largePath=(await large.json()).path+'.json';
  const limited=await query({receiptPath:largePath,controlPoint:'Join'});
  assert.deepEqual(limited.tangentSupports,{
    left:{point:'L',lookupRequired:true},right:{point:'R',lookupRequired:true},
  });
  assert.deepEqual(limited.surfaceControls,[]);
  assert.equal((await query({receiptPath:largePath,controlPoint:'R'})).surfaceControls[0].root,lift.root);
  for (const use of uses) use.drivers[0].label='Lift height';
  await fs.appendFile(path.join(workspace,receiptPath),' ');
  assert.equal((await get(id,{receiptPath,controlPoint:'Join'})).status,409);
  for (const params of [{},{seamMode:0}])
    assert.equal((await save(params)).status,502);
  for (const params of [{seamMode:true},{seamMode:'1'},{seamMode:2}])
    assert.equal((await save(params)).status,400);
  for (const action of ['automatic','record-frames','assembly-net','assembly-rebuild-net','surface-driven','rebuild-net'])
    assert.equal((await save(undefined,action)).status,400);
  assert.equal((await save({},'record-frames')).status,502);
  report=false;
  for (const action of ['surface-native','control-net']) assert.equal((await save(undefined,action)).status,502);
  report=true;
  method='surface-driven';
  assert.equal((await save()).status,502);
  method='surface-native';
  unbound=['lift'];
  assert.equal((await save()).status,502);
  unbound=[];
  for (const rows of [[],[pole,pole],[{...pole,extra:true}],[{...pole,point:'L'}],
    ...[0,1,-1,1.1,'0.5',null].map(ratio=>[{...pole,ratio}]),
    ...['L','L2','missing','Join','End'].map(right=>[{...pole,right}])]) {
    inventory[0].tangentPoles=rows as NativeSurfacePoints['tangentPoles'];
    assert.equal((await save()).status,502,JSON.stringify(rows));
  }
  inventory[0].tangentPoles=undefined;
  inventory[1].tangentPoles=[pole];
  assert.equal((await save()).status,502);
  inventory[1].tangentPoles=undefined;
  inventory[0].tangentPoles=[pole];
  inventory[1].dependent=['End'];
  assert.equal((await save()).status,502);
  inventory[1].dependent.push('Join');
  inventory[0].tangentPoles=[pole,end];
  inventory[0].dependent.push('L2');
  assert.equal((await save()).status,502); // A dependent support cannot be advertised as free.
  inventory[0].dependent.pop();
  inventory[0].tangentPoles=[pole];
  uses[1].drivers[0].targets[0].point='Join';
  assert.equal((await save()).status,502);
  const reports=uses.splice(0);
  assert.equal((await save()).status,502);
  uses.push(...reports);
  uses[1].drivers[0].targets[0].point='R';
  for (const use of uses) use.role='rebuild-control';
  inventory[0].tangentPoles=[pole,end];
  for (const action of ['control-net','rebuild-net']) {
    // Direct actions can omit reportMethod. A rebuild carries no caller choice.
    method='';
    const result=await save(action==='control-net'?{seamMode:1}:{},action);
    const output=await result.json();
    assert.equal(result.status,201,JSON.stringify(output));
    assert.equal(output.tangentPoleCount,2);
    assert.equal(output.seamConflictCount,undefined);
    const path=output.path+'.json';
    const point=await query({receiptPath:path,controlPoint:'Join'});
    assert.deepEqual(point.tangentPole,pole);
    assert.equal(point.pointState,'dependent');
    assert.equal(point.surfaceUpdate,'plugin_rebuild_required');
    assert.deepEqual(point.tangentSupports,{
      left:driven('L',1,'rebuild-control'),right:driven('R',2,'rebuild-control'),
    });
    assert.equal(point.liveLinkVerified,false);
    assert.deepEqual(point.surfaceControls,[]);
    assert.equal(point.freeAxes,undefined);
    const neighbor=await query({receiptPath:path,controlPoint:'L'});
    assert.equal(neighbor.surfaceControls[0].role,'rebuild-control');
    assert.equal(neighbor.surfaceControls[0].root,lift.root);
    assert.equal(neighbor.tangentPole,undefined);
  }
  method='control-net';
  for (const params of [{},{seamMode:0}]) assert.equal((await save(params,'control-net')).status,502);
  assert.equal((await save({},'record-frames')).status,502);
  assert.equal((await save({},'rebuild-net')).status,502);
  assert.equal((await save({seamMode:0},'rebuild-net')).status,400);
  const create=()=>save({seamMode:1},'control-net');
  inventory[0].seamConflicts=[{point:'End',axis:'Z',parameters:['lift']}];
  assert.equal((await create()).status,502);
  delete inventory[0].seamConflicts;
  const direct=uses[0].drivers[0];
  lift.root='Weight_001';
  uses[0].drivers[0]={...lift,targets:[{point:'L',axes:[],weightScale:1,slot:[1,1]}]};
  const second=uses[1].drivers[0];
  uses[1].drivers[0]={...lift,targets:[{point:'R',axes:[],weightScale:1,slot:[2,1]}]};
  assert.equal((await create()).status,502);
  lift.root=direct.root;
  uses[0].drivers[0]=direct;
  uses[1].drivers[0]=second;
  inventory[0].tangentPoles=[pole];
  assert.equal((await create()).status,502);
  delete inventory[0].tangentPoles;
  assert.equal((await save({},'control-net')).status,502);
  for (const patch of inventory) patch.dependent=[];
  assert.equal((await create()).status,502);
  for (const action of ['control-net','rebuild-net']) {
    method=action;
    const plain=await save(action==='control-net'?{seamMode:0}:{},action);
    assert.equal(plain.status,201);
    assert.equal((await plain.json()).tangentPoleCount,undefined);
  }
  inventory[0].tangentPoles=[pole,end];
  for (const patch of inventory) patch.dependent=['Join','End'];
  await publish({design_record});
  const unverified=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
  assert.equal((await save({},'rebuild-net',unverified)).status,502);
  method='control-net';
  assert.equal((await save(undefined,'control-net',unverified)).status,502);
  method='surface-native';
  for (const use of uses) use.role='native-control';
  assert.equal((await save(undefined,undefined,unverified)).status,502);

  // Only L moves. Join follows .75 * lift + .25 * R, with R fixed at 2.
  const law={parameter:'lift',scale:.75,offset_mm:.5};
  const moving={...face('A',0,1),direct_parameters:{'points.0.0.2':'lift'},parameter_affines:{'points.1.0.2':law}};
  const fixed={...face('B',1,4),parameter_refs:{'points.0.0.2':['lift']},direct_parameters:undefined,
    parameter_affines:{'points.0.0.2':law}};
  const aligned={...design_record,nodes:[moving,fixed,design_record.nodes[2]]};
  const release=await publish({design_record:aligned,design_capture,design_status:'captured'},false,'# ---- params: dimensions ----\nlift = 2\n');
  const selected=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
  const exportFixed=()=>save(undefined,'surface-native',selected);
  inventory[1].tangentPath=['shell','B'];
  assert.equal((await exportFixed()).status,502); // Cannot shadow an existing use.
  uses.pop();
  const result=await exportFixed(), output=await result.json();
  assert.equal(result.status,201,JSON.stringify(output));
  assert.deepEqual(output.surfaceUses,uses);
  const lookup=await get(release.id,{receiptPath:output.path+'.json',controlPoint:'Join'});
  const {native}=await lookup.json();
  assert.deepEqual(native.tangentPole,pole);
  assert.deepEqual(native.surfaceControls,[]);
  assert.deepEqual(native.tangentSupports,{left:driven('L',1),right:free('R',2)});
  for (const path of [undefined,['B'],['shell'],['shell','A'],['shell','A','B']]) {
    inventory[1].tangentPath=path;
    assert.equal((await exportFixed()).status,502,JSON.stringify(path));
  }

  // D meets A across L–Join, transverse to the A–B seam. B is still fixed.
  const transverse={...moving,id:'D',params:{points:[[[0,0,2],[0,-2,1]],[[1,0,2],[1,-2,1]]]}};
  const corner={...aligned,nodes:[moving,fixed,transverse,{...design_record.nodes[2],inputs:['A','B','D']}]};
  const three=await publish({design_record:corner,design_capture,design_status:'captured'},false,'# ---- params: dimensions ----\nlift = 2\n');
  const cornerToken=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
  const exportCorner=()=>save(undefined,'surface-native',cornerToken);
  inventory[1].tangentPath=['shell','B'];
  inventory.push({patch:3,points:['Join','L','D1','D2'],dependent:['Join']});
  uses.push({...uses[0],patch:3,path:['shell','D']});
  const accepted=await exportCorner(), savedCorner=await accepted.json();
  assert.equal(accepted.status,201,JSON.stringify(savedCorner));
  assert.equal(savedCorner.tangentPoleCount,2);
  const found=await get(three.id,{receiptPath:savedCorner.path+'.json',controlPoint:'Join'});
  const join=(await found.json()).native;
  assert.deepEqual(join.pointPatches,[1,2,3]);
  assert.deepEqual(join.tangentPole,pole);
  assert.deepEqual(join.surfaceControls,[]);
  assert.deepEqual(join.tangentSupports.left.patches,[1,3]);
  assert.deepEqual(join.tangentSupports.left.controls,[...driven('L',1).controls,...driven('L',3).controls]);
  uses.pop();
  assert.equal((await exportCorner()).status,201); // D supplies no path and cannot witness a side.
  inventory[2].points=['Join','R','D1','D2'];
  inventory[1].points.push('L'); // B contains both supports, only unregistered D has R alone.
  assert.equal((await exportCorner()).status,502);
  inventory[1].points.pop();
  inventory[2].points=['Join','D1','D2'];
  inventory[2].tangentPath=['shell','D'];
  assert.equal((await exportCorner()).status,502); // A shared corner alone cannot justify a path.

  // The same root drives L and R, but .75 * lift + .25 * (8 - 3 * lift) is constant.
  const cancellation={...design_record,nodes:[
    {...face('A',0,1),parameter_refs:{'points.0.0.2':['lift']},direct_parameters:{'points.0.0.2':'lift'}},
    {...face('B',1,4),parameter_refs:{'points.1.0.2':['lift']},direct_parameters:undefined,
      parameter_affines:{'points.1.0.2':{parameter:'lift',scale:-3,offset_mm:8}}},
    design_record.nodes[2],
  ]};
  const cancelled=await publish({design_record:cancellation,design_capture,design_status:'captured'},false,
    '# ---- params: dimensions ----\nlift = 2\n');
  const cancelToken=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
  inventory.pop();
  delete inventory[1].tangentPath;
  uses.push({patch:2,path:['shell','B'],kind:'Bezier',role:'native-control',drivers:[second]});
  const cancelExport=await save(undefined,'surface-native',cancelToken);
  assert.equal(cancelExport.status,201);
  const cancelQuery=await get(cancelled.id,{receiptPath:(await cancelExport.json()).path+'.json',controlPoint:'Join'});
  const cancelledPoint=(await cancelQuery.json()).native;
  assert.deepEqual(cancelledPoint.tangentSupports,{left:driven('L',1),right:driven('R',2)});
  assert.deepEqual(cancelledPoint.surfaceControls,[]);
  assert.equal(cancelledPoint.drivenAxes,undefined);
});

test('only explicit partial net exports register seam conflicts and resolve them by exact point',async t=>{
  const {publish,part,url,get,workspace}=await fixture(t,true);
  const common={frame:record().nodes[0].frame,id_source:'auto',parameter_refs:{}};
  const face=(id:string,x:number,i:number,height:string)=>({
    ...common,id,op:'bezier_surface',inputs:[],
    params:{points:[[[x,0,2],[x,2,2]],[[x+3,0,2],[x+3,2,2]]]},
    parameter_refs:{[`points.${i}.0.0`]:['span'],[`points.${i}.0.2`]:['base',height],[`points.${i}.1.2`]:[height]},
    direct_parameters:{[`points.${i}.0.0`]:'span',[`points.${i}.1.2`]:height},
    parameter_combinations:{[`points.${i}.0.2`]:{terms:[{parameter:'base',scale:1},{parameter:height,scale:1}],offset_mm:0}},
  });
  const design_record={version:2,engine:'Model',root:'shell',
    parameters:[{name:'span',value:3},{name:'base',value:0},{name:'left',value:2},{name:'right',value:2}],
    nodes:[face('A',0,1,'left'),face('B',3,0,'right'),
      {...common,id:'shell',op:'sew',inputs:['A','B'],params:{tolerance:1e-6}}]};
  const {id}=await publish({design_record});
  const provider='coserve-catia',endpoint=url+part.id+'/native-export';
  const span={name:'span',root:'Net_001'};
  const base={name:'base',root:'Net_002'};
  const uses:NativeSurfaceUse[]=['A','B'].map((name,i)=>({patch:i+1,path:['shell',name],kind:'Bezier',
    role:'rebuild-control',drivers:[{...span,targets:[{point:'Join',axes:['X']}]},
      {...base,targets:[{point:'Join',axes:['Z']}]}]}));
  const conflict={point:'Join',axis:'Z' as const,parameters:['left','right']};
  const other={...conflict,point:'End'};
  const inventory:NativeSurfacePoints[]=[
    {patch:1,points:['Join','End','Outside'],dependent:[],seamConflicts:[conflict,other]},
    {patch:2,points:['End','Join'],dependent:[]},
  ];
  let unbound=['left','right'];
  const plugin={
    async actions(){return {offers:[{id:'control-net',label:'Net',detail:'',source:true}],warnings:[]};},
    async exportModel(action:string,input:NativeInput) {
      if (action==='record-frames') input.reportMethod!('control-net');
      input.reportLinks!({linked:uses.length ? [span,base] : [],unbound});
      input.reportSurfaceUses!(uses,inventory);
      return Buffer.from('simulated partial net');
    },
  };
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({provider:plugin,format:'CATPart',actionFormats:new Map()}));
  const token=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
  const save=(action='control-net')=>fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({path:'part.step',provider,action,token})});
  for (const action of ['control-net','rebuild-net']) {
    const response=await save(action), saved=await response.json();
    assert.equal(response.status,201,JSON.stringify(saved));
    assert.equal(saved.seamConflictCount,2);
    assert.equal(saved.surfacePoints,undefined);
    const receiptPath=saved.path+'.json';
    const query=async (selector:Record<string,string>)=>{
      const result=await get(id,{receiptPath,...selector});
      assert.equal(result.status,200);
      return (await result.json()).native;
    };
    const join=await query({controlPoint:'Join'});
    assert.deepEqual(join.seamConflicts,[conflict]);
    assert.deepEqual(join.drivenAxes,['X','Z']);
    assert.deepEqual(join.freeAxes,['Y']);
    assert.equal(join.surfaceTargetCount,4);
    assert.deepEqual(join.surfaceControls.filter((row:{axes:string[]})=>row.axes.includes('Z'))
      .map(({patch,name,root}:{patch:number;name:string;root:string})=>({patch,name,root})),
      [{patch:1,...base},{patch:2,...base}]);
    assert.equal(join.liveLinkVerified,false);
    assert.equal(join.surfaceUpdate,'plugin_rebuild_required');
    const end=await query({controlPoint:'End'});
    assert.deepEqual(end.seamConflicts,[other]);
    assert.equal(end.pointState,'free');
    assert.equal(end.surfaceTargetCount,0);
    for (const selector of [{controlPoint:'join'},{controlPoint:'Outside'},{parameter:'left'},{feature:'A'}] as Record<string,string>[])
      assert.equal((await query(selector)).seamConflicts,undefined);
    await fs.appendFile(path.join(workspace,receiptPath),' ');
    assert.equal((await get(id,{receiptPath,controlPoint:'Join'})).status,409);
  }
  assert.equal((await save('record-frames')).status,502);
  unbound=['left','right','base'];
  assert.equal((await save()).status,502);
  for (const rows of [[],[conflict,conflict],[{...conflict,point:'Outside'}],[{...conflict,axis:'W'}],
    ...[[],['left','left'],['unknown'],['span'],['base']].map(parameters=>[{...conflict,parameters}])]) {
    inventory[0].seamConflicts=rows as NativeSurfacePoints['seamConflicts'];
    unbound=['left','right','unknown'];
    assert.equal((await save()).status,502,JSON.stringify(rows));
  }
  inventory[0].seamConflicts=undefined;
  inventory[1].seamConflicts=[conflict];
  unbound=['left','right'];
  assert.equal((await save()).status,502);
  inventory[1].seamConflicts=undefined;
  inventory[0].seamConflicts=[conflict];
  unbound=['left'];
  assert.equal((await save()).status,502);
  unbound=['left','right'];
  // An extra one-sided term is invalid even with a common base on both patches.
  uses[1].drivers[0].targets[0].axes=['X','Z'];
  assert.equal((await save()).status,502);
  const secondBase=uses[1].drivers.pop()!;
  assert.equal((await save()).status,502); // Different roots on the same axis.
  uses[1].drivers[0].targets[0].axes=['X'];
  assert.equal((await save()).status,502); // Only one patch registers base.
  uses[1].drivers.push(secondBase);
  const second=uses.pop()!;
  assert.equal((await save()).status,502);
  uses.push(second);
  span.root='Weight_001';
  for (const use of uses) {
    use.drivers[0].root=span.root;
    use.drivers[0].targets=[{point:'Join',axes:[],weightScale:1,slot:[1,1]}];
  }
  assert.equal((await save()).status,502);
  uses.length=0;
  unbound.push('span','base');
  assert.equal((await save()).status,502);
});

test('native frame origins require a verified feature, placement or same-publication workplane',async t=>{
  const {publish,get,part,url,store}=await fixture(t,true);
  const graph=record(), [base,tool,cut]=graph.nodes;
  base.label='plane:1'; // A coincident display label must not enable lookup by local plane id.
  graph.nodes.push({id:'move',id_source:'name',label:'Moved',op:'translate',inputs:[graph.root],
    frame:base.frame,params:{x:10,y:0,z:0},parameter_refs:{}});
  graph.root='move';
  const workplanes=[{id:'plane:1',label:'shared',features:[base.id,cut.id]},
    {id:'plane:2',label:'shared',features:[tool.id]},{id:'plane:3',label:'shared',features:[graph.nodes[3].id]}];
  const design_capture={version:1,analysis:4,parameters:['D'],workplanes};
  const manifest={design_record:graph,design_status:'captured',design_capture};
  const originRoots={Y:[{name:'D',root:'OriginY'}],Z:[{name:'D',root:'OriginZ'}]};
  const common={referenceOnly:true,groupName:'Datums',workplaneLabel:'shared'} as const;
  let referenceFrames:NativeReferenceFrame[]=[
    {...common,prefix:'A',workplaneId:'plane:1',multipleSources:true,mergedPlacements:true,originRoots},
    {...common,prefix:'B',sourceId:tool.id,placements:['move'],dimensions:{width:'Width',depth:'Depth',height:'Height'}},
    {...common,prefix:'C',workplaneId:'plane:2',originRoots:{X:[{name:'D',root:'OriginX'}]}},
    {...common,prefix:'unassigned'},
    {...common,prefix:'merged tools',multipleSources:true},
    {...common,prefix:'merged paths',mergedPlacements:true},
  ];
  const provider='coserve-catia', action='record-frames';
  const missing=[{workplaneId:'plane:3',workplaneLabel:'shared'}];
  const plugin={
    async actions(){return {offers:[{id:action,label:'Frames',detail:'',source:true}],warnings:[]};},
    async exportModel(_action:string,input:NativeInput) {
      input.reportFrames!(referenceFrames,missing);
      input.reportLinks!({linked:[{name:'width',root:'Width'}],unbound:['D']});
      return Buffer.from('native frame sample');
    },
  };
  t.mock.method(NativePlugins.prototype,'list',async()=>[{id:provider,enabled:true}]);
  t.mock.method(NativePlugins.prototype,'load',async()=>({provider:plugin,format:'CATPart',actionFormats:new Map()}));
  async function save() {
    const endpoint=url+part.id+'/native-export';
    const token=(await (await fetch(endpoint+'/actions?path=part.step')).json()).offers[0].token;
    const response=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({path:'part.step',provider,action,token})});
    assert.equal(response.status,201);
    const saved=await response.json();
    assert.deepEqual(saved.referenceFrames,referenceFrames);
    assert.deepEqual(saved.unrepresentedWorkplanes,missing);
    return saved.path+'.json';
  }
  const {id}=await publish(manifest,false,'# ---- params: dimensions ----\nD = 8\n');
  const receiptPath=await save();
  const read=async (feature:string)=>(await (await get(id,{receiptPath,feature})).json()).native;
  const shared=await read(cut.id);
  assert.deepEqual(shared.referenceFrames,[{...referenceFrames[0],match:'workplane'}]);
  assert.deepEqual([shared.frameMapping,shared.unattributedFrameCount],['reference-only',2]);
  assert.deepEqual([shared.status,shared.roots,shared.liveLinkVerified],['reference_only',[],false]);
  assert.deepEqual((await read(tool.id)).referenceFrames,
    [{...referenceFrames[1],match:'operation'},{...referenceFrames[2],match:'workplane'}]);
  assert.deepEqual((await read('move')).referenceFrames,[{...referenceFrames[1],match:'placement'}]);
  const omitted=await read(graph.nodes[3].id);
  assert.deepEqual([omitted.status,omitted.frameMapping,omitted.unrepresentedWorkplanes],['no-recorded-link','unrepresented',missing]);
  assert.deepEqual(shared.unrepresentedWorkplanes,[]);
  assert.equal((await get(id,{receiptPath,feature:'plane:1'})).status,422);
  assert.equal((await get(id,{receiptPath,workplaneId:'plane:1'})).status,400);
  const parameter=(await (await get(id,{receiptPath,parameter:'D'})).json()).native;
  assert.deepEqual([parameter.status,parameter.roots,parameter.frameMapping],['reference_only',[],'reference-only']);
  assert.deepEqual(parameter.referenceFrames,[
    {...referenceFrames[0],match:'origin_parameter',axes:['Y','Z']},
    {...referenceFrames[2],match:'origin_parameter',axes:['X']},
  ]);
  // A native dimension name and a separate parameter link cannot establish an origin formula.
  const width=(await (await get(id,{receiptPath,parameter:'width'})).json()).native;
  assert.deepEqual([width.status,width.roots,width.referenceFrames,width.frameMapping],
    ['parameter_link_at_export',['Width'],[],'select-feature']);
  await fs.writeFile(path.join(store.workspace(part.id),receiptPath.slice(0,-5)),'edited frame sample');
  const edited=await read(cut.id);
  assert.deepEqual([edited.provenance,edited.projectCopyState,edited.referenceFrames],['at_export','changed',shared.referenceFrames]);
  assert.ok(edited.warning);
  const stale=await publish(manifest,false,'# ---- params: dimensions ----\nD = 9\n');
  assert.equal((await get(stale.id,{receiptPath,feature:cut.id})).status,409);
  const other=await save();
  const unverified=await (await get(stale.id,{receiptPath:other,feature:cut.id})).json();
  assert.deepEqual(unverified.native.referenceFrames,[]);
  assert.deepEqual([unverified.native.frameMapping,unverified.native.unattributedFrameCount,
    unverified.native.status,unverified.native.roots],['ambiguous',3,'ambiguous',[]]);
  assert.doesNotMatch(JSON.stringify(unverified.native),/merged tools|merged paths|OriginY/);

  await t.test('a skipped rotation cannot borrow a surviving occurrence of the same workplane',async t=>{
    const partial=structuredClone(manifest);
    const design=partial.design_record;
    design.nodes.push({id:'skipped',id_source:'name',label:'Rotated',op:'rotate',inputs:[graph.nodes[3].id],
      frame:base.frame,params:{axis:[0,1,0],degrees:45,origin:[0,0,0]},parameter_refs:{}});
    design.nodes.push({id:'pair',id_source:'name',label:'Pair',op:'union',inputs:['move','skipped'],
      frame:base.frame,params:{},parameter_refs:{}});
    design.nodes.push({id:'otherFinish',id_source:'auto',label:'Other finish',op:'chamfer',inputs:[tool.id],
      frame:base.frame,params:{distance:1},parameter_refs:{}});
    design.nodes.push({id:'otherMove',id_source:'name',label:'Other move',op:'translate',inputs:['otherFinish'],
      frame:base.frame,params:{x:0,y:10,z:0},parameter_refs:{}});
    design.nodes.push({id:'combined',id_source:'name',label:'Combined',op:'union',inputs:['pair','otherMove'],
      frame:base.frame,params:{},parameter_refs:{}});
    design.root='combined';
    const published=await publish(partial,false,'# ---- params: dimensions ----\nD = 8\n');
    const retained:NativeReferenceFrame={...common,prefix:'Retained',sourceId:base.id,placements:['move'],
      workplaneId:'plane:1',partialWorkplane:true};
    referenceFrames=[retained];
    const path=await save();
    const query=async (feature:string)=>(await (await get(published.id,{receiptPath:path,feature})).json()).native;
    for (const feature of ['skipped',cut.id]) {
      const row=await query(feature);
      assert.deepEqual([row.frameMapping,row.status,row.unattributedFrameCount,row.referenceFrames],
        ['ambiguous','ambiguous',1,[]]);
    }
    for (const [feature,match] of [[base.id,'operation'],['move','placement']]) {
      const row=await query(feature);
      assert.deepEqual(row.referenceFrames,[{...retained,match}]);
      assert.deepEqual([row.frameMapping,row.status,row.unattributedFrameCount],['reference-only','reference_only',0]);
    }
    assert.equal((await query(tool.id)).unattributedFrameCount,0);
    for (const feature of ['otherFinish','otherMove','combined']) {
      const row=await query(feature);
      assert.deepEqual([row.frameMapping,row.status,row.unattributedFrameCount,row.referenceFrames],
        ['no-recorded-link','no-recorded-link',0,[]]);
    }

    await t.test('named merges exclude unrelated features while anonymous merges remain unattributed',async ()=>{
      referenceFrames=[{...common,prefix:'Sources',workplaneId:'plane:1',multipleSources:true},
        {...common,prefix:'Paths',workplaneId:'plane:1',mergedPlacements:true},
        {...common,prefix:'Unknown',mergedPlacements:true}];
      const receiptPath=await save();
      for (const [feature,status,count] of [['otherFinish','no-recorded-link',1],['skipped','ambiguous',3]] as const) {
        const row=(await (await get(published.id,{receiptPath,feature})).json()).native;
        assert.deepEqual([row.frameMapping,row.status,row.unattributedFrameCount,row.referenceFrames],
          [status,status,count,[]]);
      }
    });
  });
});

test('directHeading follows verified feature IDs, never a matching inherited label', async t=>{
  const {get,publish}=await fixture(t);
  const design=record();
  const [,tool,cut]=design.nodes;
  assert.equal(tool.label,cut.label);
  const declared='# ---- params: dimensions ----\nD = 8\n';
  const capture={version:1,analysis:4,parameters:['D'],heading_ids:[tool.id]};
  const manifest={design_status:'captured',design_record:design,design_capture:capture};
  const {id}=await publish(manifest,false,declared);
  const queries: Record<string,string>[] = [{},{parameter:'D'}];
  for (const query of queries) {
    const page=await (await get(id,query)).json();
    const rows=page.features.filter((row:{label:string})=>row.label===tool.label);
    assert.deepEqual(rows.map((row:{id:string})=>row.id),[tool.id,cut.id]);
    assert.equal(rows[0].directHeading,true);
    assert.ok(!('directHeading' in rows[1]));
  }
  const direct=await (await get(id,{feature:tool.id})).json();
  assert.equal(direct.features[0].directHeading,true);
  const inherited=await (await get(id,{feature:cut.id})).json();
  assert.ok(!('directHeading' in inherited.features[0]));
  for (const [claim,source] of [
    [capture,'# ---- params: dimensions ----\nD = 9\n'],
    [{...capture,analysis:3},declared],
    [{...capture,heading_ids:undefined},declared],
  ] as const) {
    const previous=await publish({...manifest,design_capture:claim},false,source);
    const page=await (await get(previous.id,{feature:tool.id})).json();
    assert.equal(page.features[0].label,tool.label);
    assert.ok(!('directHeading' in page.features[0]));
  }
});

test('a verified Chinese heading selects the consuming cut with or without a native receipt',async t=>{
  const {get,publish,store,part,workspace}=await fixture(t,true);
  const graph=record(), [base,tool,cut,finish]=graph.nodes;
  const feature='第一安装通孔';
  tool.label=cut.label=feature;
  const placed={...tool,id:'placed',op:'translate',inputs:[tool.id],params:{x:8,y:1,z:-2},parameter_refs:{},
    parameter_affines:undefined,parameter_scales:undefined};
  cut.inputs=[base.id,placed.id];
  graph.nodes=[base,tool,placed,cut,finish];
  const capture={version:1,analysis:4,parameters:['D'],heading_ids:[cut.id]};
  const declared='# ---- params: dimensions ----\nD = 8\n';
  const manifest={design_record:graph,design_status:'captured',design_capture:capture};
  const {id}=await publish(manifest,false,declared);
  const file='shaft.CATPart', receiptPath='exports/CATPart/1/'+file+'.json';
  const folder=path.dirname(path.join(workspace,receiptPath)), pending=folder+'.pending';
  const bytes=Buffer.from('simulated part');
  const json=JSON.stringify({version:1,provider:'coserve-catia',action:'history',file,revision:id,
    source:'part.step',sourceSha256:hash('step'),parameterLinks:{linked:[],unbound:['width','D']},
    historyFeatures:[{step:1,sourceId:cut.id,primitiveId:tool.id,kind:'pocket',placements:[placed.id],
      treeName:feature,label:feature,driverInputs:[]}]});
  await fs.mkdir(pending,{recursive:true});
  await fs.writeFile(path.join(pending,file),bytes);
  await fs.writeFile(path.join(pending,file+'.json'),json);
  await publishNativeReceipt(store,part.id,receiptPath,json,bytes,pending,folder);
  const response=await get(id,{feature});
  assert.equal(response.status,200);
  const {features}=await response.json();
  assert.deepEqual(features.map((n:{id:string})=>n.id),[cut.id]);
  assert.equal(features[0].directHeading,true);
  for (const selector of [{receiptPath},{currentExport:'true'}] as Record<string,string>[]) {
    const selected=await get(id,{feature,...selector});
    assert.equal(selected.status,200);
    const {native}=await selected.json();
    assert.deepEqual([native.feature,native.requestedFeature,native.receiptPath],[cut.id,feature,receiptPath]);
    assert.equal(native.occurrences[0].treeName,feature);
  }
  assert.equal((await (await get(id,{feature:'Base'})).json()).features[0].id,base.id);
  assert.equal((await (await get(id,{feature:tool.id})).json()).features[0].id,tool.id);

  for (const [reason,claim,source] of [
    ['two direct headings',{...capture,heading_ids:[tool.id,cut.id]},declared],
    ['placement owns heading',{...capture,heading_ids:[placed.id]},declared],
    ['inherited cut',{...capture,heading_ids:[tool.id]},declared],
    ['unknown captured ID',{...capture,heading_ids:[cut.id,'missing']},declared],
    ['old analysis',{...capture,analysis:3},declared],
    ['wrong declaration',capture,declared.replace('8','9')],
    ['no capture',undefined,declared],
  ] as const) {
    const revision=await publish({...manifest,design_capture:claim},false,source);
    const queries:Record<string,string>[]=[{feature},{feature,receiptPath},{feature,currentExport:'true'}];
    for (const query of queries) {
      assert.equal((await get(revision.id,query)).status,422,reason);
    }
  }
});

test('a direct cut heading cannot disambiguate two same-label sibling inputs',async t=>{
  const {get,publish}=await fixture(t);
  const graph=record(), [base,tool,cut]=graph.nodes;
  const feature='第一安装通孔';
  base.label=tool.label=cut.label=feature;
  const {id}=await publish({design_status:'captured',design_record:graph,
    design_capture:{version:1,analysis:4,parameters:['D'],heading_ids:[cut.id]}},false,'# ---- params: dimensions ----\nD = 8\n');
  const {features}=await (await get(id)).json();
  assert.deepEqual(features.filter((n:{label:string})=>n.label===feature)
    .map((n:{id:string;directHeading?:boolean})=>[n.id,n.directHeading]),
    [[base.id,undefined],[tool.id,undefined],[cut.id,true]]);
  assert.equal((await get(id,{feature})).status,422);
});

test('a verified heading cannot hide competing uses, unrelated labels or variable names',async t=>{
  const {get,publish}=await fixture(t);
  for (const reason of ['sibling','descendant','shared tool','gap','variable','tool alias','placement','exact ID']) {
    const graph=record(), [base,tool,cut,finish]=graph.nodes;
    const feature=reason==='variable' ? 'body' : reason==='tool alias' ? 'tool' : reason==='exact ID' ? base.id : '第一安装通孔';
    tool.label=cut.label=feature;
    if (reason==='descendant') finish.label=feature;
    if (reason==='sibling' || reason==='shared tool') {
      const sibling={...tool,id:'other',label:feature};
      const join={...finish,id:'joined',op:'union',inputs:[finish.id,reason==='sibling' ? sibling.id : tool.id],
        params:{},label:'Assembly'};
      if (reason==='sibling') graph.nodes.splice(2,0,sibling);
      graph.nodes.push(join);
      graph.root=join.id;
    }
    if (reason==='gap' || reason==='placement') {
      const move={...finish,id:'move',op:'translate',inputs:[tool.id],params:{x:3,y:4,z:5},label:'Offset'};
      graph.nodes.splice(2,0,move);
      cut.inputs=[base.id,move.id];
      if (reason==='placement') {
        move.label=feature;
        cut.label='Cut';
      }
    }
    const direct=reason==='placement' ? 'move' : cut.id;
    const {id}=await publish({design_status:'captured',design_record:graph,
      design_capture:{version:1,analysis:4,parameters:['D'],heading_ids:[direct]}},false,'# ---- params: dimensions ----\nD = 8\n');
    const exact=await (await get(id,{feature:direct})).json();
    assert.equal(exact.features[0].directHeading,true,reason);
    const response=await get(id,{feature});
    if (reason==='exact ID') assert.equal((await response.json()).features[0].id,base.id);
    else assert.equal(response.status,422,reason);
  }
});

test('a heading-only capture identifies its feature without a parameter or workplane', async t=>{
  const {get,publish}=await fixture(t);
  const design=record();
  const base=design.nodes[0];
  const graph={...design,root:base.id,parameters:[],nodes:[{...base,parameter_refs:{},direct_parameters:{}}]};
  const {id}=await publish({design_status:'captured',design_record:graph,
    design_capture:{version:1,analysis:4,parameters:[],heading_ids:[base.id]}},false,'# Fixed stock\n');
  assert.equal((await (await get(id)).json()).features[0].directHeading,true);
  assert.equal((await (await get(id,{feature:base.id})).json()).features[0].directHeading,true);
});

test('only verified frozen workplanes reach the model and visible Agent features', async t=>{
  const {get,publish,history,part,workspace}=await fixture(t);
  const declared='# ---- params: dimensions ----\nD = 8\n';
  const design = record();
  const [base,tool,cut] = design.nodes;
  tool.frame = {origin:[1,2,3],x_axis:[0.6,0.8,0],y_axis:[0,0,1],z_axis:[0.8,-0.6,0]};
  const workplanes = [{id:'plane:1',label:'同名',features:[base.id,cut.id]},
    {id:'plane:2',label:'同名',features:[tool.id]}];
  const capture = {version:1,analysis:4,control_analysis:2,parameters:['D'],workplanes};
  const manifest = {design_status:'captured',design_record:design,design_capture:capture};
  const {id}=await publish(manifest,false,declared);
  const releases=await history.publications(part.id);
  const publication=await frozenPublication(history,part.id,releases[0],releases);
  const {archive,formats:[source]}=publication.release;
  const reader=manifestReader(publication,workspace,source);
  const bytes=Buffer.from('step');
  const model=await modelRecord(workspace,source,bytes,archive,reader);
  assert.deepEqual(model?.observedWorkplanes,workplanes);
  assert.deepEqual(model?.design,design);
  assert.equal((await modelRecord(workspace,source,bytes,archive,name=>reader(name)))?.observedWorkplanes,undefined);
  assert.equal((await modelRecord(workspace,source,Buffer.from('other'),archive,reader))?.issue,'stale');
  assert.deepEqual((await (await get(id)).json()).observedWorkplanes,workplanes);
  const selected=await (await get(id,{feature:tool.id})).json();
  assert.deepEqual(selected.observedWorkplanes,[workplanes[1]]);
  assert.deepEqual(selected.frame,tool.frame);
  const shared=await (await get(id,{feature:base.id})).json();
  assert.deepEqual(shared.observedWorkplanes,[{...workplanes[0],features:[base.id],featureCount:2}]);
  assert.equal(shared.truncated,true);
  assert.equal(shared.omittedWorkplanes,undefined);
  const conflict=await publish({...manifest,design_capture:{...capture,workplanes:[workplanes[0],workplanes[0]]}},false,declared);
  assert.equal((await get(conflict.id)).status,422);
  for (const analysis of [undefined,1,3,'4']) {
    const old=await publish({...manifest,design_capture:{...capture,analysis}},false,declared);
    assert.equal((await (await get(old.id)).json()).observedWorkplanes,undefined);
  }
});

test('a pinned plane-only capture supplies neither slider nor stock evidence and stays within the Agent budget',async t=>{
  const {get,publish,history,part,workspace}=await fixture(t);
  const design=record();
  design.parameters=[];
  design.nodes=[{...design.nodes[0],parameter_refs:{},direct_parameters:undefined}];
  design.root=design.nodes[0].id;
  for (let i=1;i<32;i++) {
    const id='move'+i;
    design.nodes.push({id,id_source:'auto',op:'translate',inputs:[design.root],frame:design.nodes[0].frame,
      params:{x:1,y:2,z:3},parameter_refs:{}});
    design.root=id;
  }
  const workplanes=design.nodes.map((node,i)=>({id:'plane:'+(i+1),label:'面'.repeat(256),features:[node.id]}));
  const capture={version:1,analysis:4,parameters:[],workplanes,stock:{node:design.root,step:'invented'}};
  const manifest={design_record:design,design_status:'captured',design_capture:capture};
  const {id}=await publish(manifest);
  const releases=await history.publications(part.id);
  const publication=await frozenPublication(history,part.id,releases[0],releases);
  const {archive,formats:[source]}=publication.release;
  const model=await modelRecord(workspace,source,Buffer.from('step'),archive,manifestReader(publication,workspace,source));
  assert.deepEqual(model?.observedWorkplanes,workplanes);
  assert.equal(model?.observedParameters,undefined);
  assert.equal(model?.observedStock,undefined);
  const text=await (await get(id)).text();
  assert.ok(Buffer.byteLength(text)<=16*1024);
  const page=JSON.parse(text);
  assert.equal(page.truncated,true);
  assert.equal(page.omittedWorkplanes,workplanes.length-page.observedWorkplanes.length);
  assert.ok(page.observedWorkplanes.length>0 && page.observedWorkplanes.length<workplanes.length);
  assert.deepEqual((await (await get(id,{feature:design.root})).json()).observedWorkplanes,[workplanes.at(-1)]);
  const stale=await publish(manifest,false,'# ---- params: dimensions ----\nD = 8\n');
  assert.equal((await (await get(stale.id)).json()).observedWorkplanes,undefined);
  const empty=await publish({...manifest,design_capture:{...capture,workplanes:[]}});
  assert.equal((await (await get(empty.id)).json()).observedWorkplanes,undefined);
});

test('legacy grid dependencies survive without authorizing a pole or its placement',async t=>{
  const {get,publish,history,part,workspace}=await fixture(t);
  const common={id_source:'auto',frame:record().nodes[0].frame};
  const design_record={version:2,engine:'Model',root:'moved',parameters:[{name:'H',value:6},{name:'W',value:8}],nodes:[
    {...common,id:'face',op:'bezier_surface',inputs:[],params:{points:[[[0,0,3],[0,4,0]],[[8,0,0],[8,4,0]]]},
      parameter_refs:{'points.0.0.2':['H'],'points.1.0.0':['W']},direct_parameters:{'points.1.0.0':'W'},
      parameter_scales:{'points.0.0.2':{parameter:'H',op:'divide',constant:2}}},
    {...common,id:'moved',op:'translate',inputs:['face'],params:{x:6,y:0,z:0},parameter_refs:{x:['H']},direct_parameters:{x:'H'}},
  ]};
  for (const revision of [undefined,'1',1]) {
    const design_capture={version:1,analysis:4,control_analysis:2,parameters:['H','W'],surface_grid_analysis:revision};
    const release=await publish({engine:'cadflow',design_status:'captured',design_record,design_capture,
      observedSurfaceGridAnalysis:1},false,'# ---- params ----\nH = 6\nW = 8\n');
    const publication=await frozenPublication(history,part.id,release,await history.publications(part.id));
    const source='part.step',bytes=Buffer.from('step'),readPublished=manifestReader(publication,workspace,source);
    const current=revision===1;
    const result=await catpartSource({root:workspace,source,archive:release.archive,bytes,readPublished});
    assert.deepEqual(result?.referenceInputs,new Set(current ? ['H','W'] : ['W']));
    const query=await (await get(release.id,{parameter:'H'})).json();
    assert.equal(query.controlAnalysis,current ? 'recorded' : 'unknown');
    assert.deepEqual(query.parameterEvidence,{observation:current ? 'verified' : 'unknown',
      hasMapping:current,hasDependencyOnly:!current,hasUntracedUse:!current});
    assert.deepEqual(query.features.map((f:{bindings:{kind:string}[]})=>f.bindings[0].kind),
      current ? ['scaled','direct'] : ['dependency','dependency']);
    const face=await (await get(release.id,{feature:'face'})).json();
    assert.deepEqual(face.features[0].untracedParameters,current ? undefined : ['H']);
    assert.equal(face.features[0].bindings[1].kind,'direct');
    const raw=await modelRecord(workspace,source,bytes,release.archive,key=>readPublished(key));
    assert.equal(raw?.observedSurfaceGridAnalysis,undefined);
  }
});

test('a verified input may still have opaque uses and cannot imply a native driver', async t=>{
  const {get,publish}=await fixture(t);
  const declared='# ---- params: dimensions ----\nD = 8\n';
  const manifest={design_status:'captured',design_capture:{version:1,analysis:4,parameters:['D']}};
  const {id}=await publish(manifest,false,declared);
  const trace=await (await get(id,{parameter:'D'})).json();
  assert.deepEqual(trace.parameterEvidence,{observation:'verified',hasMapping:true,hasDependencyOnly:true,hasUntracedUse:false});
  assert.equal(trace.controlAnalysis,'unknown');
  const current=await publish({...manifest,design_capture:{...manifest.design_capture,control_analysis:2}},false,declared);
  assert.equal((await (await get(current.id,{parameter:'D'})).json()).controlAnalysis,'recorded');
  for (const analysis of [undefined,1,2,3,'4',true]) {
    const old=await publish({...manifest,design_capture:{...manifest.design_capture,analysis}},false,declared);
    const previous=await (await get(old.id,{parameter:'D'})).json();
    assert.deepEqual(previous.parameterEvidence,{...trace.parameterEvidence,observation:'unknown'});
    assert.deepEqual(previous.features,trace.features);
  }
});

test('design reads frozen bytes and distinguishes exact drivers, dependencies and coincident dimensions', async t => {
  const {get, publish, workspace} = await fixture(t);
  const release = await publish();
  for (const file of ['part.step', 'part.py', release.archive + '/studio-build-manifest.json'])
    await fs.writeFile(path.join(workspace, file), 'workspace replacement');
  const response = await get(release.id);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.revision, release.id);
  assert.equal(data.modelHash, hash('step'));
  assert.equal(data.truncated, false);
  assert.equal(data.parameters[0].unit_scale, 10);
  assert.deepEqual(data.features[0].bindings, [{path: 'width', kind: 'direct', parameter: 'width'},
    {path: 'depth', kind: 'dependency', parameters: ['width', 'D']}]);
  assert.deepEqual(data.features[3].bindings, []);
  assert.doesNotMatch(JSON.stringify(data), /private executable|workspace replacement|sourceHash|params"/);
  const selected = await (await get(release.id, {feature: 'tool'})).json();
  assert.ok(!('nextBindingOffset' in selected.features[0]));
  assert.deepEqual(selected.arguments, {radius:4,height:40});
  assert.deepEqual(selected.frame.z_axis,[0,0,1]);
  assert.deepEqual(selected.parameters, [{name: 'D', value: 8, unit: 'mm'}]);
  assert.deepEqual(selected.features[0].bindings, [
    {path: 'radius', kind: 'scaled', parameter: 'D', op: 'divide', constant: 2},
    {path: 'height', kind: 'affine', parameter: 'D', scale: 4, offset_mm: 8},
  ]);
  const trace = await (await get(release.id, {parameter: 'width'})).json();
  assert.deepEqual(trace.parameterEvidence,{observation:'unknown',hasMapping:true,hasDependencyOnly:true,hasUntracedUse:true});
  assert.deepEqual(trace.parameterUsage,{mappedNodes:1,dependencyOnlyNodes:1,untracedNodes:1,downstreamOnlyNodes:1});
  assert.deepEqual(trace.features.map((row:{usage:object})=>row.usage),[
    {local:['direct','dependency']},{local:['untraced']},
    {source:'name:result:cut',via:'name:result:cut',inputIndex:0,hops:1,viaOffset:1},
  ]);
  assert.equal(data.parameterUsage,undefined);
  assert.equal(selected.parameterUsage,undefined);
  // Radius and height are both mapped on the same tool. The equal fillet radius is downstream only.
  const diameter = await (await get(release.id, {parameter:'D'})).json();
  assert.deepEqual(diameter.parameterUsage,{mappedNodes:1,dependencyOnlyNodes:1,untracedNodes:0,downstreamOnlyNodes:2});
  assert.equal(data.parameterEvidence,undefined);
  assert.deepEqual(trace.features.map((n: {label: string}) => n.label), ['Base', 'Bore', 'Finish']);
  assert.deepEqual(trace.features[2].inputs, ['name:result:cut']);
  assert.equal((await get(release.id, {feature: 'Bore'})).status, 422);
  const cut = await (await get(release.id, {feature: 'name:result:cut'})).json();
  assert.deepEqual(cut.arguments, {clean:true});
  assert.deepEqual(cut.features[0].untracedParameters,['width']);
  assert.equal(cut.parameters[0].name,'width');
  assert.equal(cut.truncated, true);
  assert.equal((await get(release.id, {parameter: 'missing'})).status, 422);
  assert.equal((await get(release.id, {feature: 'Finish', parameter: 'D'})).status, 400);
});

test('engineering labels resolve exact source parameters without guessing between names, labels or duplicate uses',async t=>{
  const {get,publish}=await fixture(t);
  const graph=record();
  graph.parameters[0].label='D';
  graph.parameters[1].label='进油 & 回油孔径';
  const {id}=await publish({design_record:graph});
  const exact=await (await get(id,{parameter:'D'})).json();
  const selected=await (await get(id,{parameterLabel:'进油 & 回油孔径'})).json();
  assert.deepEqual(selected,{...exact,requestedParameterLabel:'进油 & 回油孔径'});
  assert.equal(selected.selectedParameter,'D');
  assert.equal((await (await get(id,{parameterLabel:'D'})).json()).selectedParameter,'width');
  for (const parameterLabel of ['width','孔径','进油 & 回油孔径 '])
    assert.equal((await get(id,{parameterLabel})).status,422);
  for (const field of ['parameter','feature','bindingOffset'])
    assert.equal((await get(id,{parameterLabel:'D',[field]:'D'})).status,400);
  graph.parameters[1].label='D';
  const next=await publish({design_record:graph});
  assert.equal((await get(id,{parameterLabel:'D'})).status,409);
  const duplicate=await get(next.id,{parameterLabel:'D'});
  assert.equal(duplicate.status,422);
  const unknown=await get(next.id,{parameterLabel:'进油 & 回油孔径'});
  assert.equal(unknown.status,422);
  assert.notEqual((await duplicate.json()).error,(await unknown.json()).error);
  assert.equal((await (await get(next.id,{parameter:'D'})).json()).selectedParameter,'D');
});

test('a translated or spaced caption cannot impersonate another source label',async t=>{
  const {get,publish}=await fixture(t);
  const graph=record();
  graph.parameters.push({name:'hole_diameter',value:8},{name:'drain_port',value:8,label:'drain_port'});
  for (const label of ['孔径','Hole diameter','drain port']) {
    graph.parameters[1].label=label;
    const {id}=await publish({design_record:graph});
    assert.equal((await get(id,{parameterLabel:label})).status,422);
    assert.equal((await (await get(id,{parameter:'D'})).json()).selectedParameter,'D');
  }
  graph.parameters[2].label='测压孔直径';
  graph.parameters[1].label='孔径';
  const {id}=await publish({design_record:graph});
  assert.equal((await (await get(id,{parameterLabel:'孔径'})).json()).selectedParameter,'D');
});

test('Graph finish queries expose the selected operation IDs without relabeling selector hints as measured edges',async t=>{
  const {get,publish}=await fixture(t);
  const frame=record().nodes[0].frame;
  const base={frame,id_source:'auto',parameter_refs:{}};
  const edge={start:[0,0,0],end:[0,0,10],length:10};
  const body={...base,id:'base',op:'make_box_rsolid',inputs:[],params:{width:8,height:7,depth:10,bottom_face_center:[4,3.5,0]}};
  const pick={...base,id:'choice',op:'make_select_redge',inputs:['base'],params:{target_kind:'edge',
    geo_selector:{mode:'geo_exact',kind:'edge',metadata_geo:{edge_index:5},center:[0,0,5],...edge}}};
  const finish={...base,id:'rounding',op:'make_fillet_rsolid',inputs:['base','choice'],params:{
    radius:1,edge_count:1,selected_edge_node_ids:['runtime-edge'],
    selected_edges:[{graph_id:'graph',node_id:'runtime-edge',output_slot:0,kind:'EDGE',topo_id:'t5',
      selector_hint:{kind:'edge',tags:['label-only'],...edge}}]}};
  const {id}=await publish({design_record:{version:2,engine:'GraphSession',root:finish.id,
    parameters:[],nodes:[body,pick,finish]}});
  const page=await (await get(id,{feature:finish.id})).json();
  assert.equal(page.available,true);
  assert.deepEqual(page.features[0].inputs,['base','choice']);
  assert.deepEqual(page.arguments,{radius:1,edge_count:1});
  assert.doesNotMatch(JSON.stringify(page),/selected_edges|selectedEdgeInfo|selector_hint|runtime-edge/);
});

test('only the selected feature returns measured input edges, including closed edges in source order', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), finish = design.nodes.at(-1)!;
  const selected_edges = [
    {index: 9, length: 6, center: [3, 1, 2], endpoints: [[6, 1, 2], [0, 1, 2]]},
    {index: 0, length: 4 * Math.PI, center: [0, 0, 3], endpoints: [[2, 0, 3], [2, 0, 3]]},
  ];
  finish.frame = {...finish.frame, origin: [30, 40, 50]};
  finish.params = {radius: 4, edges: [9, 0], edge_indices: null, selected_edges, privateData: [{secret: 1}]};
  const {id} = await publish({design_record: design});
  const page = await (await get(id, {feature: finish.id})).json();
  assert.deepEqual(page.frame, finish.frame);
  assert.deepEqual(page.arguments, {radius: 4, edges: [9, 0], selected_edges});
  assert.deepEqual(page.selectedEdgeInfo, {frame: 'evaluated_input_body', unit: 'mm', indexBase: 0, center: 'center_of_mass', omitted: 0});
  const unrelated: Record<string, string>[] = [{}, {parameter: 'width'}, {feature: design.nodes[0].id}];
  for (const query of unrelated)
    assert.doesNotMatch(await (await get(id, query)).text(), /selected_edges|selectedEdgeInfo|privateData/);

  delete finish.params.selected_edges;
  const legacy = await publish({design_record: design});
  assert.doesNotMatch(await (await get(legacy.id, {feature: finish.id})).text(), /selected_edges|selectedEdgeInfo/);
});

test('chamfer edge omissions include both the row cap and UTF-8 trimming without losing the dimension law', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), finish = design.nodes.at(-1)!;
  const selected_edges = Array.from({length: 20}, (_, i) => {
    const x = Math.PI + i, y = Math.sqrt(2);
    return {index: 40 - i, length: 8, center: [x, y, 4], endpoints: [[x, y, 0], [x, y, 8]]};
  });
  design.root = finish.id = 'name:edge:chamfer';
  finish.op = 'chamfer';
  finish.params = {distance: 16, edges: null, edge_indices: selected_edges.map(edge => edge.index), selected_edges};
  const {id} = await publish({design_record: design});
  const page = await (await get(id, {feature: finish.id})).json();
  assert.deepEqual(page.arguments.selected_edges, selected_edges.slice(0, 12));
  assert.equal(page.selectedEdgeInfo.omitted, 8);
  assert.equal(page.truncated, true);

  finish.label = '边'.repeat(256);
  const names = Array.from({length: 16}, (_, i) => '长'.repeat(254) + i);
  design.parameters.push(...names.map(name => ({name, value: 1, unit: 'mm'})));
  finish.parameter_refs = {distance: names};
  finish.parameter_combinations = {distance: {terms: names.map(parameter => ({parameter, scale: 1})), offset_mm: 0}};
  const crowded = await publish({design_record: design});
  const text = await (await get(crowded.id, {feature: finish.id})).text();
  assert.ok(Buffer.byteLength(text) <= 16 * 1024);
  const trimmed = JSON.parse(text), shown = trimmed.arguments.selected_edges.length;
  assert.ok(shown > 0 && shown < 12);
  assert.deepEqual(trimmed.arguments.selected_edges, selected_edges.slice(0, shown));
  assert.equal(trimmed.selectedEdgeInfo.omitted, selected_edges.length - shown);
  assert.deepEqual(trimmed.features[0].bindings, [{path: 'distance', kind: 'combination', ...finish.parameter_combinations.distance}]);
});

test('exact feature pages preserve every coordinate law in publication order and reject stale offsets', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), feature = 'name:patch:bezier_surface';
  const points = Array.from({length: 3}, (_, i) => Array.from({length: 3}, (_, j) => [8 + i, 8 + j, 8 + i * j]));
  const laws = points.flatMap((row, i) => row.flatMap((point, j) => point.map((value, k) => ({
    path: `points.${i}.${j}.${k}`, kind: 'affine', parameter: 'D', scale: 1, offset_mm: value - 8,
  }))));
  design.root = feature;
  design.nodes = [{id: feature, id_source: 'name', label: 'Patch', op: 'bezier_surface', inputs: [],
    frame: design.nodes[0].frame, params: {points}, parameter_refs: Object.fromEntries(laws.map(law => [law.path, ['D']])),
    parameter_affines: Object.fromEntries(laws.map(({path, parameter, scale, offset_mm}) => [path, {parameter, scale, offset_mm}]))}];
  const {id} = await publish({design_record: design});
  for (const start of [0, 12, 24]) {
    const response = await get(id, start ? {feature, bindingOffset: String(start)} : {feature});
    const text = await response.text();
    assert.doesNotMatch(text, /private executable|sourceHash|params"/);
    const page = JSON.parse(text), row = page.features[0];
    assert.equal(page.controlNet.source, 'points');
    assert.equal(page.controlNet.weights, 'unit');
    assert.deepEqual(page.controlNet.poles[5], {u: 1, v: 2, xyz: points[1][2]});
    assert.deepEqual(row.bindings, laws.slice(start, start + 12));
    assert.equal(row.nextBindingOffset, start === 24 ? undefined : start + 12);
    assert.equal(row.partial, true);
    assert.equal(page.truncated, true);
  }
  assert.equal((await get(id, {feature, bindingOffset: '27'})).status, 422);
  await publish({design_record: design});
  assert.equal((await get(id, {feature, bindingOffset: '12'})).status, 409);
});

test('a selected Bezier net keeps local poles, weights and their exact binding paths separate from the world frame', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), feature = 'surface';
  const frame = {origin: [4, 5, 6], x_axis: [0, 1, 0], y_axis: [-1, 0, 0], z_axis: [0, 0, 1]} satisfies DesignRecord['nodes'][number]['frame'];
  const control_points = [[[0,0,0],[0,5,4],[0,10,0]],[[8,0,0],[8,5,9],[8,10,13]]];
  const combination = {terms: [{parameter: 'width', scale: 1}, {parameter: 'D', scale: -1}], offset_mm: 1};
  design.engine = 'GraphSession';
  design.root = feature;
  design.parameters.push({name: 'w', value: 0.75});
  design.nodes = [{id: feature, id_source: 'auto', op: 'make_bezier_surface_rface', inputs: [], frame,
    params: {control_points, weights: [[1,1,1],[1,0.75,1]]},
    parameter_refs: {'control_points.0.1.2': ['D'], 'control_points.1.1.2': ['width', 'D'],
      'control_points.1.2.2': ['width', 'D'], 'weights.1.1': ['w']},
    parameter_scales: {'control_points.0.1.2': {parameter: 'D', op: 'divide', constant: 2}},
    parameter_combinations: {'control_points.1.2.2': combination}, direct_parameters: {'weights.1.1': 'w'}}];
  const {id} = await publish({design_record: design});
  assert.equal((await (await get(id)).json()).controlNet, undefined);
  const page = await (await get(id, {feature})).json(), net = page.controlNet;
  assert.equal(page.truncated, false);
  assert.deepEqual(page.frame, frame);
  assert.equal(net.frame, 'feature_local');
  assert.equal(net.unit, 'mm');
  assert.equal(net.source, 'control_points');
  assert.equal(net.indexBase, 0);
  assert.deepEqual(net.u, {count: 2, degree: 1, knots: [0,1], mults: [2,2], omittedKnots: 0});
  assert.deepEqual(net.v, {count: 3, degree: 2, knots: [0,1], mults: [3,3], omittedKnots: 0});
  assert.equal(net.weights, 'explicit');
  assert.equal(net.omittedPoles, 0);
  assert.deepEqual(net.poles[4], {u: 1, v: 1, xyz: [8,5,9], weight: 0.75});
  assert.deepEqual(page.features[0].bindings, [
    {path: 'control_points.0.1.2', kind: 'scaled', parameter: 'D', op: 'divide', constant: 2},
    {path: 'control_points.1.1.2', kind: 'dependency', parameters: ['width', 'D']},
    {path: 'control_points.1.2.2', kind: 'combination', ...combination},
    {path: 'weights.1.1', kind: 'direct', parameter: 'w'},
  ]);
  const trace = await (await get(id, {parameter: 'width'})).json();
  assert.equal(trace.controlNet, undefined);
  assert.equal(trace.features[0].id, feature);
  assert.deepEqual(trace.features[0].bindings, page.features[0].bindings.slice(1, 3));
  assert.deepEqual(trace.parameters.map((p: {name: string}) => p.name), ['width', 'D']);
  design.nodes[0].params.weights = [[1, 'private executable', 1], [1, 0.75, 1]];
  const malformed = await publish({design_record: design});
  const text = await (await get(malformed.id, {feature})).text();
  assert.doesNotMatch(text, /private executable|"weight":/);
  assert.equal(JSON.parse(text).controlNet.weights, 'invalid');
  assert.equal(JSON.parse(text).truncated, true);
});

test('B-spline features identify fixed knot-domain trims without listing vertices or adding bindings', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), feature = 'patch';
  design.engine = 'GraphSession';
  design.root = feature;
  const params = {control_points: [[[0,0,0],[0,5,0]],[[8,0,0],[8,5,4]]],
    u_degree: 1, u_knots: [-3,7], u_mults: [2,2], v_degree: 1, v_knots: [4,11], v_mults: [2,2]};
  design.nodes = [{id: feature, id_source: 'auto', op: 'make_bspline_surface_rface', frame: design.nodes[0].frame,
    inputs: [], params, parameter_refs: {'control_points.1.0.0': ['D']}, direct_parameters: {'control_points.1.0.0': 'D'}}];
  const original = await publish({design_record: design});
  const full = await (await get(original.id, {feature})).json();
  assert.equal(full.features[0].fixedUvTrim, undefined);
  assert.equal(full.truncated, false);

  const uv_outer = [[-2,5],[6,5],[5,10],[-2,9],[-2,5]];
  const uv_holes = [[[0,6],[0,7],[1,6]], [[2,6],[3,6],[2,7]]];
  const cases: [Record<string, DesignValue>, boolean, number][] = [
    [{uv_outer}, true, 0], [{uv_holes}, false, 2], [{uv_outer, uv_holes}, true, 2],
  ];
  for (const [cuts, customOuter, holeCount] of cases) {
    design.nodes[0].params = {...params, ...cuts};
    const {id} = await publish({design_record: design});
    const expected = {customOuter, holeCount};
    const overview = await (await get(id)).json();
    assert.equal(overview.available, true, overview.reason);
    assert.deepEqual(overview.features[0].fixedUvTrim, expected);
    const text = await (await get(id, {feature})).text();
    assert.doesNotMatch(text, /"uv_outer"|"uv_holes"/);
    const page = JSON.parse(text);
    assert.deepEqual(page.features[0].fixedUvTrim, expected);
    assert.deepEqual(page.features[0].bindings, full.features[0].bindings);
    assert.deepEqual(page.controlNet, full.controlNet);
    assert.equal(page.truncated, true);
  }
});

test('a large B-spline samples the current binding page and bounds paired knots and multiplicities', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), feature = 'spline';
  const control_points = Array.from({length: 22}, (_, i) => [[i,0,0], [i,1,i+8], [i,2,0]]);
  const weights = control_points.map((_, i) => [1, 1 + i / 8, 1]);
  const u_knots = Array.from({length: 21}, (_, i) => i / 20);
  const u_mults = u_knots.map(k => k === 0 || k === 1 ? 3 : 1);
  const paths = Array.from({length: 13}, (_, i) => `control_points.${i + 1}.1.2`);
  design.engine = 'GraphSession';
  design.root = feature;
  design.nodes = [{id: feature, id_source: 'auto', op: 'make_bspline_surface_rface', frame: design.nodes[0].frame, inputs: [],
    params: {control_points, weights, u_degree: 2, u_knots, u_mults, v_degree: 2, v_knots: [-2,4], v_mults: [3,3],
      tag_prefix: 'private executable'},
    parameter_refs: Object.fromEntries(paths.map(path => [path, ['D']])),
    parameter_affines: Object.fromEntries(paths.map((path, i) => [path, {parameter: 'D', scale: 1, offset_mm: i + 1}]))}];
  const {id} = await publish({design_record: design}, true);
  const first = await (await get(id, {feature})).json();
  assert.equal(first.features[0].nextBindingOffset, 12);
  assert.equal(first.controlNet.poles.length, 16);
  assert.equal(first.controlNet.omittedPoles, 50);
  const text = await (await get(id, {feature, bindingOffset: '12'})).text();
  assert.ok(Buffer.byteLength(text) <= 16 * 1024);
  assert.doesNotMatch(text, /private executable|"control_points":|"u_knots":/);
  const page = JSON.parse(text), net = page.controlNet;
  assert.equal(page.truncated, true);
  assert.deepEqual(net.u, {count: 22, degree: 2, knots: u_knots.slice(0,16), mults: u_mults.slice(0,16), omittedKnots: 5});
  assert.deepEqual(net.v, {count: 3, degree: 2, knots: [-2,4], mults: [3,3], omittedKnots: 0});
  assert.deepEqual(net.poles[0], {u: 13, v: 1, xyz: [13,1,21], weight: weights[13][1]});
  assert.equal(net.omittedPoles, 66 - net.poles.length);
  assert.deepEqual(page.features[0].bindings, [{path: paths[12], kind: 'affine', parameter: 'D', scale: 1, offset_mm: 13}]);
});

test('long parameter names leave the first bound pole and its full expression on each byte-limited page', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), feature = 'net';
  const names = Array.from({length: 16}, (_, i) => '量'.repeat(150) + i);
  design.parameters = names.map(name => ({name, value: 1, unit: 'mm'}));
  const points = Array.from({length: 7}, (_, i) => [[i,0,0], [i,1,16+i], [i,2,0]]);
  const paths = [1, 2, 3, 4, 5].map(i => `points.${i}.1.2`);
  const terms = names.map(parameter => ({parameter, scale: 1}));
  design.root = feature;
  design.nodes = [{id: feature, id_source: 'auto', op: 'bezier_surface', inputs: [], frame: design.nodes[0].frame,
    params: {points}, parameter_refs: Object.fromEntries(paths.map(path => [path, names])),
    parameter_combinations: Object.fromEntries(paths.map((path, i) => [path, {terms, offset_mm: i + 1}]))}];
  const {id} = await publish({design_record: design});
  let offset = 0;
  while (offset < paths.length) {
    const text = await (await get(id, {feature, bindingOffset: String(offset)})).text();
    assert.ok(Buffer.byteLength(text) <= 16 * 1024);
    const page = JSON.parse(text), row = page.features[0], net = page.controlNet;
    assert.equal(page.truncated, true);
    assert.deepEqual(net.poles[0], {u: offset + 1, v: 1, xyz: points[offset + 1][1]});
    assert.equal(net.omittedPoles, 21 - net.poles.length);
    assert.ok(row.bindings.length > 0 && row.bindings.length < paths.length);
    assert.deepEqual(row.bindings, paths.slice(offset, offset + row.bindings.length).map((path, i) =>
      ({path, kind: 'combination', terms, offset_mm: offset + i + 1})));
    offset += row.bindings.length;
    assert.equal(row.nextBindingOffset, offset < paths.length ? offset : undefined);
  }
});

test('binding offsets count only rows that fit the UTF-8 budget, including the cursor', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), feature = 'Patch';
  const names = Array.from({length: 8}, (_, i) => '长度'.repeat(120) + i);
  design.parameters = names.map(name => ({name, value: 1, unit: 'mm'}));
  const paths = ['points.0.0.0', 'points.0.0.1', 'points.0.1.2', 'points.1.0.2', 'points.1.1.1'];
  design.nodes = [{id: design.root, id_source: 'section', label: feature, op: 'fit_surface', inputs: [],
    frame: design.nodes[0].frame, params: {points: [[[0,0,0],[0,1,0]],[[1,0,0],[1,1,0]]]},
    parameter_refs: Object.fromEntries(paths.map(path => [path, names]))}];
  const {id} = await publish({design_record: design});
  let offset = 0;
  while (offset < paths.length) {
    const text = await (await get(id, {feature, bindingOffset: String(offset)})).text();
    assert.ok(Buffer.byteLength(text) <= 16 * 1024);
    const row = JSON.parse(text).features[0];
    assert.ok(row.bindings.length > 0 && row.bindings.length < paths.length);
    assert.deepEqual(row.bindings, paths.slice(offset, offset + row.bindings.length).map(path => ({path, kind: 'dependency', parameters: names})));
    offset += row.bindings.length;
    assert.equal(row.nextBindingOffset, offset < paths.length ? offset : undefined);
  }
});

test('a selected combination keeps all 16 terms when the last parameter description would crowd it out', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), feature = '面'.repeat(256);
  design.root = feature;
  design.parameters = Array.from({length: 16}, (_, i) => ({name: '长'.repeat(254) + i, value: 1, unit: 'mm', label: '值'.repeat(256)}));
  const names = design.parameters.map(p => p.name);
  design.nodes = [{id: feature, id_source: 'section', label: feature, op: 'box', inputs: [], frame: design.nodes[0].frame,
    params: {width: 16, height: 2, depth: 3}, parameter_refs: {width: names},
    parameter_combinations: {width: {terms: names.map(parameter => ({parameter, scale: 1})), offset_mm: 0}}}];
  const {id} = await publish({design_record: design});
  const text = await (await get(id, {feature})).text();
  assert.ok(Buffer.byteLength(text) <= 16 * 1024);
  const page = JSON.parse(text), row = page.features[0];
  assert.equal(page.truncated, true);
  assert.equal(page.parameterCount, 16);
  assert.deepEqual(page.parameters, []);
  assert.deepEqual(row.bindings, [{path: 'width', kind: 'combination', ...design.nodes[0].parameter_combinations!.width}]);
  assert.ok(!('omittedBinding' in row));
  assert.ok(!('nextBindingOffset' in row));
});

test('an oversized binding is identified by offset and the following binding remains reachable', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), base = design.nodes[0], feature = base.id;
  const names = Array.from({length: 8}, (_, i) => '长'.repeat(255) + i);
  design.parameters.push(...names.map(name => ({name, value: 1})));
  const keys = Array<string>(15).fill('层'.repeat(256));
  const nested = keys.reduceRight<DesignValue>((value, key) => ({[key]: value}), {x: 1, y: 2});
  Object.assign(base.params, nested);
  const prefix = keys.join('.');
  base.parameter_refs = {width: ['width'], [prefix + '.x']: names, depth: ['D'], [prefix + '.y']: names};
  const {id} = await publish({design_record: design});
  const first = await (await get(id, {feature})).json();
  assert.equal(first.features[0].nextBindingOffset, 1);
  const text = await (await get(id, {feature, bindingOffset: '1'})).text();
  assert.ok(Buffer.byteLength(text) <= 16 * 1024);
  const page = JSON.parse(text), row = page.features[0];
  assert.equal(page.truncated, true);
  assert.equal(row.partial, true);
  assert.deepEqual(row.bindings, []);
  assert.deepEqual(row.omittedBinding, {offset: 1, reason: 'exceeds_byte_limit'});
  assert.equal(row.nextBindingOffset, 2);
  const tail = await (await get(id, {feature, bindingOffset: String(row.nextBindingOffset)})).json();
  assert.deepEqual(tail.features[0].bindings, [{path: 'depth', kind: 'dependency', parameters: ['D']}]);
  assert.equal(tail.features[0].nextBindingOffset, 3);
  assert.ok(!('omittedBinding' in tail.features[0]));
  const last = await (await get(id, {feature, bindingOffset: '3'})).json();
  assert.deepEqual(last.features[0].omittedBinding, {offset: 3, reason: 'exceeds_byte_limit'});
  assert.ok(!('nextBindingOffset' in last.features[0]));
});

test('a feature with no bindings and an unused parameter return ordinary empty results', async t => {
  const {get, publish} = await fixture(t);
  const design = record();
  design.parameters.push({name: 'unused', value: design.parameters[0].value});
  const {id} = await publish({design_record: design});
  const empty = await (await get(id, {feature: design.root, bindingOffset: '0'})).json();
  assert.deepEqual(empty.features[0].bindings, []);
  assert.equal(empty.truncated, false);
  assert.ok(!('omittedBinding' in empty.features[0]));
  assert.ok(!('nextBindingOffset' in empty.features[0]));
  const unused = await (await get(id, {parameter: 'unused'})).json();
  assert.deepEqual(unused.features, []);
  assert.deepEqual(unused.parameterUsage,{mappedNodes:0,dependencyOnlyNodes:0,untracedNodes:0,downstreamOnlyNodes:0});
  assert.equal(unused.truncated, false);
});

test('selecting either input preserves the whole verified combination without promoting a stale formula', async t => {
  const {get, publish} = await fixture(t);
  const design = record(), base = design.nodes[0];
  const rule = {terms: [{parameter: 'width', scale: 2}, {parameter: 'D', scale: -1}], offset_mm: -4};
  base.parameter_combinations = {depth: rule};
  const release = await publish({design_record: design});
  for (const parameter of ['width', 'D']) {
    const result = await (await get(release.id, {parameter})).json();
    assert.equal(result.selectedParameter, parameter);
    assert.equal(result.parameters[0].name, parameter);
    assert.equal(result.parameters.find((p: {name: string}) => p.name === 'width').unit_scale, 10);
    assert.equal(result.parameters.length, 2);
    assert.deepEqual(result.features[0].bindings.at(-1), {path: 'depth', kind: 'combination', ...rule});
  }
  const selected = await (await get(release.id, {feature: 'Base'})).json();
  assert.deepEqual(selected.parameters, design.parameters);
  rule.offset_mm++;
  const stale = await publish({design_record: design});
  assert.equal((await (await get(stale.id)).json()).available, false);
});

test('design rejects wrong session, target, project, old publication and arbitrary paths before reading any blob', async t => {
  const {get, publish, history, part, store, project, client} = await fixture(t);
  const first = await publish(), current = await publish();
  const other = await store.createProject('unrelated');
  await bindPart(store, other.id, client, {partId: other.partId!});
  const read = t.mock.method(history, 'file');
  assert.equal((await get(current.id, {client: 'unbound'})).status, 409);
  assert.equal((await get(current.id, {partId: project.partId!})).status, 409);
  assert.equal((await get(current.id, {}, other.id)).status, 409);
  assert.equal((await get(current.id, {}, part.id)).status, 400);
  assert.equal((await get(first.id)).status, 409);
  assert.equal((await get(current.id, {source: '../another-project/part.py'})).status, 400);
  for (const bindingOffset of ['', '-1', '1.5', '2e1', ' 1', '01', '9007199254740992'])
    assert.equal((await get(current.id, {feature: 'Base', bindingOffset})).status, 400);
  assert.equal((await get(current.id, {bindingOffset: '0'})).status, 400);
  assert.equal((await get(current.id, {parameter: 'D', bindingOffset: '1'})).status, 400);
  assert.equal((await get(current.id, {feature: 'Base', bindingOffset: '1', limit: '100'})).status, 400);
  assert.equal(read.mock.callCount(), 0);
});

test('restored GraphSession design uses the original frozen record even after archive replacement', async t => {
  const {get, publish, workspace, history, part} = await fixture(t);
  const design = record();
  design.engine = 'GraphSession';
  design.root = 'name:stock:make_box_rsolid';
  design.nodes = [{id: design.root, id_source: 'name', label: 'stock', op: 'make_box_rsolid', inputs: [], frame: design.nodes[0].frame,
    params: {width: 20, height: 7, depth: 8, bottom_face_center: [0, 0, 0]},
    parameter_refs: {width: ['width'], depth: ['D']}, direct_parameters: {width: 'width', depth: 'D'}}];
  const first = await publish({design_record: design});
  const second = await publish();
  const archive = path.join(workspace, first.archive, 'studio-build-manifest.json');
  const replacement = JSON.parse(await fs.readFile(archive, 'utf8'));
  replacement.design_record = record();
  await jsonWrite(archive, replacement);
  const restored = await history.restorePublication(part.id, first.id, second.id, randomUUID());
  const again = await history.restorePublication(part.id, restored.id, restored.id, randomUUID());
  const data = await (await get(again.id, {parameter: 'width'})).json();
  assert.equal(data.revision, again.id);
  assert.deepEqual(data.features.map((node: {id: string}) => node.id), [design.root]);
  assert.deepEqual(data.parameters[0], design.parameters[0]);
  assert.deepEqual(data.features[0].bindings[0], {path: 'width', kind: 'direct', parameter: 'width'});
});

test('restoring a stale record never substitutes a later workspace manifest with matching hashes', async t => {
  const {get, publish, workspace, history, part} = await fixture(t);
  const first = await publish({sourceHash: hash('different source')});
  const second = await publish();
  const archive = path.join(workspace, first.archive, 'studio-build-manifest.json');
  const replacement = JSON.parse(await fs.readFile(archive, 'utf8'));
  await jsonWrite(archive, {...replacement, sourceHash: hash('source')});
  const restored = await history.restorePublication(part.id, first.id, second.id, randomUUID());
  assert.equal((await (await get(restored.id)).json()).available, false);
});

test('design never falls back to a different build on absent, stale or invalid metadata', async t => {
  const {get, publish} = await fixture(t);
  await publish();
  for (const change of [{design_record: undefined}, {source_sha256: hash('other')}, {source: 'unrelated.py'},
    {sourceHash: hash('old')}, {design_record: {...record(), root: 'absent'}}]) {
    const release = await publish(change);
    const result = await (await get(release.id)).json();
    assert.equal(result.available, false);
    assert.equal(result.features, undefined);
  }
});

test('parameter witnesses cross pages from one rotated tool to repeated and mirrored cuts, including hidden inputs',async t=>{
  const {get,publish}=await fixture(t);
  const {frame}=record().nodes[0];
  const nodes:DesignRecord['nodes']=[];
  function add(id:string,op:string,params:Record<string,DesignValue>,...inputs:string[]) {
    nodes.push({id,op,params,inputs,frame,id_source:'auto',label:'加工',parameter_refs:{}});
    return id;
  }
  const stock=add('stock','make_box_rsolid',{width:400,height:200,depth:20,bottom_face_center:[0,0,0]});
  const cylinder={radius:4,height:50,bottom_face_center:[10,0,-10],axis:[0,0,1]};
  const tool=add('tool','make_cylinder_rsolid',cylinder);
  Object.assign(nodes.at(-1)!,{parameter_refs:{radius:['D']},parameter_scales:{radius:{parameter:'D',op:'divide',constant:2}}});
  const rotated=add('inclined','make_rotate_rshape',{axis:[1,1,0],origin:[10,0,0],angle:0.15},tool);
  const placements=Array.from({length:32},(_,i)=>add('position'+i,'make_translate_rshape',
    {vector:[20*(i%8),20*(1+Math.floor(i/8)),0]},rotated));
  const mirror=add('opposite','make_mirror_rshape',{plane_origin:[0,0,0],plane_normal:[1,0,0]},rotated);
  const independent=Array.from({length:13},(_,i)=>add('independent'+i,'make_cylinder_rsolid',
    {...cylinder,bottom_face_center:[-10-i*12,-40,-10]}));
  const first=add('first','make_cut_rsolid',{tool_count:1},stock,rotated);
  const repeated=add('repeated','make_cut_rsolid',{tool_count:placements.length},first,...placements);
  const opposite=add('oppositeCut','make_cut_rsolid',{tool_count:13},repeated,...independent.slice(0,12),mirror);
  const root=add('finish','make_cut_rsolid',{tool_count:1},opposite,independent[12]);
  const design_record={version:2,engine:'GraphSession',root,nodes,parameters:[{name:'D',label:'刀具直径',value:8,unit:'mm'}]};
  const {id}=await publish({design_record});
  const rows=[];
  let offset=0;
  do {
    const response=await get(id,{parameterLabel:'刀具直径',featureOffset:String(offset)});
    assert.equal(response.status,200);
    const text=await response.text();
    assert.ok(Buffer.byteLength(text)<=16*1024);
    const page=JSON.parse(text);
    assert.deepEqual([page.revision,page.modelHash,page.selectedParameter,page.requestedParameterLabel,page.featureOffset],
      [id,hash('step'),'D','刀具直径',offset]);
    assert.ok(page.features.length>0 && page.features.length<=32);
    assert.equal(page.localUseCount,1);
    assert.equal(page.parameterUsage.downstreamOnlyNodes,38);
    rows.push(...page.features);
    offset=page.nextFeatureOffset;
    if (offset!==undefined) assert.equal(offset,rows.length);
  } while (offset!==undefined);
  assert.equal(rows.length,39);
  assert.deepEqual(rows[0].usage,{local:['derived']});
  for (const row of rows.slice(1)) {
    const {source,via,viaOffset,inputIndex}=row.usage;
    assert.equal(source,tool);
    assert.equal(rows[viaOffset].id,via);
    assert.equal(nodes.find(n=>n.id===row.id)!.inputs[inputIndex],via);
  }
  const byId=new Map(rows.map(row=>[row.id,row]));
  assert.deepEqual(byId.get(first).usage.path,[tool,rotated,first]);
  assert.deepEqual(byId.get(repeated).usage.path,[tool,rotated,placements[0],repeated]);
  const cut=byId.get(opposite);
  assert.equal(cut.partial,true);
  assert.equal(cut.inputs.includes(mirror),false);
  assert.deepEqual(cut.usage,{source:tool,via:mirror,viaOffset:34,inputIndex:13,hops:3,path:[tool,rotated,mirror,opposite]});
  assert.deepEqual(byId.get(root).usage.path,[tool,rotated,mirror,opposite,root]);
  const follow=await (await get(id,{parameterLabel:'刀具直径',featureOffset:String(cut.usage.viaOffset)})).json();
  assert.equal(follow.features[0].id,mirror);
  assert.deepEqual(follow.features[0].usage.path,[tool,rotated,mirror]);
  assert.equal(follow.nextFeatureOffset,undefined);
  assert.equal(follow.truncated,true); // hidden inputs in the final page
  const tail=await (await get(id,{parameterLabel:'刀具直径',featureOffset:String(rows.length-1)})).json();
  assert.equal(tail.nextFeatureOffset,undefined);
  assert.equal(tail.truncated,false);
});

test('oversized full paths keep a traversable predecessor without exceeding the design budget',async t=>{
  const {get,publish}=await fixture(t);
  const design=record();
  for (let i=0;i<26;i++) {
    const id='移动'.repeat(120)+i;
    design.nodes.push({id,id_source:'auto',op:'translate',params:{x:1,y:1,z:1},frame:design.nodes[0].frame,
      inputs:[design.root],parameter_refs:{}});
    design.root=id;
  }
  const {id}=await publish({design_record:design});
  const last=await (await get(id,{parameter:'D',featureOffset:String(design.nodes.length-1)})).text();
  assert.ok(Buffer.byteLength(last)<=16*1024);
  const {usage}=JSON.parse(last).features[0];
  assert.deepEqual(usage,{source:'name:tool:cylinder',via:design.nodes.at(-2)!.id,viaOffset:design.nodes.length-2,inputIndex:0,hops:28});
  const previous=await (await get(id,{parameter:'D',featureOffset:String(usage.viaOffset)})).json();
  assert.equal(previous.features[0].id,usage.via);
  assert.equal(previous.features[0].usage.hops,usage.hops-1);
});

test('notebook design response is bounded in UTF-8 and a named selection can retrieve an omitted feature', async t => {
  const {get, publish} = await fixture(t);
  const design = record();
  const extra = Array.from({length: 7}, (_, i) => 'offset' + i);
  design.parameters.push(...extra.map(name => ({name, value: 1, unit: 'mm'})));
  design.parameters.find(p=>p.name==='offset5')!.label='导轨调距';
  design.nodes[0].parameter_refs.depth.push(...extra);
  for (let i = 0; i < 60; i++) {
    const id = 'name:move' + i + ':translate';
    design.nodes.push({id, id_source: 'name', label: '装配定位'.repeat(55) + i, op: 'translate', inputs: [design.root],
      params: {x: 1, y: 2, z: 3}, frame: design.nodes[0].frame, parameter_refs: {x:['offset5']}, direct_parameters:{x:'offset5'}});
    design.root = id;
  }
  design.nodes[30].untraced_parameters=['offset6'];
  const {id} = await publish({design_record: design}, true);
  const text = await (await get(id)).text();
  assert.ok(Buffer.byteLength(text) <= 16 * 1024);
  const result = JSON.parse(text);
  assert.equal(result.truncated, true);
  assert.equal(result.featureCount, 64);
  assert.equal(result.features.at(-1).id,design.root);
  assert.ok(result.features.length < 32);
  const trace = await (await get(id, {parameter: 'offset6'})).json();
  assert.equal(trace.localUseCount,2);
  assert.equal(trace.features[1].id,design.nodes[30].id);
  assert.deepEqual(trace.parameterEvidence,{observation:'unknown',hasMapping:false,hasDependencyOnly:true,hasUntracedUse:true});
  assert.deepEqual(trace.parameterUsage,{mappedNodes:0,dependencyOnlyNodes:1,untracedNodes:1,downstreamOnlyNodes:61});
  assert.ok(trace.features[0].bindings[0].parameters.includes('offset6'));
  assert.equal(trace.features[0].partial, true);
  const loop = await (await get(id, {parameter:'offset5'})).json();
  assert.equal(loop.truncated,true);
  assert.deepEqual(loop.parameterUsage,{mappedNodes:60,dependencyOnlyNodes:1,untracedNodes:0,downstreamOnlyNodes:2});
  assert.equal(loop.localUseCount,61);
  const seen:string[]=[];
  let page=loop;
  while (true) {
    assert.equal(page.featureOffset,seen.length);
    seen.push(...page.features.map((node:DesignRecord['nodes'][number])=>node.id));
    if (page.nextFeatureOffset===undefined) break;
    assert.equal(page.nextFeatureOffset,seen.length);
    const bytes=await (await get(id,{parameterLabel:'导轨调距',featureOffset:String(seen.length)})).text();
    assert.ok(Buffer.byteLength(bytes)<=16*1024);
    page=JSON.parse(bytes);
    assert.equal(page.selectedParameter,'offset5');
    assert.deepEqual(page.parameterUsage,loop.parameterUsage);
  }
  assert.deepEqual(seen,[design.nodes[0],...design.nodes.slice(4),...design.nodes.slice(2,4)].map(n=>n.id));
  assert.equal(page.truncated,false);
  assert.equal((await get(id,{parameter:'offset5',featureOffset:String(seen.length)})).status,422);
  for (const featureOffset of ['-1','01','3.5','9007199254740992'])
    assert.equal((await get(id,{parameter:'offset5',featureOffset})).status,400);
  assert.equal((await get(id,{feature:design.root,featureOffset:'0'})).status,400);
  assert.equal((await get(id,{parameter:'offset5',featureOffset:'1',receiptPath:'x'})).status,400);
  const focused = await (await get(id, {feature: design.root})).json();
  assert.equal(focused.features[0].id, design.root);
  assert.equal(focused.truncated, false);
});
