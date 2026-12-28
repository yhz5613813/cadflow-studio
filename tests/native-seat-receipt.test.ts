import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import { designContextRoutes } from '../server/design-context.js';
import { History } from '../server/history.js';
import type { NativeBore } from '../server/native-plugins.js';
import { publishNativeReceipt } from '../server/native-receipt.js';
import { bindPart } from '../server/relations.js';
import { Store, jsonWrite } from '../server/storage.js';
import type { DesignRecord } from '../shared/design-record.js';

// Simulated provider evidence exercises receipt lookup, not CAD recognition or CATIA readback.
test('paired Hole receipt keeps the original steps, independent positions and depth inputs', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'seat-receipt-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=new Store(dir), history=new History(store);
  await store.init();
  const project=await store.createProject('fixture'), part=await store.createPart(project.id,'housing');
  const workspace=store.workspace(part.id), client='query';
  await bindPart(store,project.id,client,{partId:part.partId!});
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const run=randomUUID(), archive='builds/'+run, source='part.py';
  const parameters=[{name:'D',label:'直径',value:4,unit:'mm'},{name:'H',label:'沉孔深度',value:4,unit:'mm'}];
  const frame:DesignRecord['nodes'][number]['frame']={origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const design:DesignRecord={version:2,engine:'Model',root:'cutB',parameters,nodes:[]};
  const holes:NativeBore[]=[];
  let base='stock';
  const common={frame,id_source:'auto',parameter_refs:{}} as const;
  design.nodes.push({...common,id:base,op:'box',inputs:[],params:{width:50,height:40,depth:12}});
  for (const [name,role,mate] of [['a','through',3],['b','through',4],['A','recess',1],['B','recess',2]] as const) {
    const recess=role==='recess', featureId='cut'+name, cutter='tool'+name;
    design.nodes.push({...common,id:cutter,op:'cylinder',inputs:[],params:{radius:recess?4:2,height:recess?6:20},
      parameter_refs:recess ? {height:['H'],radius:['D']} : {}},
      {...common,id:featureId,op:'cut',inputs:[base,cutter],params:{}});
    base=featureId;
    holes.push({bodyName:'Imported',treeName:name,positionSketch:name.toLowerCase()==='b'?'Repeated':'Position '+name,startPlane:'Plane '+name,
      sketchCenterMm:[0,0],sketchInPart:{originMm:[0,0,0],x:[0,1,0],y:[0,0,1]},
      boreKind:recess?'blind':'through',diameterMm:recess?8:4,fixedDepthMm:recess?6:20,seatRole:role,seatMate:mate,
      boreSource:{cut:{id:featureId,op:'cut'},cutter:{id:cutter,op:'cylinder',label:name},toolTransforms:[],resultTransforms:[]},
      ...(recess && {floorDepthMm:4,entryOffsetMm:2,
        depthDriver:{featureId,parameter:'H',scale:1,value:4,offset:2,depth:6}}),
      ...(name==='A' && {diameterDriver:{featureId,parameter:'D',scale:2,value:4,offset:0}})});
  }
  await fs.writeFile(path.join(workspace,source),'source');
  await jsonWrite(path.join(workspace,archive,'studio-build-manifest.json'),
    {id:run,source,sourceHash:hash('source'),source_sha256:hash('step'),design_record:design});
  const {id:revision}=await history.publish(part.id,{requestId:run,primarySource:source,sources:[source],archive},
    new Map([['part.step',Buffer.from('step')]]),null);
  const folder=path.join(workspace,'exports/CATPart/1'), pending=folder+'.pending', file='housing.CATPart';
  const receiptPath='exports/CATPart/1/'+file+'.json', bytes=Buffer.from('simulated');
  const json=JSON.stringify({version:1,provider:'coserve-catia',method:'bored-solid',file,revision,
    source:'part.step',sourceSha256:hash('step'),reconstructedBores:holes,
    parameterLinks:{linked:[{name:'D',root:'Width'},{name:'H',root:'Travel'}],unbound:[]}});
  await fs.mkdir(pending,{recursive:true});
  await fs.writeFile(path.join(pending,file),bytes);
  await fs.writeFile(path.join(pending,file+'.json'),json);
  await publishNativeReceipt(store,part.id,receiptPath,json,bytes,pending,folder);
  const app=express();
  designContextRoutes(app,history);
  const server=app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  t.after(()=>{server.closeAllConnections(); server.close();});
  async function query(selector:Record<string,string>) {
    const args=new URLSearchParams({client,partId:part.partId!,revision,receiptPath,...selector});
    const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/api/projects/'+project.id+'/target/design?';
    const response=await fetch(url+args), result=await response.json();
    assert.ok(response.ok && result.native,JSON.stringify(result));
    return result.native;
  }
  const hit=await query({treeName:'Position A'}), [row]=hit.treeMatches;
  assert.deepEqual(hit.publishedInputs,parameters);
  assert.match(hit.editScope,/entryOffsetMm/);
  assert.deepEqual([row.boreStep,row.seatRole,row.seatMate,row.seatMateTreeName,row.seatMatePositionSketch],
    [3,'recess',1,'a','Position a']);
  assert.deepEqual([row.diameterRoot,row.sharedBoreCount,row.driverScope],['Width',1,'owning-bore-diameter']);
  assert.deepEqual([row.depthRoot,row.sharedDepthCount,row.depthDriverScope],['Travel',2,'owning-bore-depth']);
  assert.deepEqual(row.depthDriver,holes[2].depthDriver);
  assert.equal(row.depthDriver.depth,row.floorDepthMm+row.entryOffsetMm);
  const depthOnly=await query({treeName:'B'});
  assert.deepEqual(depthOnly.publishedInputs,[parameters[1]]);
  assert.equal(depthOnly.treeMatches[0].depthDriverScope,'bore-depth');
  assert.equal(depthOnly.treeMatches[0].diameterDriver,undefined);
  const ambiguous=await query({treeName:'Repeated'});
  assert.equal(ambiguous.treeState,'ambiguous');
  assert.equal(ambiguous.publishedInputs,undefined);
  assert.ok(ambiguous.treeMatches.every((b:NativeBore)=>!b.depthDriver && !b.diameterDriver));
  const byDepth=await query({parameterLabel:'沉孔深度'});
  assert.deepEqual(byDepth.holes.map((b:NativeBore)=>b.treeName),['A','B']);
  assert.deepEqual(byDepth.roots,['Travel']);
  assert.deepEqual((await query({parameter:'D'})).holes.map((b:NativeBore)=>b.treeName),['A']);
  const [through]=(await query({feature:'toola'})).holes;
  assert.deepEqual([through.seatRole,through.seatMate,through.boreSource.cutter.label,through.depthDriver],
    ['through',3,'a',undefined]);
});
