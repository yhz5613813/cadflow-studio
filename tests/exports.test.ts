import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createApp } from '../server/app.js';
import { Events } from '../server/events.js';
import { exportRoutes } from '../server/exports.js';
import { History } from '../server/history.js';
import { isNativeBoundaryVerification, isNativeSamplingTolerance } from '../shared/types.js';
import { Store, jsonWrite, scanArtifacts } from '../server/storage.js';

async function tempRoot() { const base = path.resolve('.studio/test-runs'); await fs.mkdir(base, { recursive: true }); return fs.mkdtemp(path.join(base, 'exports-')); }
async function listen(app: express.Express) {
  const server = createServer(app); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
const post = async (base: string, format: string, name: string, body: Uint8Array | string) => {
  const r = await fetch(`${base}/exports?format=${format}&name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: body as BodyInit });
  return { status: r.status, body: await r.json() };
};
const glb = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(20)]);

test('provider menu selections stay bound to the STEP, publication and design record until save', async t => {
  const root = await tempRoot(), store = new Store(root);
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await store.init();
  const {id,partId} = await store.createProject('provider'), workspace = store.workspace(id);
  const history = new History(store), app = express();
  app.use(express.json());
  exportRoutes(app,store,history,async (_id,fn)=>fn(),new Events());
  app.use((e:any,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(e.status || 500).send(e.message));
  const provider = 'fixture', folder = path.join(root,'native-plugins',provider);
  await fs.mkdir(path.join(folder,'client'),{recursive:true});
  await fs.writeFile(path.join(folder,'provider.json'),JSON.stringify({apiVersion:1,id:provider,version:'1',entry:'provider.ts',settings:'client/settings.json',format:'CATPart',resources:[]}));
  for (const file of ['client/settings.json','config.json']) await fs.writeFile(path.join(folder,file),'{}');
  await fs.writeFile(path.join(folder,'provider.ts'),`
    import { promises as fs } from 'node:fs';
    export function createProvider(host) {
      return {
        async actions(input) {
          await host.modelRecord(input.root,input.source,input.bytes,input.archive,input.readPublished);
          return {offers:[{id:'convert',source:true},{id:'standalone',source:false},{id:'missing',source:true},{id:'legacy',source:true},{id:'bores',source:true},
            {id:'reference-frames',source:true},{id:'record-frames',source:true}],warnings:[]};
        },
        async exportModel(action,input,parameters) {
          if (input?.reportBoundaryVerification || input?.reportSamplingTolerance) throw new Error('Unexpected CATIA reporter');
          if (!input) return Buffer.from(action);
          await fs.appendFile(input.root+'/calls',action);
          if (parameters.edit) await fs.writeFile(input.root+'/'+parameters.edit,'changed');
          if (input.resolveComponent) {
            if (input.reportMethod || input.reportLinks || input.reportBores || input.reportHistory || input.reportFrames) throw new Error('Unexpected assembly reporter');
            const leaf = await input.resolveComponent(JSON.parse(input.bytes).components[0].children[0]);
            if (leaf.readPublished) return leaf.readPublished(leaf.archive+'/studio-build-manifest.json');
            return leaf.bytes;
          }
          if (action==='convert') input.reportLinks({linked:[{name:'Width',root:'WidthRoot',path:input.root}],unbound:['Radius'],archive:input.archive});
          if (action==='missing') input.reportLinks({linked:[],unbound:['Depth']});
          if (action==='reference-frames') input.reportMethod(parameters.selected);
          if (action==='reference-frames') input.reportFrames([{prefix:'Frame 01',groupName:'Frame 01',referenceOnly:true,
            dimensions:{width:'F01_Width',depth:'F01_Depth',height:'F01_Height'}}]);
          if (action==='record-frames') input.reportFrames([{prefix:'Frame 01',groupName:'Frame 01 A B',referenceOnly:true,
            workplaneId:'plane:1',workplaneLabel:'A / B',multipleSources:true,mergedPlacements:true}],
            [{workplaneId:'plane:2',workplaneLabel:'A / B'}]);
          if (action==='bores') input.reportBores([{bodyName:'Body',treeName:'Hole',positionSketch:'Position',startPlane:'Plane',
            diameterMm:9,fixedDepthMm:5,localSegment:true,sketchCenterMm:[12,8],sketchInPart:{originMm:[0,0,-1],x:[1,0,0],y:[0,1,0]}}]);
          return input.bytes;
        }
      };
    }`);
  const server = await listen(app);
  t.after(()=>server.close());
  const url = server.url+'/api/projects/'+id+'/native-export', source = 'part.step';
  const menu = async (file=source)=>(await (await fetch(url+'/actions?path='+encodeURIComponent(file))).json()).offers;
  const send = (offer:{id:string;token?:string},file?:string,edit?:string,selected?:string)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({provider,action:offer.id,path:file,token:offer.token,parameters:{edit,selected}})});
  const archive = 'builds/01234567-abcd-9876-6543-0123456789ab', manifest = archive+'/studio-build-manifest.json';
  const bytes = Buffer.from('same shape'), source_sha256 = createHash('sha256').update(bytes).digest('hex');
  await fs.mkdir(path.join(workspace,archive),{recursive:true});
  const record = (revision:string)=>fs.writeFile(path.join(workspace,manifest),JSON.stringify({source_sha256,revision}));
  const publish = (requestId:string,base:string|null)=>history.publish(id,{requestId,archive,primarySource:'model.py',sources:['model.py']},new Map([[source,bytes]]),base);
  await fs.writeFile(path.join(workspace,'model.py'),'model');
  await record('A');
  const a = await publish('A',null);
  const [old] = await menu();
  await record('B');
  const b = await publish('B',a.id);
  assert.equal((await send(old,source)).status,409);
  const [current,standalone] = await menu();
  assert.equal(current.format,'CATPart');
  assert.equal(standalone.format,'CATPart');
  await fs.writeFile(path.join(workspace,source),'edited');
  assert.equal((await send(current,source)).status,409);
  await fs.writeFile(path.join(workspace,source),bytes);
  const draft = archive+'/draft.step';
  await fs.writeFile(path.join(workspace,draft),bytes);
  const [live] = await menu(draft);
  await record('C');
  assert.equal((await send(live,draft)).status,409);
  await assert.rejects(fs.stat(path.join(workspace,'calls')),{code:'ENOENT'});
  assert.equal((await send(current,source,source)).status,409);
  await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
  await fs.writeFile(path.join(workspace,source),bytes);
  const converted = await send(current,source);
  assert.equal(converted.status,201);
  const saved = await converted.json(), parameterLinks = {linked:[{name:'Width',root:'WidthRoot'}],unbound:['Radius']};
  const receipt = async (file:string)=>JSON.parse(await fs.readFile(path.join(workspace,file+'.json'),'utf8'));
  const files = (file:string)=>fs.readdir(path.dirname(path.join(workspace,file)));
  assert.deepEqual(saved.parameterLinks,parameterLinks);
  assert.deepEqual(await fs.readFile(path.join(workspace,saved.path)),bytes);
  assert.deepEqual(await receipt(saved.path),{version:1,file:saved.name,provider,action:'convert',source,revision:b.id,sourceSha256:source_sha256,parameterLinks});
  const [,,missing,legacy,bores,frames,recorded] = await menu(draft);
  const custom = await (await send(frames,draft)).json();
  assert.equal(custom.parameterLinks,undefined);
  assert.deepEqual(custom.referenceFrames,[{prefix:'Frame 01',groupName:'Frame 01',referenceOnly:true,
    dimensions:{width:'F01_Width',depth:'F01_Depth',height:'F01_Height'}}]);
  assert.deepEqual(await receipt(custom.path),{version:1,file:custom.name,provider,action:'reference-frames',source:draft,
    sourceSha256:source_sha256,referenceFrames:custom.referenceFrames});
  for (const selected of ['control-net','surface-native','future-method','invalid/method']) {
    const result=await (await send(frames,draft,undefined,selected)).json();
    const report=await receipt(result.path);
    assert.equal(report.action,'reference-frames');
    assert.equal(result.method,selected==='invalid/method' ? undefined : selected);
    assert.equal(report.method,result.method);
    assert.deepEqual(report.referenceFrames,custom.referenceFrames);
  }
  const named=await (await send(recorded,draft)).json();
  assert.deepEqual(named.unrepresentedWorkplanes,[{workplaneId:'plane:2',workplaneLabel:'A / B'}]);
  assert.deepEqual(named.referenceFrames,[{prefix:'Frame 01',groupName:'Frame 01 A B',referenceOnly:true,
    workplaneId:'plane:1',workplaneLabel:'A / B',multipleSources:true,mergedPlacements:true}]);
  assert.deepEqual(await receipt(named.path),{version:1,file:named.name,provider,action:'record-frames',source:draft,
    sourceSha256:source_sha256,referenceFrames:named.referenceFrames,unrepresentedWorkplanes:named.unrepresentedWorkplanes});
  const indexed = await (await send(bores,draft)).json();
  assert.equal(indexed.parameterLinks,undefined);
  assert.equal(indexed.reconstructedBores[0].localSegment,true);
  assert.equal(indexed.reconstructedBores[0].fixedDepthMm,5);
  assert.deepEqual(await receipt(indexed.path),{version:1,file:indexed.name,provider,action:'bores',source:draft,
    sourceSha256:source_sha256,reconstructedBores:indexed.reconstructedBores});
  const unbound = await (await send(missing,draft)).json();
  assert.deepEqual(await receipt(unbound.path),{version:1,file:unbound.name,provider,action:'missing',source:draft,
    sourceSha256:source_sha256,parameterLinks:{linked:[],unbound:['Depth']}});
  const silent = await (await send(legacy,draft)).json();
  assert.deepEqual(await files(silent.path),[silent.name]);
  assert.equal(standalone.token,undefined);
  const independent = await send(standalone);
  assert.equal(independent.status,201);
  const standaloneResult = await independent.json();
  assert.equal(standaloneResult.parameterLinks,undefined);
  assert.deepEqual(await files(standaloneResult.path),[standaloneResult.name]);
  assert.equal((await send({id:'convert'},source)).status,409);

  const assembly = 'assembly.json', pose = {position:[0,0,0],rotation:[0,0,0]};
  const saveAssembly = (pin={})=>fs.writeFile(path.join(workspace,assembly),JSON.stringify({version:2,components:[
    {id:'group',...pose,children:[{id:'leaf',part:'default',path:source,...pose,...pin}]},
  ]}));
  await saveAssembly();
  const [group] = await menu(assembly);
  await record('D');
  assert.equal((await send(group,assembly)).status,409);
  const [latest] = await menu(assembly);
  assert.equal((await send(latest,assembly,source)).status,409);
  await fs.writeFile(path.join(workspace,source),bytes);
  const restored = await history.restorePublication(id,a.id,b.id,'restore');
  await saveAssembly({partId,revision:restored.id});
  assert.equal((await send(latest,assembly)).status,409);
  const [pinned] = await menu(assembly);
  await fs.writeFile(path.join(workspace,source),'workspace edit');
  const response = await send(pinned,assembly);
  assert.equal(response.status,201);
  const groupResult = await response.json();
  assert.deepEqual(await files(groupResult.path),[groupResult.name]);
  assert.equal(JSON.parse(await fs.readFile(path.join(workspace,groupResult.path),'utf8')).revision,'A');
});

test('single CATPart persists sampling limits and native boundary verification independently of links', async t => {
  const root=await tempRoot(), store=new Store(root), app=express();
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  await store.init();
  const {id}=await store.createProject('boundary'), workspace=store.workspace(id);
  const source='part.step', provider='coserve-catia', folder=path.join(root,'native-plugins',provider);
  await fs.writeFile(path.join(workspace,source),'original');
  await fs.mkdir(path.join(folder,'client'),{recursive:true});
  await fs.writeFile(path.join(folder,'provider.json'),JSON.stringify({apiVersion:1,id:provider,version:'1',entry:'provider.ts',settings:'client/settings.json',format:'CATPart',resources:[]}));
  for (const file of ['client/settings.json','config.json']) await fs.writeFile(path.join(folder,file),'{}');
  await fs.writeFile(path.join(folder,'provider.ts'),`
    export function createProvider() {
      return {
        async actions() { return {offers:[{id:'convert',source:true}],warnings:[]}; },
        async exportModel(action,input,{reports,limits=[],proofFirst}) {
          if (action==='standalone' && input===undefined) return Buffer.from('standalone');
          if (proofFirst) input.reportBoundaryVerification(reports.shift());
          for (const limit of limits) input.reportSamplingTolerance(limit);
          for (const report of reports) input.reportBoundaryVerification(report);
          return input.bytes;
        }
      };
    }`);
  app.use(express.json());
  exportRoutes(app,store,new History(store),async (_id,fn)=>fn(),new Events());
  app.use((e:Error & {status?:number},_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(e.status || 500).send(e.message));
  const server=await listen(app);
  t.after(()=>server.close());
  const url=server.url+'/api/projects/'+id+'/native-export';
  const {offers:[{token}]}=await (await fetch(url+'/actions?path='+source)).json();
  const send=(...reports:unknown[])=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({provider,action:'convert',path:source,token,parameters:{reports}})});
  const proof={route:'native-intersections',rawStep:'failed',toleranceMm:0.0001,curveCount:2,sampleCount:17,nativeToSourceMm:0,sourceToNativeMm:0.0001};
  for (const delta of [{route:'repaired'},{rawStep:'passed'},{toleranceMm:0.001},{curveCount:0},{curveCount:1.5},
    {sampleCount:0},{sampleCount:1.5},{sampleCount:undefined},{nativeToSourceMm:-1},{sourceToNativeMm:0.00010001},{extra:true}])
    assert.equal((await send({...proof,...delta})).status,502);
  for (const distance of [NaN,Infinity,-Infinity]) assert.ok(!isNativeBoundaryVerification({...proof,nativeToSourceMm:distance}));
  assert.equal((await send(proof,proof)).status,502);
  const sample=(limits:unknown[],reports:unknown[]=[],proofFirst=false)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({provider,action:'convert',path:source,token,parameters:{reports,limits,proofFirst}})});
  const strict={boundaryMm:0.0001,interiorMm:0.0001};
  const custom={boundaryMm:0.001,interiorMm:0.00005};
  for (const key of ['boundaryMm','interiorMm']) {
    for (const value of [0,-1,0.00101,undefined,null,'0.0001'])
      assert.equal((await sample([{...strict,[key]:value}])).status,502);
    for (const value of [Infinity,-Infinity,NaN]) assert.ok(!isNativeSamplingTolerance({...strict,[key]:value}));
    for (const first of [false,true])
      assert.equal((await sample([{...strict,[key]:0.0002}],[proof],first)).status,502);
  }
  for (const limits of [[strict,strict],[null],[[]],[{...strict,extra:1}]])
    assert.equal((await sample(limits)).status,502);
  await assert.rejects(fs.stat(path.join(workspace,'exports/CATPart')),{code:'ENOENT'});
  const sampled=await (await sample([custom])).json();
  assert.deepEqual(sampled.samplingTolerance,custom);
  const samplingReceipt=JSON.parse(await fs.readFile(path.join(workspace,sampled.path+'.json'),'utf8'));
  assert.deepEqual(samplingReceipt.samplingTolerance,custom);
  assert.ok(!Object.hasOwn(samplingReceipt,'boundaryVerification'));
  const combined=await (await sample([strict],[proof],true)).json();
  assert.deepEqual(combined.samplingTolerance,strict);
  assert.deepEqual(combined.boundaryVerification,proof);
  const result=await (await send(proof)).json();
  assert.ok(!Object.hasOwn(result,'samplingTolerance'));
  assert.deepEqual(result.boundaryVerification,proof);
  const receipt=JSON.parse(await fs.readFile(path.join(workspace,result.path+'.json'),'utf8'));
  assert.deepEqual(receipt.boundaryVerification,proof);
  assert.equal(receipt.method,undefined);
  assert.equal(receipt.parameterLinks,undefined);
  const legacy=await (await send()).json();
  assert.ok(!Object.hasOwn(legacy,'boundaryVerification'));
  assert.deepEqual(await fs.readdir(path.dirname(path.join(workspace,legacy.path))),[legacy.name]);
  const standalone=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({provider,action:'standalone',parameters:{samplingTolerance:custom}})});
  assert.equal(standalone.status,201);
  assert.ok(!Object.hasOwn(await standalone.json(),'samplingTolerance'));
});

test('native exports reject unrelated paths and unsupported requests before invoking a CAD application', async () => {
  const root = await tempRoot(), {app,store} = await createApp(path.join(root,'data'));
  const project = await store.createProject('工作树'), server = await listen(app);
  const url = `${server.url}/api/projects/${project.id}/native-export`;
  const send = (file:string,format:string) => fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path:file,format})});
  try {
    assert.equal((await send('../other.step','FCStd')).status,400);
    assert.equal((await send('source.py','FCStd')).status,400);
    assert.equal((await send('model.step','exe')).status,400);
    assert.equal((await send('model.step','experimental-catpart')).status,400);
    assert.equal((await fetch(url+'?path=../other.step')).status,400);
    if (process.platform !== 'win32') {
      await fs.writeFile(path.join(store.workspace(project.id),'test.step'),'ISO-10303-21;');
      assert.deepEqual(await (await fetch(url+'?path=test.step')).json(),{freecad:false});
      assert.equal((await send('test.step','CATPart')).status,400);
    }
  } finally { await server.close(); await fs.rm(root,{recursive:true,force:true}); }
});

test('lab CATPart binds the original STEP and manifest, isolates the writer and saves only a verified result', {skip:process.platform==='win32'}, async t => {
  const root = await tempRoot(), checkout = path.join(root,'checkout'), python = path.join(root,'python');
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  execFileSync('/usr/bin/git',['init','-q',checkout]);
  const prior = {...process.env};
  for (const [name,value] of Object.entries({STUDIO_CATPART_PYTHON:python,STUDIO_CATPART_CHECKOUT:checkout})) {
    process.env[name] = value;
    t.after(()=>{ if (prior[name] === undefined) delete process.env[name]; else process.env[name] = prior[name]; });
  }
  const {app,store,history} = await createApp(path.join(root,'data'));
  const project = await store.createProject('lab'), workspace = store.workspace(project.id);
  const server = await listen(app);
  t.after(()=>server.close());
  const url = server.url+'/api/projects/'+project.id+'/native-export';
  const folder = 'builds/01234567-abcd-9876-6543-0123456789ab', source = folder+'/part.step';
  await fs.mkdir(path.join(workspace,folder),{recursive:true});
  const sha = createHash('sha256').update('step fixture').digest('hex');
  const frame = {origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const design_record = {version:2,engine:'Model',root:'blank',parameters:[{name:'W',value:20},{name:'T',value:7}],
    nodes:[{id:'blank',id_source:'auto',op:'box',frame,inputs:[],params:{width:20,depth:11,height:7},
      parameter_refs:{width:['W']},direct_parameters:{width:'W'},untraced_parameters:['T']}]};
  const manifest = path.join(workspace,folder,'studio-build-manifest.json');
  const publish = (revision:string)=>fs.writeFile(manifest,JSON.stringify({source_sha256:sha,design_record,design_status:'captured',revision}));
  const inspect = async (file=source)=>(await fetch(url+'?path='+file)).json();
  const status = async ()=>(await inspect()).experimentalCatpart;
  const send = (token:string)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({path:source,format:'experimental-catpart',token,python:'/untrusted',checkout:workspace})});
  await fs.writeFile(path.join(workspace,source),'step fixture');
  assert.equal(await status(),undefined);
  const claim={version:1,analysis:4,parameters:['W','T']};
  await jsonWrite(manifest,{source_sha256:sha,design_record,design_status:'captured',design_capture:{...claim,control_analysis:2}});
  assert.equal((await inspect()).catpartLinksWithheld,true,'unpublished claims cannot verify links');
  await publish('old');
  assert.ok(!Object.hasOwn(await inspect(),'catpartLinksWithheld'),'explicit graph without a claim');
  const old = await status();
  assert.match(old,/^[0-9a-f]{64}$/);
  await publish('new');
  assert.equal((await send(old)).status,409);
  const token = await status();
  await fs.writeFile(path.join(workspace,source),'changed');
  assert.equal(await status(),undefined);
  assert.equal((await send(token)).status,409);
  await fs.writeFile(path.join(workspace,source),'step fixture');
  // Simulate the operator's subprocess, without installing OCCT or shipping a writer checkout.
  const verificationStages={generated:true,opened:false,parameterUpdated:false,reopened:false,geometryCompared:false};
  const report={source_sha256:sha,format_release:'R21',cross_version_verified:false,catia_verified:false,
    verification_stages:verificationStages};
  const stub = (method:string)=>fs.writeFile(python,`#!/bin/sh
set -eu
test "$1" = -I && test "$2" = -B || exit 1
test "$8" = checkout || exit 1
shift 8
test "$1" = --catre && test "$3" = --link-parameters || exit 1
test "$(cat source.step)" = 'step fixture'
grep -q '"revision":"new"' manifest.json
printf 'fixture' > result.CATPart
echo '${JSON.stringify({...report,input_verification:{method},operations:['Pad'],parameter_linkage:'partial',
    parameter_links:{native_constraints:true,linkage:'partial',parameters_mm:{W:20},unavailable:{T:'untraced source dependency'},
      limits_enforced_in_catia:false,semantic_limits:[{kind:'through',conditional_reach_parameters:['W'],parameter_intervals:{W:{upper:25}}}]}})}'
