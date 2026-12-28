import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Store,jsonWrite} from '../server/storage.js';
import {structuralRoutes} from '../server/structural.js';
import {solidFieldScale} from '../src/components/SolidStructural.js';

test('the red endpoint and legend use the displayed surface nodes in the selected field and units',()=>{
 const stress=solidFieldScale([2e6,8e6,4e6],'stress');
 assert.equal(stress.values[1]/stress.maximum,1);
 assert.equal(stress.label,'8.00 MPa');
 assert.equal(solidFieldScale([0.001,0.003],'displacement').label,'3.000 mm');
 assert.equal(solidFieldScale([0,0],'stress').label,'0.00 MPa');
});

test('a run recorded under another install location is read from the current work root',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'studio-structural-moved-'));
 const store=new Store(root);await store.init();const project=await store.createProject('moved');
 const rid='22222222-2222-4222-8222-222222222222',stale=path.join(root,'old-drive','structural-work',rid),current=path.join(root,'structural-work',rid);
 await jsonWrite(path.join(store.workspace(project.id),'structural',rid,'run.json'),{id:rid,state:'succeeded',createdAt:new Date().toISOString(),source:'case.step',sourceHash:'',log:'',output:stale});
 await fs.mkdir(current,{recursive:true});await fs.writeFile(path.join(current,'report.txt'),'moved report');await jsonWrite(path.join(current,'status.json'),{phase:'done'});
 const app=express();app.use(express.json());structuralRoutes(app,store);
 app.use((e:any,_req:any,res:any,_next:any)=>res.status(e.status||500).json({error:e.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(ok=>server.once('listening',ok));
 const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/api/projects/${project.id}/structural/${rid}`;
 try{
  const run=await (await fetch(base)).json();assert.equal(run.output,current);assert.deepEqual(run.progress,{phase:'done'});
  const file=await fetch(base+'/file?path=report.txt');assert.equal(file.status,200);assert.equal(await file.text(),'moved report');
  // Only when the current location is missing does the stored path still serve.
  await fs.rm(current,{recursive:true});await fs.mkdir(stale,{recursive:true});await fs.writeFile(path.join(stale,'report.txt'),'old report');
  assert.equal(await (await fetch(base+'/file?path=report.txt')).text(),'old report');
 }finally{await new Promise<void>(ok=>server.close(()=>ok()));await fs.rm(root,{recursive:true,force:true});}
});

test('solid runs need the editing lock, the solid analysis, a load case and a valid material; accepted runs record the request and cancel safely',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'studio-solid-'));
 const store=new Store(root);await store.init();const project=await store.createProject('solid');const workspace=store.workspace(project.id);
 await fs.mkdir(path.join(workspace,'parametric/exports/run'),{recursive:true});await fs.writeFile(path.join(workspace,'parametric/exports/run/plate.step'),'plate');
 // The external inspector reports the two fixture components; the solver waits for cancellation.
 await fs.mkdir(path.join(root,'structural_sim'));await fs.writeFile(path.join(root,'structural_sim','__init__.py'),'');await fs.writeFile(path.join(root,'structural_sim','__main__.py'),`import sys,time,json
from pathlib import Path
if sys.argv[1]=='inspect':
    out=Path(sys.argv[sys.argv.index('--output')+1]); out.mkdir(parents=True,exist_ok=True)
    (out/'geometry.json').write_text(json.dumps({'components':[{'id':1},{'id':2}]}))
else: time.sleep(60)
`);
 await jsonWrite(path.join(root,'structural-runtime.json'),{python:process.env.STUDIO_TEST_PYTHON||(process.platform==='win32'?'python':'python3'),packageRoot:root,solver:'must-not-run',workRoot:path.join(root,'work')});
 const app=express();app.use(express.json());const manager=structuralRoutes(app,store);
 app.use((e:any,_q:any,r:any,_n:any)=>r.status(e.status||500).json({error:e.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(ok=>server.once('listening',ok));
 const url=`http://127.0.0.1:${(server.address() as any).port}/api/projects/${project.id}/structural`;
 const post=(body:any)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 const source='parametric/exports/run/plate.step',loadCase={material:{young_modulus_Pa:210e9,poisson_ratio:0,density_kg_m3:7850},supports:[{selection:{kind:'faces',face_ids:[1]}}],loads:[{kind:'force',selection:{kind:'faces',face_ids:[2]},vector:[0,0,-100]}]};
 try{
  assert.equal((await post({source,case:loadCase})).status,400);
  assert.equal((await post({analysis:'solid_static',source})).status,400);
  assert.equal((await post({analysis:'solid_static',source:'../outside.step',case:loadCase})).status,400);
  for(const material of [{young_modulus_Pa:0,poisson_ratio:.3},{young_modulus_Pa:2e15,poisson_ratio:.3},{young_modulus_Pa:70e9,poisson_ratio:-.01},{young_modulus_Pa:70e9,poisson_ratio:.49}])
   assert.equal((await post({analysis:'solid_static',source,case:{...loadCase,material}})).status,400,JSON.stringify(material));
  const release=store.acquire(project.id);assert.equal((await post({analysis:'solid_static',source,case:loadCase})).status,409);release();
  const accepted=await post({analysis:'solid_static',source,case:loadCase});assert.equal(accepted.status,202);const run=await accepted.json();
  assert.equal(run.analysis,'solid_static');assert.deepEqual(run.material,{E_MPa:210000,nu:0});
  const request=JSON.parse(await fs.readFile(path.join(workspace,'structural',run.id,'request.json'),'utf8'));
  assert.equal(request.analysis,'solid_static');assert.equal(request.units,'mm');assert.deepEqual(request.case,loadCase);
  assert.equal((await post({analysis:'solid_static',source,case:loadCase})).status,409);
  assert.throws(()=>store.acquire(project.id),/项目/);
  const cancelled=await (await fetch(url+'/'+run.id+'/cancel',{method:'POST'})).json();assert.equal(cancelled.state,'cancelled');
  assert.equal((await fetch(url+'/'+run.id+'/file?path=report.txt')).status,409);
  store.acquire(project.id)();
  await fs.copyFile(new URL('./fixtures/delta-assembly.step',import.meta.url),path.join(workspace,'assembly.step'));
  const other={...loadCase.material,young_modulus_Pa:69e9};
  for(const overrides of [undefined,{'2':other}]){
   const assembly=await post({analysis:'solid_static',source:'assembly.step',case:{...loadCase,assembly_mode:'independent',component_materials:overrides}});
   assert.equal(assembly.status,202);const {id}=await assembly.json();
   const input=JSON.parse(await fs.readFile(path.join(workspace,'structural',id,'request.json'),'utf8'));
   assert.deepEqual(input.case.component_materials,{'1':loadCase.material,'2':overrides?other:loadCase.material});
   await fetch(url+'/'+id+'/cancel',{method:'POST'});
  }
 }finally{await manager.dispose();await new Promise<void>(ok=>server.close(()=>ok()));assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));await fs.rm(root,{recursive:true,force:true});}
});
