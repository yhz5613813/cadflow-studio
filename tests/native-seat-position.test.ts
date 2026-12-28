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

// Registered provider records, with the second sketch's axes swapped and one reversed.
test('seat position lookups follow source identities and reciprocal, consistent sketch formulas', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'seat-position-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=new Store(dir), history=new History(store);
  await store.init();
  const project=await store.createProject('fixture'), part=await store.createPart(project.id,'housing');
  const workspace=store.workspace(part.id), client='query';
  await bindPart(store,project.id,client,{partId:part.partId!});
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const run=randomUUID(), archive='builds/'+run, source='part.py';
  const parameters=[{name:'Pitch',label:'Spacing',value:1,unit:'cm',unit_scale:10},
    {name:'Left',label:'Offset',value:10,unit:'mm'},{name:'Right',label:'Offset',value:10,unit:'mm'}];
  const frame:DesignRecord['nodes'][number]['frame']={origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const design:DesignRecord={version:2,engine:'Model',root:'cut3',parameters,nodes:[]};
  const common={frame,id_source:'auto',parameter_refs:{}} as const;
  let base='stock';
  design.nodes.push({...common,id:base,op:'box',inputs:[],params:{width:50,height:40,depth:12}});
  const holes:NativeBore[]=[];
  const term=(name:string,scale:number)=>({name,scale,value:10,unit:'mm' as const});
  for (const [i,offset] of ['Left','Right','Left','Right'].entries()) {
    const recess=i>=2, featureId='cut'+i, cutter='tool'+i;
    design.nodes.push({...common,id:cutter,op:'cylinder',inputs:[],params:{radius:recess?4:2,height:recess?6:20}},
      {...common,id:featureId,op:'cut',inputs:[base,cutter],params:{}});
    base=featureId;
    const sign=recess?-1:1;
    const lateral={terms:[term('Pitch',sign),term(offset,sign/2)],offset_mm:recess?30:0};
    holes.push({bodyName:'Base',treeName:'Hole '+i,positionSketch:i%2?'Repeated':'Sketch '+i,startPlane:'Plane '+i,
      sketchCenterMm:recess?[10,15]:[15,10],
      sketchInPart:{originMm:[i%2*20,recess?30:0,0],x:recess?[0,0,1]:[0,1,0],y:recess?[0,-1,0]:[0,0,1]},
      boreKind:recess?'blind':'through',diameterMm:recess?8:4,fixedDepthMm:recess?6:20,
      ...(recess && {floorDepthMm:4,entryOffsetMm:2}),
      seatRole:recess?'recess':'through',seatMate:recess?i-1:i+3,
      boreSource:{cut:{id:featureId,op:'cut'},cutter:{id:cutter,op:'cylinder'},toolTransforms:[],resultTransforms:[]},
      positionDriver:recess?{featureId,x:term('Pitch',1),y:lateral}:{featureId,x:lateral,y:term('Pitch',1)}});
  }
  await fs.writeFile(path.join(workspace,source),'source');
  await jsonWrite(path.join(workspace,archive,'studio-build-manifest.json'),
    {id:run,source,sourceHash:hash('source'),source_sha256:hash('step'),design_record:design});
  const {id:revision}=await history.publish(part.id,{requestId:run,primarySource:source,sources:[source],archive},
    new Map([['part.step',Buffer.from('step')]]),null);
  const app=express();
  designContextRoutes(app,history);
  const server=app.listen(0,'127.0.0.1');
  await new Promise<void>(resolve=>server.once('listening',resolve));
  t.after(()=>{server.closeAllConnections(); server.close();});
  let sequence=0;
  async function publish(bores:NativeBore[],rightRoot='Left') {
    const folder=path.join(workspace,'exports/CATPart/'+(++sequence)), pending=folder+'.pending', file='housing.CATPart';
    const receiptPath='exports/CATPart/'+sequence+'/'+file+'.json', bytes=Buffer.from('simulated');
    // The CATIA name "Left" belongs to Right. It must never select the source Left.
    const linked=[{name:'Pitch',root:'Spacing'},{name:'Left',root:'A'},{name:'Right',root:rightRoot}];
    const json=JSON.stringify({version:1,provider:'coserve-catia',method:'bored-solid',file,revision,
      source:'part.step',sourceSha256:hash('step'),reconstructedBores:bores,parameterLinks:{linked,unbound:[]}});
    await fs.mkdir(pending,{recursive:true});
    await fs.writeFile(path.join(pending,file),bytes);
    await fs.writeFile(path.join(pending,file+'.json'),json);
    await publishNativeReceipt(store,part.id,receiptPath,json,bytes,pending,folder);
    return async (selector:Record<string,string>)=>{
      const args=new URLSearchParams({client,partId:part.partId!,revision,receiptPath,...selector});
      const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/api/projects/'+project.id+'/target/design?';
      const response=await fetch(url+args), result=await response.json();
      assert.ok(response.ok && result.native,JSON.stringify(result));
      return result.native;
    };
  }
  const query=await publish(holes);
  const hit=await query({treeName:'Sketch 2'}), [row]=hit.treeMatches;
  assert.deepEqual(row.positionDriver,holes[2].positionDriver);
  assert.deepEqual(row.positionInputs,[{name:'Pitch',root:'Spacing',axes:['x','y'],pairCount:2},
    {name:'Left',root:'A',axes:['y'],pairCount:1}]);
  assert.deepEqual(hit.publishedInputs,parameters.slice(0,2));
  assert.deepEqual((await query({parameterLabel:'Spacing'})).holes.map((b:NativeBore)=>b.treeName),holes.map(b=>b.treeName));
  assert.deepEqual((await query({parameter:'Left'})).holes.map((b:NativeBore)=>b.treeName),['Hole 0','Hole 2']);
  assert.deepEqual((await query({parameter:'Right'})).holes.map((b:NativeBore)=>b.treeName),['Hole 1','Hole 3']);
  const feature=await query({feature:'tool1'});
  assert.deepEqual(feature.holes[0].positionDriver,holes[1].positionDriver);
  assert.deepEqual([feature.manualBores,feature.manualDiameterCount,feature.manualRecessDepthCount,
    feature.pairedSitesWithPositionInputs,feature.pairedSiteCount],[4,4,2,2,2]);
  const dimensions=structuredClone(holes);
  dimensions[0].diameterDriver={featureId:'cut0',parameter:'Left',scale:0.4,value:10,offset:0};
  dimensions[2].depthDriver={featureId:'cut2',parameter:'Left',scale:0.4,value:10,offset:2,depth:6};
  const mixed=await publish(dimensions);
  const selected=await mixed({parameter:'Right'});
  assert.deepEqual([selected.holes.length,selected.manualBores,selected.manualDiameterCount,selected.manualRecessDepthCount,
    selected.pairedSitesWithPositionInputs,selected.pairedSiteCount],[2,3,3,1,2,2]);
  delete dimensions[3].floorDepthMm;
  const incomplete=await publish(dimensions);
  assert.equal((await incomplete({feature:'tool0'})).manualRecessDepthCount,undefined);
  const ordinary=await publish(holes.map(({seatRole,seatMate,positionDriver,...b})=>b));
  const legacy=await ordinary({feature:'tool0'});
  assert.equal(legacy.manualBores,4);
  for (const key of ['manualDiameterCount','manualRecessDepthCount','pairedSitesWithPositionInputs','pairedSiteCount'])
    assert.ok(!(key in legacy));
  const ambiguous=await query({treeName:'Repeated'});
  assert.equal(ambiguous.treeState,'ambiguous');
  assert.equal(ambiguous.publishedInputs,undefined);
  assert.ok(ambiguous.treeMatches.every((b:object)=>!('positionInputs' in b || 'positionDriver' in b)));
  for (const change of [{seatMate:2},{positionDriver:undefined},{sketchCenterMm:[10,14]},
    {positionDriver:{...holes[2].positionDriver!,toolOrdinal:2}},
    {positionDriver:{...holes[2].positionDriver!,x:{...term('Pitch',-1),offset_mm:20}}}]) {
    const invalid=await publish(holes.map((b,i)=>i===2?{...b,...change}:b));
    const owner=await invalid({treeName:'Hole 0'});
    assert.equal(owner.treeMatches[0].positionDriver,undefined);
    assert.equal(owner.publishedInputs,undefined);
    assert.deepEqual((await invalid({parameter:'Left'})).holes,[]);
  }
  const collision=await publish(holes,'A');
  const collided=(await collision({treeName:'Hole 0'})).treeMatches[0];
  assert.equal(collided.positionDriver,undefined);
  assert.deepEqual(collided.positionInputs,[{name:'Pitch',root:'Spacing',axes:['x','y'],pairCount:2}]);
  const conflicted=await collision({parameter:'Pitch'});
  assert.deepEqual([conflicted.pairedSitesWithPositionInputs,conflicted.pairedSiteCount,conflicted.holes.length],[2,2,4]);
  assert.deepEqual((await collision({parameter:'Left'})).roots,[]);
  assert.deepEqual((await collision({parameter:'Right'})).holes,[]);
  const tools=structuredClone(holes);
  for (const [i,b] of tools.entries()) {
    b.boreSource!.cut.id=b.positionDriver!.featureId='cut3';
    b.boreSource!.toolOrdinal=b.positionDriver!.toolOrdinal=i+2;
  }
  const operands=await publish(tools);
  assert.deepEqual((await operands({feature:'cut3'})).holes.map((b:NativeBore)=>b.positionDriver?.toolOrdinal),[2,3,4,5]);
  tools[2].boreSource!.toolOrdinal=tools[2].positionDriver!.toolOrdinal=2;
  const duplicate=await publish(tools);
  assert.equal((await duplicate({treeName:'Hole 0'})).treeMatches[0].positionDriver,undefined);
  const independent=structuredClone(holes);
  independent[1].positionDriver={featureId:'cut1',x:{...term('Right',1),offset_mm:5}};
  independent[3].positionDriver={featureId:'cut3',y:{...term('Right',-1),offset_mm:25}};
  delete independent[2].positionDriver;
  const partial=await publish(independent);
  assert.deepEqual((await partial({treeName:'Hole 1'})).treeMatches[0].positionInputs,
    [{name:'Right',root:'Left',axes:['x'],pairCount:1}]);
  const missing=await partial({parameter:'Pitch'});
  assert.deepEqual([missing.pairedSitesWithPositionInputs,missing.pairedSiteCount,missing.holes],[1,2,[]]);

  // Keep the first seat. The other two cuts are independent, on different planes.
  const sites=structuredClone(holes);
  const through=sites[1], blind=sites[3];
  for (const b of [through,blind]) {
    delete b.seatRole;
    delete b.seatMate;
    b.positionSketch=b.treeName+' placement';
  }
  through.sketchInPart={originMm:[12,5,7],x:[0.6,0.8,0],y:[0,0,1]};
  through.positionDriver={standalone:true,featureId:'cut1',x:term('Pitch',1.5),y:term('Pitch',1)};
  blind.positionDriver={standalone:true,featureId:'cut3',y:{terms:[term('Pitch',-2),term('Right',0.5)],offset_mm:30}};
  const combined=await publish(sites);
  const all=await combined({parameter:'Pitch'});
  assert.deepEqual([all.pairedSiteCount,all.pairedSitesWithPositionInputs],[1,1]);
  assert.deepEqual(all.holes.map((b:{boreStep:number})=>b.boreStep),[1,2,3,4]);
  for (const b of all.holes) {
    const input=b.positionInputs.find((p:{name:string})=>p.name==='Pitch');
    assert.deepEqual([input.root,input.pairCount,input.standaloneCount],['Spacing',1,2]);
  }
  assert.deepEqual(all.holes[0].positionInputs[1],{name:'Left',root:'A',axes:['x'],pairCount:1});
  const sole={name:'Right',root:'Left',axes:['y'],pairCount:0,standaloneCount:1};
  assert.deepEqual((await combined({parameter:'Right'})).holes.map((b:NativeBore)=>b.treeName),[blind.treeName]);
  for (const [i,b] of [[1,through],[3,blind]] as const) {
    for (const feature of [b.boreSource!.cut.id,b.boreSource!.cutter.id]) {
      const direct=await combined({feature});
      assert.deepEqual(direct.holes,[all.holes[i]]);
    }
    for (const treeName of [b.treeName,b.positionSketch]) {
      const reverse=await combined({treeName}), [match]=reverse.treeMatches;
      assert.deepEqual([match.treeName,match.positionSketch,match.boreStep],[b.treeName,b.positionSketch,i+1]);
      assert.deepEqual(match.boreSource,b.boreSource);
      assert.deepEqual(match.positionDriver,b.positionDriver);
      assert.deepEqual(match.positionInputs,all.holes[i].positionInputs);
      assert.deepEqual(reverse.publishedInputs,i===1?[parameters[0]]:[parameters[0],parameters[2]]);
      assert.ok(!('seatRole' in match || 'seatMate' in match));
    }
  }
  const single=await publish([blind]);
  const singleHit=await single({treeName:blind.positionSketch});
  assert.deepEqual(singleHit.treeMatches[0].positionInputs,[{...sole,name:'Pitch',root:'Spacing'},sole]);
  assert.ok(singleHit.editScope && !('pairedSiteCount' in await single({parameter:'Right'})));

  for (const marker of [true,false]) {
    const flagged=structuredClone(holes);
    Object.assign(flagged[0].positionDriver!,{standalone:marker});
    const invalid=await publish(flagged);
    assert.deepEqual((await invalid({parameter:'Pitch'})).holes,[]);
    assert.equal((await invalid({treeName:'Sketch 2'})).treeMatches[0].positionInputs,undefined);
  }
  const unmarked=await publish(holes.map(({seatRole,seatMate,...b})=>b));
  assert.deepEqual((await unmarked({parameter:'Pitch'})).holes,[]);
  const falseMarker=structuredClone(through);
  Object.assign(falseMarker.positionDriver!,{standalone:false});
  for (const change of [{positionDriver:falseMarker.positionDriver},
    {seatRole:'through' as const},{seatMate:4},{localSegment:true},{wallCount:2},
    {boreKind:'local-through' as const},{boreSource:undefined},{boreSource:blind.boreSource},
    {boreSource:{...through.boreSource!,toolOrdinal:2}},{sketchCenterMm:[15,0]},
    {sketchInPart:{...through.sketchInPart,y:[0.6,0.8,0]}},
    {positionDriver:{...through.positionDriver,y:{terms:[term('Pitch',1)],offset_mm:0}}}]) {
    const broken=await publish(sites.map((b,i)=>i===1?{...b,...change}:b));
    const rejected=await broken({parameter:'Pitch'});
    assert.deepEqual([rejected.holes,rejected.roots],[[],[]],JSON.stringify(change));
    assert.equal((await broken({treeName:through.treeName})).treeMatches[0].positionInputs,undefined);
  }
  const drift=await publish(sites.map(b=>b===through?{...b,sketchCenterMm:[16,10]}:b));
  const surviving=await drift({treeName:blind.positionSketch});
  assert.deepEqual(surviving.publishedInputs,[parameters[2]]);
  assert.deepEqual(surviving.treeMatches[0].positionInputs,[sole]);
  assert.equal(surviving.treeMatches[0].positionDriver,undefined);
  assert.deepEqual((await drift({parameter:'Left'})).holes.map((b:NativeBore)=>b.treeName),['Hole 0','Hole 2']);
  const operandsOnly=structuredClone([through,blind]);
  for (const [i,b] of operandsOnly.entries()) {
    b.boreSource!.cut.id=b.positionDriver!.featureId='cut3';
    b.boreSource!.toolOrdinal=b.positionDriver!.toolOrdinal=i+2;
  }
  const byOperand=await publish(operandsOnly);
  const located=(await byOperand({treeName:blind.positionSketch})).treeMatches[0];
  assert.deepEqual([located.sourceId,located.ordinal,located.positionInputs[0].standaloneCount],['cut3',3,2]);
  operandsOnly[1].boreSource!.toolOrdinal=operandsOnly[1].positionDriver!.toolOrdinal=2;
  const duplicateOperand=await publish(operandsOnly);
  assert.deepEqual((await duplicateOperand({parameter:'Pitch'})).holes,[]);
});
