import test from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {createHash} from 'node:crypto';
import {Store,jsonWrite} from '../server/storage.js';
import {History} from '../server/history.js';
import {parametricRoutes} from '../server/parametric.js';

test('parametric templates preserve existing source and project boundaries; runtime errors remain actionable',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'castudio-parametric-'));const store=new Store(dir);await store.init();
 const project=await store.createProject('test'),other=await store.createProject('other');
 const app=express();app.use(express.json());const manager=parametricRoutes(app,store,new History(store));
 app.use((e:any,_q:any,r:any,_n:any)=>r.status(e.status||500).json({error:e.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(ok=>server.once('listening',ok));
 const url=`http://127.0.0.1:${(server.address() as any).port}/api/projects/${project.id}/parametric`;
 const post=(suffix:string)=>fetch(url+suffix,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
 try{
  assert.equal((await post('/template')).status,201);
  const source=path.join(store.workspace(project.id),'parametric/cylinder.py');const bytes=await fs.readFile(source);
  assert.equal((await post('/template')).status,409);assert.deepEqual(await fs.readFile(source),bytes);
  assert.equal(await fs.access(path.join(store.workspace(other.id),'parametric/cylinder.py')).then(()=>true,()=>false),false);
  assert.equal((await post('/start')).status,422);
  assert.equal((await post('/agent/cells/edit')).status,409);
  assert.equal((await post('/agent/arbitrary')).status,400);
  assert.equal((await post('/publish')).status,422);
  const release=store.acquire(project.id);release(); // failed publication releases project lock
 }finally{await manager.dispose();await new Promise<void>(ok=>server.close(()=>ok()));assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep));await fs.rm(dir,{recursive:true,force:true});}
});