`,{mode:0o700});
  await stub('analytic-only');
  assert.equal((await send(token)).status,503);
  await assert.rejects(fs.stat(path.join(workspace,'exports/CATPart')),{code:'ENOENT'});
  await stub('occt');
  const response = await send(token), result = await response.json();
  assert.equal(response.status,201,JSON.stringify(result));
  assert.match(result.path,/^exports\/CATPart\/\d+\/part\.experimental\.CATPart$/);
  assert.equal(result.linkage,'partial');
  assert.deepEqual(result.unavailable,{T:'untraced source dependency'});
  const receipt = JSON.parse(await fs.readFile(path.join(workspace,result.path+'.json'),'utf8'));
  assert.equal(receipt.file,result.name);
  assert.equal(receipt.sourceSha256,sha);
  assert.equal(receipt.source,source);
  assert.equal(receipt.catiaVerified,false);
  assert.deepEqual(receipt.verificationStages,verificationStages);
  assert.equal(receipt.linkage,'partial');
  assert.equal(receipt.limitsEnforcedInCatia,false);
  assert.deepEqual(result.conditionalReachParameters,['W']);
  assert.equal(receipt.semanticLimits[0].parameter_intervals.W.upper,25);
  assert.deepEqual(receipt.semanticLimits,result.semanticLimits);
  assert.deepEqual(receipt.unavailable,result.unavailable);
  assert.equal(await fs.readFile(path.join(workspace,result.path),'utf8'),'fixture');
  const face={id:'blank',id_source:'auto',frame,inputs:[],op:'bezier_surface',parameter_refs:{},
    params:{points:[[[0,0,0],[0,1,0]],[[1,0,0],[1,1,0.25]]]}};
  await fs.writeFile(manifest,JSON.stringify({engine:'cadflow',source_sha256:sha,geometry_kind:'surface',
    design_status:'captured',design_record:{...design_record,parameters:[],nodes:[face]}}));
  const sheet = await (await fetch(url+'?path='+source)).json();
  assert.equal(sheet.catpartKind,'surface');
  assert.ok(!Object.hasOwn(sheet,'catpartLinksWithheld'));
  assert.equal(sheet.catpartConfigured,true);
  const writeSheet = (referenceSkeleton:unknown)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({path:source,format:'experimental-catpart',token:sheet.experimentalCatpart,referenceSkeleton})});
  assert.equal((await send(token)).status,409);
  assert.equal((await writeSheet('no')).status,400);
  // A solid result with the same STEP digest is not evidence for a sheet.
  assert.equal((await writeSheet(true)).status,503);
  await fs.writeFile(python,`#!/bin/sh