async function withParametric(run:(c:{store:Store;url:(id:string)=>string;post:(id:string,suffix:string,body?:any)=>Promise<Response>;get:(id:string)=>Promise<any>;dir:string})=>Promise<void>){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'castudio-parametric-'));const store=new Store(dir);await store.init();
 const app=express();app.use(express.json());const manager=parametricRoutes(app,store,new History(store));
 app.use((e:any,_q:any,r:any,_n:any)=>r.status(e.status||500).json({error:e.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(ok=>server.once('listening',ok));
 const url=(id:string)=>`http://127.0.0.1:${(server.address() as any).port}/api/projects/${id}/parametric`;
 const post=(id:string,suffix:string,body:any={})=>fetch(url(id)+suffix,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 try{await run({store,url,post,get:async id=>(await fetch(url(id))).json(),dir});}
 finally{await manager.dispose();await new Promise<void>(ok=>server.close(()=>ok()));assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep));await fs.rm(dir,{recursive:true,force:true});}
}
const exists=(file:string)=>fs.access(file).then(()=>true,()=>false);

test('template choice is recorded in program.json; legacy cylinder projects without a record still work; parts stay isolated',async()=>{
 await withParametric(async({store,post,get})=>{
  const plate=await store.createProject('plate'),legacy=await store.createProject('legacy');const part=await store.createPart(plate.id,'bracket');
  assert.equal((await get(plate.id)).exists,false);
  assert.equal((await post(plate.id,'/template',{template:'sphere'})).status,400);
  assert.equal((await post(plate.id,'/template',{template:'constructor'})).status,400);
  const created=await post(plate.id,'/template',{template:'plate'});assert.equal(created.status,201);assert.deepEqual(await created.json(),{template:'plate',source:'parametric/plate.py'});
  const root=path.join(store.workspace(plate.id),'parametric');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,'program.json'),'utf8')),{template:'plate',entry:'plate.py'});
  assert.equal(await exists(path.join(root,'cylinder.py')),false);
  const state=await get(plate.id);assert.equal(state.exists,true);assert.equal(state.template,'plate');assert.equal(state.entry,'plate.py');
  assert.equal((await post(plate.id,'/template',{template:'cylinder'})).status,409);
  await fs.writeFile(path.join(root,'plate.py'),'# edited plate');await fs.writeFile(path.join(root,'notes.py'),'# mine');
  await fs.writeFile(path.join(root,'blank.py'),'# independent');
  assert.equal((await post(plate.id,'/template',{template:'blank',replace:true})).status,409);
  assert.equal(await fs.readFile(path.join(root,'blank.py'),'utf8'),'# independent');
  assert.equal(await fs.readFile(path.join(root,'plate.py'),'utf8'),'# edited plate');
  assert.equal((await get(plate.id)).entry,'plate.py');
  const replaced=await post(plate.id,'/template',{template:'cylinder',replace:true});assert.equal(replaced.status,201);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,'program.json'),'utf8')),{template:'cylinder',entry:'cylinder.py'});
  assert.equal(await exists(path.join(root,'plate.py')),false,'the old template source leaves the workspace');
  assert.equal(await exists(path.join(root,'cylinder.py')),true);assert.equal(await exists(path.join(root,'notes.py')),true,'other sources stay');
  const revisions=await new History(store).list(plate.id);assert.ok(revisions.some(r=>r.label==='更换参数化模板前'),'the replaced source is kept in history');
  assert.equal((await post(plate.id,'/template',{template:'plate',replace:true})).status,201);
  assert.equal((await get(part.id)).exists,false,'a part has its own program');
  assert.equal((await post(part.id,'/template')).status,201);
  assert.equal(await exists(path.join(store.workspace(part.id),'parametric/cylinder.py')),true);
  assert.equal(await exists(path.join(root,'cylinder.py')),false);
  await fs.mkdir(path.join(store.workspace(legacy.id),'parametric'),{recursive:true});await fs.writeFile(path.join(store.workspace(legacy.id),'parametric/cylinder.py'),'# old');
  const old=await get(legacy.id);assert.equal(old.template,'cylinder');assert.equal(old.entry,'cylinder.py');
  assert.equal((await post(legacy.id,'/template',{template:'plate'})).status,409);
  await fs.writeFile(path.join(store.workspace(legacy.id),'parametric/program.json'),'{"template":"plate","entry":"../x.py"}');
  assert.match((await get(legacy.id)).error,/program\.json/);
 });
});

// A shell shim stands in for the CAD Python: `serve` is a health/settled HTTP stub, `build` writes outputs once a gate file exists.
const fakeBridge=`
import http from 'node:http';import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
const [,, , , op, ...a]=process.argv;
if(process.argv[3]==='-c'){
  const file=fs.realpathSync(a[0]);
  console.log(crypto.createHash('sha256').update(file+'|custom-design').digest('hex').slice(0,20));
}else if(op==='serve'){
  const [workspace,port,,entry]=a;fs.writeFileSync(path.join(workspace,'serve-args.json'),JSON.stringify(a));
  http.createServer(async(q,r)=>{
    let body='';for await(const chunk of q)body+=chunk;
    if(q.method==='POST')fs.appendFileSync(path.join(workspace,'commands.log'),JSON.stringify([q.url,JSON.parse(body)])+'\\n');
    r.setHeader('content-type','application/json');r.end(q.url==='/api/health'?'{}':'{"ready":true}');
  }).listen(+port,'127.0.0.1');
}else{
  const [notebook,output,template,paramsFrom,...rest]=a;
  fs.mkdirSync(output,{recursive:true});fs.writeFileSync(path.join(output,'args.json'),JSON.stringify({notebook,output,template,paramsFrom,rest,cwd:process.cwd(),code:fs.readFileSync(notebook,'utf8')}));
  while(!fs.existsSync(path.join(output,'../../release')))await new Promise(ok=>setTimeout(ok,50));
  const step=Buffer.from('STEP '+template);fs.writeFileSync(path.join(output,template+'.step'),step);fs.writeFileSync(path.join(output,template+'.scadpkg'),'pkg');
  const record={source_sha256:crypto.createHash('sha256').update(step).digest('hex'),template};
  if(fs.readFileSync(paramsFrom,'utf8').includes('custom-design')){
    const key=crypto.createHash('sha256').update(fs.realpathSync(paramsFrom)+'|custom-design').digest('hex').slice(0,20);
    const params=path.join(process.env.HOME,'.castudio','sca',key,'params.json');
    record.parameter_overrides=fs.existsSync(params)?JSON.parse(fs.readFileSync(params)).values:{};
  }
  fs.writeFileSync(path.join(output,template+'.build.json'),JSON.stringify(record));
}
`;

test('notebook publication withholds derived grid rules only for unverified declared inputs',{skip:process.platform==='win32'},async()=>{
 await withParametric(async({store,post,get,dir})=>{
  const node={id:'body',id_source:'auto',inputs:[],op:'make_bezier_surface_rface',
   frame:{origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]},
   params:{control_points:[[[0,0,0],[0,4,3]],[[13,0,0],[13,4,1]]],weights:[[1,2],[1,1]]},
   parameter_refs:{'control_points.0.1.2':['R'],'weights.0.1':['W']},direct_parameters:{'weights.0.1':'W'},
   parameter_scales:{'control_points.0.1.2':{parameter:'R',op:'divide',constant:2}}};
  const design={version:2,engine:'GraphSession',root:'body',nodes:[node],parameters:[{name:'R',value:6},{name:'W',value:2}]};
  const claim={version:1,analysis:4,control_analysis:2,surface_grid_analysis:1,parameters:['R','W']};
  const shim=path.join(dir,'grid-runtime');
  await fs.writeFile(shim,`#!/bin/sh\nexec "${process.execPath}" "${path.join(dir,'grid.mjs')}" "$@"\n`,{mode:0o755});
  await jsonWrite(path.join(dir,'parametric-runtime.json'),{python:shim});
  await fs.writeFile(path.join(dir,'grid.mjs'),`
import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
const [,,,mode,command,file,out,template,,,receipt]=process.argv;
const source=fs.readFileSync(file,'utf8');
if(mode==='-c'){
 if(!command.includes('list_parameters') || path.basename(path.dirname(file))!=='source')process.exit(1);
 if(source.includes('# ui: slider'))console.log('CASTUDIO_NUMERIC_INPUTS');
}else{
 const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
 const step=template+'.step';
 fs.writeFileSync(path.join(out,step),'STEP');
 const data=JSON.stringify({geometry_kind:'surface',source_sha256:hash('STEP'),notebook_sha256:hash(source),
  parameters:{R:6,W:2},design_record:${JSON.stringify(design)},design_capture:source.includes('# claim')?${JSON.stringify(claim)}:undefined});
 fs.writeFileSync(path.join(out,template+'.build.json'),data);
 fs.writeFileSync(receipt,JSON.stringify(source.includes('# verified')?{[step]:hash(data)}:{}));
}`);
  for(const mode of ['explicit','missing','rejected','verified']){
   const {id}=await store.createProject(mode);
   assert.equal((await post(id,'/template',{template:'blank'})).status,201);
   const root=path.join(store.workspace(id),'parametric');
   const slider=mode==='explicit'?'':'  # ui: slider(1, 10)';
   await fs.writeFile(path.join(root,'blank.py'),`import marimo\napp = marimo.App()\n@app.cell\ndef _():\n    R = 6${slider}\n    W = 2${slider}\n    return R, W\n`+
    (mode==='rejected'||mode==='verified'?'# claim\n':'')+'# '+mode+'\n');
   assert.equal((await post(id,'/publish')).status,202);
   let state=await get(id);
   for(let n=0;n<100&&state.job.state==='running';n++){await new Promise(ok=>setTimeout(ok,50));state=await get(id);}
   assert.equal(state.job.state,'succeeded',state.job.error);
   const archived=JSON.parse(await fs.readFile(path.join(root,'exports',state.job.id,'blank.build.json'),'utf8'));
   assert.deepEqual(state.published.manifest,archived);
   assert.deepEqual(archived.design_capture,mode==='verified'?claim:undefined);
   const {parameter_scales,...rest}=node;
   const expected=mode==='missing'||mode==='rejected'?{...rest,untraced_parameters:['R']}:node;
   assert.deepEqual(archived.design_record,{...design,nodes:[expected]},mode);
  }
 });
});