set -eu
test "$8" = checkout || exit 1
shift 8
test "$1" = --catre && test "$3" = --shape-kind && test "$4" = surface && test "$5" = --reference-skeleton || exit 1
printf 'sheet' > result.CATPart
echo '${JSON.stringify({...report,input_verification:{method:'occt',faces:1},shape_kind:'surface',sheet_kind:'experimental_spline',
    sheets:1,solids:0,sheet_parametric:false,sheet_follows_datums:false,live_geometry:false,parameter_linkage:'none',
    reference_skeleton:true,edit_scope:'reference-poles-only',reference_issue:'unsupported',geometry_release:'2022Fall@3DExperience',
    historical_evidence:{scope:'offline-spline-samples',installation:'B33',version:'V5-6R2023 SP4',referenceEditsDriveSurface:false}})}'
`,{mode:0o700});
  const surfaceResponse=await writeSheet(true), surface=await surfaceResponse.json();
  assert.equal(surfaceResponse.status,201,JSON.stringify(surface));
  assert.equal(surface.catpartKind,'surface');
  assert.equal(surface.editScope,'reference-poles-only');
  assert.equal(surface.referenceIssue,'unsupported');
  assert.equal(surface.referenceSkeleton,true);
  assert.equal(surface.liveGeometry,false);
  const proof=JSON.parse(await fs.readFile(path.join(workspace,surface.path+'.json'),'utf8'));
  assert.equal(proof.catiaVerified,false);
  assert.deepEqual(proof.verificationStages,verificationStages);
  assert.equal(proof.sheetKind,'experimental_spline');
  assert.equal(proof.skeletonDrivesSolid,false);
  assert.equal((await (await fetch(url+'?path='+source)).json()).referenceSkeleton,
    prior.STUDIO_CATPART_REFERENCE_SKELETON==='1','one export never changes the default');
  await publish('new');
  await fs.writeFile(path.join(checkout,'shadow.py'),'');
  assert.equal((await send(token)).status,503);

  const script='# ---- params ----\nW = 20\nT = 7\n';
  await fs.writeFile(path.join(workspace,'part.py'),script);
  let base:string|null=null;
  for (const current of [false,true]) {
    const requestId=randomUUID(), archive='builds/'+requestId;
    await jsonWrite(path.join(workspace,archive,'studio-build-manifest.json'),{
      id:requestId,source:'part.py',sourceHash:createHash('sha256').update(script).digest('hex'),
      source_sha256:sha,design_record,design_status:'captured',design_capture:current ? {...claim,control_analysis:2} : claim,
    });
    const release=await history.publish(project.id,{requestId,archive,primarySource:'part.py',sources:['part.py']},
      new Map([['part.step',Buffer.from('step fixture')]]),base);
    base=release.id;
    const solid=await inspect('part.step');
    assert.equal(solid.catpartKind,'solid');
    assert.equal(solid.catpartLinksWithheld,current ? undefined : true);
  }
});

test('save writes exports/<format>/<timestamp>/<name>, snapshots history, emits artifacts_changed and lists as cad', async () => {
  const root = await tempRoot(), { app, store, events } = await createApp(path.join(root, 'data')), project = await store.createProject('导出'), part = await store.createPart(project.id, '端盖');
  const emitted: string[] = []; const emit = events.emit.bind(events); events.emit = ((id: string, type: string, payload: unknown) => { emitted.push(`${id}:${type}`); return emit(id, type, payload as never); }) as typeof events.emit;
  const server = await listen(app), base = `${server.url}/api/projects/${part.id}`;
  try {
    const saved = await post(base, 'glb', '端盖 v2.glb', glb);
    assert.equal(saved.status, 201); assert.equal(saved.body.name, '端盖 v2.glb'); assert.equal(saved.body.size, glb.length);
    assert.match(saved.body.path, /^exports\/glb\/\d{8}T\d{9}Z\/端盖 v2\.glb$/);
    assert.deepEqual(await fs.readFile(path.join(store.workspace(part.id), saved.body.path)), glb);
    assert.ok(emitted.includes(`${part.id}:artifacts_changed`));
    const labels = (await fetch(`${base}/history`).then(r => r.json())).map((r: { label: string }) => r.label);
    assert.ok(labels.includes('导出后 · 端盖 v2.glb'));
    const [artifact] = await scanArtifacts(store.workspace(part.id));
    assert.deepEqual([artifact.path, artifact.kind, artifact.category], [saved.body.path, 'model', 'cad']);
    const step = await post(base, 'step', 'a.step', 'ISO-10303-21;\nHEADER;');
    assert.equal(step.status, 201); assert.match(step.body.path, /^exports\/step\/[^/]+\/a\.step$/);
    assert.equal((await post(base, 'stl', 'x', Buffer.from([1, 2, 3]))).status, 201);
    assert.equal((await post(base, 'obj', '', 'v 0 0 0\n')).body.name, 'model.obj');
  } finally { await server.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('save sanitises names and rejects traversal, unknown formats, empty and mismatching content', async () => {
  const root = await tempRoot(), { app, store } = await createApp(path.join(root, 'data')), project = await store.createProject('导出');
  const server = await listen(app), base = `${server.url}/api/projects/${project.id}`;
  try {
    const traversal = await post(base, 'glb', '../../../evil.glb', glb);
    assert.equal(traversal.status, 201); assert.match(traversal.body.path, /^exports\/glb\/[^/]+\/evil\.glb$/);
    const dots = await post(base, 'stl', '..', Buffer.from('x')); assert.equal(dots.status, 201); assert.match(dots.body.path, /^exports\/stl\/[^/]+\/model\.stl$/);
    const slashes = await post(base, 'stl', 'a\\b/c:d?.stl', Buffer.from('x')); assert.match(slashes.body.path, /^exports\/stl\/[^/]+\/c_d_\.stl$/);
    assert.equal((await post(base, 'stl', 'rev1.5', Buffer.from('x'))).body.name, 'rev1.5.stl');
    assert.equal((await fs.readdir(path.join(root, 'data'))).includes('evil.glb'), false);
    assert.equal((await post(base, 'catpart', 'a', glb)).status, 400);
    assert.equal((await post(base, 'zip', 'a', glb)).status, 400);
    assert.equal((await fetch(`${base}/exports?name=a`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: glb })).status, 400);
    assert.equal((await post(base, 'glb', 'a', new Uint8Array())).status, 400);
    assert.equal((await post(base, 'glb', 'a', 'not glb at all')).status, 400);
    assert.equal((await post(base, 'step', 'a', 'solid x')).status, 400);
    assert.equal((await fetch(`${base}/exports?format=glb&name=a`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 400);
    const missing = await post(`${server.url}/api/projects/nope`, 'stl', 'a', Buffer.from('x')); assert.ok(missing.status >= 400);
  } finally { await server.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test('save rejects bodies above the size limit with 413', async () => {
  const root = await tempRoot(), store = new Store(path.join(root, 'data')); await store.init();
  const history = new History(store), events = new Events(), project = await store.createProject('导出');
  const app = express(); app.use(express.json());
  exportRoutes(app, store, history, async (_id, action) => action(), events, { maxBytes: 64 });
  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(err.status || 500).json({ error: err.message }));
  const server = await listen(app), base = `${server.url}/api/projects/${project.id}`;
  try {
    assert.equal((await post(base, 'stl', 'ok', Buffer.alloc(64))).status, 201);
    const big = await post(base, 'stl', 'big', Buffer.alloc(65));
    assert.equal(big.status, 413); assert.match(big.body.error, /不能超过/);
    assert.deepEqual((await scanArtifacts(store.workspace(project.id))).map(a => a.name), ['ok.stl']);
  } finally { await server.close(); await fs.rm(root, { recursive: true, force: true }); }
});