test('restore replaces notebook sliders once, including repeated restores, and rolls them back if commit fails',{skip:process.platform==='win32'},async t=>{
 await withParametric(async({store,post,get,dir})=>{
  const home=process.env.HOME;
  process.env.HOME=dir;
  t.after(()=>{if(home===undefined)delete process.env.HOME;else process.env.HOME=home;});
  const {id}=await store.createProject('slider'), history=new History(store);
  const root=path.join(store.workspace(id),'parametric');
  await fs.writeFile(path.join(dir,'fake-bridge.mjs'),fakeBridge);
  const shim=path.join(dir,'fake-python');
  await fs.writeFile(shim,`#!/bin/sh\nexec "${process.execPath}" "${path.join(dir,'fake-bridge.mjs')}" "$@"\n`,{mode:0o755});
  await jsonWrite(path.join(dir,'parametric-runtime.json'),{python:shim});
  await fs.mkdir(root);
  await jsonWrite(path.join(root,'program.json'),{template:'blank',entry:'housing.py'});
  const source=path.join(root,'housing.py');
  await fs.writeFile(source,'# /// script\n# [tool.castudio]\n# id = "custom-design"\n# ///\n');
  await fs.writeFile(path.join(root,'release'),'');
  const key=createHash('sha256').update(await fs.realpath(source)+'|custom-design').digest('hex').slice(0,20);
  const params=path.join(dir,'.castudio','sca',key,'params.json');
  const setWidth=(width:number)=>jsonWrite(params,{schema:1,values:{width}});
  const read=async()=>JSON.parse(await fs.readFile(params,'utf8'));
  async function publish(baseRevision:string|null){
   const response=await post(id,'/publish',{baseRevision});
   assert.equal(response.status,202);
   for(let i=0;i<100;i++){
    const state=await get(id);
    if(state.job.state==='running'){await new Promise(ok=>setTimeout(ok,50));continue;}
    assert.equal(state.job.state,'succeeded',state.job.error);
    return state.job.revision as string;
   }
   throw Error('publish timeout');
  }
  const defaults=await publish(null);
  await setWidth(20);const a=await publish(defaults);
  await setWidth(35);const b=await publish(a);
  assert.equal((await post(id,'/start')).status,200);
  const firstEditor=(await get(id)).editorId;
  assert.ok(firstEditor);
  await post(id,'/stop');
  await assert.rejects(history.restorePublication(id,a,a,'stale'),{status:409});
  assert.equal((await read()).values.width,35);
  const restored=await history.restorePublication(id,a,b,'restore-a');
  assert.deepEqual(await read(),{schema:1,values:{width:20}});
  assert.equal((await get(id)).currentRevision,restored.id);
  assert.equal((await post(id,'/publish',{baseRevision:b})).status,409);
  assert.equal((await post(id,'/start')).status,200);
  const editorId=(await get(id)).editorId,partId=(await store.project(id)).partId;
  assert.notEqual(editorId,firstEditor);
  const pin={editorId,partId,baseRevision:restored.id},editor={notebook:'housing.py',cells:[]};
  for(const stale of [{...pin,editorId:firstEditor},{...pin,baseRevision:b},{...pin,partId:'other'},{}]){
   for(const op of ['edit','insert','run'])
    assert.equal((await post(id,'/agent/cells/'+op,stale)).status,409);
   assert.equal((await post(id,'/publish',{...stale,editor})).status,409);
  }
  const log=path.join(root,'commands.log');
  assert.equal(await exists(log),false,'no stale command or editor settlement reached the worker');
  assert.equal((await post(id,'/agent/cells/edit',{...pin,cell:'c',code:'x=1'})).status,409);
  assert.equal((await post(id,'/agent/cells/edit',{...pin,cell:'c',base:'x=0',code:'x=1'})).status,200);
  assert.deepEqual(JSON.parse(await fs.readFile(log,'utf8')),['/api/cells/edit',{cell:'c',base:'x=0',code:'x=1'}]);
  await post(id,'/stop');
  assert.equal((await post(id,'/publish',{...pin,editor})).status,409);
  const republished=await publish(restored.id);
  assert.deepEqual((await get(id)).published.manifest.parameter_overrides,{width:20});
  await setWidth(47);
  await history.restorePublication(id,a,b,'restore-a');
  assert.equal((await read()).values.width,47);
  const edited=await publish(republished);
  assert.equal((await get(id)).published.manifest.parameter_overrides.width,47);
  const rename=fs.rename;
  const denied=t.mock.method(fs,'rename',async(from:string,to:string)=>{
   if(to===params)throw Error('slider write failed');
   await rename(from,to);
  });
  await assert.rejects(history.restorePublication(id,a,edited,'denied'),/slider write failed/);
  denied.mock.restore();
  assert.equal((await read()).values.width,47);
  assert.equal((await history.publications(id))[0].id,edited);
  assert.equal(JSON.parse(await fs.readFile(path.join(root,'published.json'),'utf8')).manifest.parameter_overrides.width,47);
  const failure=t.mock.method(fs,'rename',async(from: string,to: string)=>{
   if(path.basename(to)==='publications.json')throw Error('index failed');
   await rename(from,to);
  });
  await assert.rejects(history.restorePublication(id,restored.id,edited,'fail'),/index failed/);
  failure.mock.restore();
  assert.equal((await read()).values.width,47);
  assert.equal((await history.publications(id))[0].id,edited);
  const again=await history.restorePublication(id,restored.id,edited,'again');
  assert.equal((await read()).values.width,20);
  const cleared=await history.restorePublication(id,defaults,again.id,'defaults');
  assert.equal(await exists(params),false);
  await setWidth(58);
  await fs.writeFile(path.join(store.workspace(id),'part.py'),'# ordinary script');
  const script=await history.publish(id,{requestId:'script',archive:'builds/script',primarySource:'part.py',sources:['part.py']},
    new Map([['part.step',Buffer.from('script')]]),cleared.id);
  await history.restorePublication(id,script.id,script.id,'restore-script');
  assert.equal((await read()).values.width,58);
 });
});

test('the blank template installs a notebook whose `body` the generic bridge path publishes',async()=>{
 await withParametric(async({store,post,get})=>{
  const project=await store.createProject('blank');const root=path.join(store.workspace(project.id),'parametric');
  const created=await post(project.id,'/template',{template:'blank'});assert.equal(created.status,201);assert.deepEqual(await created.json(),{template:'blank',source:'parametric/blank.py'});
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,'program.json'),'utf8')),{template:'blank',entry:'blank.py'});
  const state=await get(project.id);assert.equal(state.template,'blank');assert.equal(state.entry,'blank.py');
  const code=await fs.readFile(path.join(root,'blank.py'),'utf8');
  assert.match(code,/^\s+body = cad\.make_box_rsolid\(LENGTH, WIDTH, HEIGHT/m,'bridge.py exports the notebook variable `body`');
  assert.match(code,/part_id="castudio-part"/);assert.match(code,/# ui: slider\(/);
  const bridge=await fs.readFile(path.join(import.meta.dirname,'../resources/parametric/bridge.py'),'utf8');
  assert.match(bridge,/choices=\['cylinder','plate','blank'\]/,'the bridge CLI accepts the template name');
 });
});

for(const template of ['cylinder','plate','blank']){
 test(`${template} publish builds from a frozen copy while the editor keeps running`,{skip:process.platform==='win32'},async()=>{
  await withParametric(async({store,post,get,dir})=>{
   const project=await store.createProject(template);const root=path.join(store.workspace(project.id),'parametric');
   await fs.writeFile(path.join(dir,'fake-bridge.mjs'),fakeBridge);
   const shim=path.join(dir,'fake-python');await fs.writeFile(shim,`#!/bin/sh\nexec "${process.execPath}" "${path.join(dir,'fake-bridge.mjs')}" "$@"\n`,{mode:0o755});
   await jsonWrite(path.join(dir,'parametric-runtime.json'),{python:shim});
   assert.equal((await post(project.id,'/template',{template})).status,201);
   const entry=`${template}.py`,original=await fs.readFile(path.join(root,entry),'utf8');
   assert.equal((await post(project.id,'/start')).status,200);
   assert.equal((await post(project.id,'/publish')).status,409,'a running editor must confirm its saved state');
   const editorId=(await get(project.id)).editorId;
   const accepted=await post(project.id,'/publish',{editorId,baseRevision:null,editor:{notebook:entry,cells:[],parameters:{},modules:[]}});assert.equal(accepted.status,202);
   const job=await accepted.json();
   let state:any;for(let i=0;i<100;i++){state=await get(project.id);if(state.job?.state==='running'&&await exists(path.join(root,'exports',job.id,'args.json')))break;await new Promise(ok=>setTimeout(ok,50));}
   assert.equal(state.running,true,'editor is not stopped by publishing');assert.ok(state.url);
   await fs.appendFile(path.join(root,entry),'\n# edited during build\n');
   await fs.writeFile(path.join(root,'release'),'');
   for(let i=0;i<100;i++){state=await get(project.id);if(state.job?.state!=='running')break;await new Promise(ok=>setTimeout(ok,50));}
   assert.equal(state.job.state,'failed');assert.match(state.job.error,/源码已变化/);assert.equal(state.published,null);
   assert.equal(state.running,true,'editor still running after publish');
   const args=JSON.parse(await fs.readFile(path.join(root,'exports',job.id,'args.json'),'utf8'));
   assert.equal(args.notebook,path.join(root,'exports',job.id,'source',entry));assert.equal(args.paramsFrom,path.join(root,entry));assert.equal(args.template,template);
   assert.equal(args.code,original,'the build reads the frozen copy, not later edits');
   assert.equal(state.job.sourceHash,createHash('sha256').update(original).digest('hex'));
   const history=new History(store);
   const count=template==='plate'?11:1;
   for(let i=0;i<count;i++){
     await fs.appendFile(path.join(root,entry),'# '+i+'\n');
     const payload={editorId,baseRevision:state.currentRevision,editor:{notebook:entry,cells:[],parameters:{},modules:[]},requestId:'publish-'+i};
     assert.equal((await post(project.id,'/publish',payload)).status,202);
     for(let n=0;n<100;n++){state=await get(project.id);if(state.job.state!=='running')break;await new Promise(ok=>setTimeout(ok,50));}
     assert.equal(state.job.state,'succeeded',state.job.error);
     assert.equal(state.published.source,'parametric/exports/'+state.job.id+'/'+template+'.step');
     assert.equal((await post(project.id,'/publish',payload)).status,200);
   }
   const list=await history.publications(project.id);
   assert.equal(list.length,count);
   assert.deepEqual(list[0].formats,[template+'.step',template+'.scadpkg']);
   await post(project.id,'/stop');
   await history.restorePublication(project.id,list[count-1].id,list[0].id,'restore');
   assert.ok((await fs.readFile(path.join(root,entry),'utf8')).endsWith('# 0\n'));
   assert.equal((await history.publications(project.id)).length,count+1);
   assert.deepEqual(JSON.parse(await fs.readFile(path.join(root,'serve-args.json'),'utf8')).slice(-1),[entry],'the editor is started on the recorded entry');
  });
 });
}
