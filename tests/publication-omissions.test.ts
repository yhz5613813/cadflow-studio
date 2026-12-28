import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { Builds, encodePublication, verifiedCapture } from '../server/builds.js';
import { designContextRoutes, frozenDesign, frozenPublication, observedDesign } from '../server/design-context.js';
import { DESIGN_INLINE_BYTES as limit, readDesignManifest } from '../server/design-storage.js';
import { Events } from '../server/events.js';
import { History } from '../server/history.js';
import { bindPart } from '../server/relations.js';
import { Store, jsonWrite } from '../server/storage.js';
import { parseDesignRecord } from '../shared/design-record.js';
import { bridgePayload, notebookServer } from './notebook-feedback-fixture.js';

const sha = (data:string) => createHash('sha256').update(data).digest('hex');

test('STEP bridge records only evidence actually removed at a reduced resource limit',()=>{
  for (const key of ['patterns','exact_slopes','prism_stock','stock','heading_ids']) {
    const record={source_sha256:sha('STEP'),design_capture:{version:1,analysis:4,parameters:['D'],[key]:['x'.repeat(128)]}};
    for (const delta of [0,1]) {
      const payload=bridgePayload(record,false,delta,limit);
      assert.ok(Buffer.byteLength(payload)<=limit);
      const saved=JSON.parse(payload);
      assert.equal(saved.trim,delta ? key : undefined);
      assert.deepEqual(saved.design_capture.parameters,['D']);
      assert.equal(key in saved.design_capture,!delta);
    }
  }
});

test('only over-budget publications report dropped evidence, counting both notebook encodings in UTF-8',()=>{
  for (const notebook of [false,true]) for (const delta of [-1,0,1]) {
    const capture={parameters:['厚度'],stock:{step:'A'.repeat(2000)}};
    const manifest={design_capture:capture,padding:'模型'};
    const record=notebook ? {manifest} : manifest;
    const size=()=>Buffer.byteLength(JSON.stringify(record));
    manifest.padding+='x'.repeat(limit+delta-size());
    const encoded=encodePublication(record,capture,[],limit);
    const saved=JSON.parse(encoded);
    const actual=notebook ? saved.manifest : saved;
    assert.ok(size()<=limit);
    assert.equal(actual.trim,delta>0 ? 'stock' : undefined);
    assert.equal(!!actual.design_capture.stock,delta<=0);
    assert.deepEqual(actual,manifest);
  }
});

for (const mode of ['small','compact','overflow','bridge','oversized','legacy','fallback','forged','invalid-size'] as const) test('notebook archive and pointer agree: '+mode,async t=>{
  const app=await notebookServer(mode==='bridge',mode==='bridge' ? 'overflow' : mode);
  t.after(()=>app.close());
  const response=await fetch(app.url+'/api/projects/'+app.target.id+'/parametric/publish',{
    method:'POST',headers:{'content-type':'application/json'},body:'{}'});
  assert.equal(response.status,202,await response.text());
  await app.done;
  const job=JSON.parse(await fs.readFile(path.join(app.notebook,'job.json'),'utf8'));
  if(mode==='forged'||mode==='invalid-size'){
    assert.equal(job.state,'failed');
    assert.match(job.error,mode==='forged' ? /设计归档|design_archive/ : /64 MiB/);
    assert.deepEqual(await app.history.publications(app.target.id),[]);
    return;
  }
  assert.equal(job.state,'succeeded',job.error);
  const pointer=await fs.readFile(path.join(app.notebook,'published.json'),'utf8');
  const publication=JSON.parse(pointer);
  const archive=await fs.readFile(path.join(app.notebook,'exports',path.basename(path.dirname(publication.source)),'cylinder.build.json'),'utf8');
  const {manifest}=publication;
  assert.deepEqual(job.published,publication);
  assert.ok(Buffer.byteLength(pointer)<=limit && Buffer.byteLength(archive)<=limit);
  assert.equal(pointer,JSON.stringify(publication));
  assert.equal(archive,JSON.stringify(manifest,null,Buffer.byteLength(JSON.stringify(manifest,null,2))<=limit ? 2 : 0));
  if (mode==='compact') assert.equal(Buffer.byteLength(pointer),limit);
  if(mode==='fallback'){
    assert.equal(manifest.design_status,'too-large');
    assert.ok(['design_archive','design_record','design_capture','native_tree'].every(key=>!(key in manifest)));
    const step=await app.history.file(app.target.id,job.revision,publication.source);
    assert.equal(createHash('sha256').update(step).digest('hex'),manifest.source_sha256);
    const state=await (await fetch(app.url+'/api/projects/'+app.target.id+'/parametric')).json();
    assert.equal(state.job.designFeedback.status,'too-large');
    return;
  }
  if (mode==='oversized'||mode==='overflow'||mode==='bridge') {
    assert.ok(manifest.design_archive);
    const state=await (await fetch(app.url+'/api/projects/'+app.target.id+'/parametric')).json();
    assert.deepEqual(state.published,publication);
    assert.deepEqual(state.job.published,publication);
    if(mode==='bridge'){
      assert.deepEqual(state.designFeedback.capture.retained,['heading_ids']);
      assert.deepEqual(state.designFeedback.capture.omitted,['patterns']);
    }else assert.equal(state.designFeedback,undefined);
    assert.ok(['design_record','design_capture','native_tree'].every(key=>!(key in manifest)));
    const read=(file:string)=>app.history.file(app.target.id,job.revision,file);
    const directory=path.posix.dirname(publication.source);
    const full=await readDesignManifest(await read('parametric/published.json'),directory,read,true);
    const build=await readDesignManifest(await read(directory+'/cylinder.build.json'),directory,read);
    const restored=JSON.parse(build.toString());
    assert.deepEqual(JSON.parse(full.toString()).manifest,restored);
    assert.equal(restored.design_record.root,'body');
    assert.deepEqual(restored.design_capture?.heading_ids,['body']);
    assert.equal(restored.trim,mode==='bridge' ? 'patterns' : undefined);
    if(mode==='oversized')assert.ok(restored.native_tree.padding.length>limit);
    const step=await read(publication.source);
    assert.equal(createHash('sha256').update(step).digest('hex'),manifest.source_sha256);
    if(mode==='oversized'){
      const releases=await app.history.publications(app.target.id);
      const frozen=await frozenPublication(app.history,app.target.id,releases[0],releases);
      const design=await frozenDesign(frozen);
      assert.ok(design);
      const observations=await observedDesign(frozen,design);
      assert.deepEqual(observations?.observedHeadingIds,['body']);
    }
    return;
  }
  assert.equal(manifest.design_archive,undefined);
  assert.equal(manifest.trim,mode==='legacy' ? 'heading_ids' : undefined);
  assert.deepEqual(manifest.design_capture?.heading_ids,mode==='small'||mode==='compact' ? ['body'] : undefined);
});

test('successive omissions preserve the remaining parameter and workplane evidence',()=>{
  const capture={parameters:['H'],workplanes:[{id:'W'}],prism_stock:{step:'A'.repeat(200)},
    patterns:[],exact_slopes:[{ratio:'1/3'}],heading_ids:['body']};
  const manifest={design_capture:capture,padding:''};
  manifest.padding='x'.repeat(limit-Buffer.byteLength(JSON.stringify({design_capture:{parameters:['H'],workplanes:[{id:'W'}]},
    trim:'prism_stock,patterns,exact_slopes,heading_ids',padding:''})));
  const saved=JSON.parse(encodePublication(manifest,capture,[],limit));
  assert.equal(saved.trim,'prism_stock,patterns,exact_slopes,heading_ids');
  assert.deepEqual(saved.design_capture,{parameters:['H'],workplanes:[{id:'W'}]});
});

for (const multi of [false,true]) test(`publish and design retain stock on the selected STEP (multi=${multi})`,async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'studio-omissions-'));
  const store=new Store(dir), history=new History(store), events=new Events(), builds=new Builds(store,history,events);
  await store.init();
  const root=await store.createProject('fixture'), part=await store.createPart(root.id,'body');
  const id=part.id, client='test', run=randomUUID(), source='body.py', script='import cadflow\n';
  const model='cut.stp', bytes='selected STEP', hash=sha(bytes);
  const work=path.join(dir,'build-work',run), privateDir=path.join(store.projectRoot(id),'builds',run);
  const app=express();
  designContextRoutes(app,history);
  const server=app.listen(0,'127.0.0.1');
  t.after(async()=>{
    server.closeAllConnections();
    server.close();
    await builds.dispose();
    events.dispose();
    await fs.rm(dir,{recursive:true,force:true});
  });
  await bindPart(store,root.id,client,{partId:part.partId!});
  await fs.writeFile(path.join(store.workspace(id),source),script);
  const revision=(await history.snapshot(id,'before')).id;
  const frame={origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const node=(id:string,op:string,params:object,...inputs:string[])=>({id,op,params,inputs,id_source:'auto',frame,parameter_refs:{}});
  const design_record=parseDesignRecord({version:2,engine:'Model',root:'cut',parameters:[],nodes:[
    node('base','box',{width:30,depth:20,height:10}),node('blank','fillet',{radius:1},'base'),
    node('tool','cylinder',{radius:4,height:15}),{...node('cut','cut',{},'blank','tool'),label:'Mounting hole'}]});
  const step=await fs.readFile(new URL('./fixtures/stepped-boss.step',import.meta.url),'base64');
  const design_capture={version:1,analysis:4,parameters:[],heading_ids:['cut'],stock:{node:'blank',step}};
  const preview={source_sha256:hash,design_record,design_capture,native_tree:{padding:''}};
  preview.native_tree.padding='x'.repeat(limit-Buffer.byteLength(JSON.stringify(preview)));
  const payload=multi ? bridgePayload({...preview,native_tree:{},design_capture:{...design_capture,
    patterns:[{op:'linear_pattern_rsolidlist',outputs:['first','next']}]}},false,1,limit) : JSON.stringify(preview);
  const artifacts=(multi ? ['sibling.step',model] : [model]).map(path=>({path,size:bytes.length,hash}));
  await jsonWrite(path.join(privateDir,'run.json'),{id:run,source,sourceHash:sha(script),revision,engine:'cadflow',state:'succeeded',artifacts});
  await jsonWrite(path.join(privateDir,'capture.json'),{[model]:sha(payload)});
  if (multi) {
    const siblingTrim: import('../shared/types.js').CaptureField[]=[];
    await verifiedCapture(path.join(privateDir,'capture.json'),'sibling.step',Buffer.from(payload),
      design_capture,design_record,[],undefined,hash,siblingTrim);
    assert.deepEqual(siblingTrim,[]);
  }
  await fs.mkdir(path.join(work,'.cadflow-preview'),{recursive:true});
  await fs.writeFile(path.join(work,'.cadflow-preview',hash+'.json'),payload);
  await fs.writeFile(path.join(work,source),script);
  for (const file of artifacts) await fs.writeFile(path.join(work,file.path),bytes);
  const receipt=await builds.publish(id,run,false,{primaryModel:model});
  const expected={stepPath:model,sha256:hash,reason:'publication-size-limit',retained:['stock','heading_ids'],
    omitted:['patterns'],missingEvidenceFor:['native pattern editing']};
  assert.equal(receipt.designFeedback?.status,multi ? 'partial' : 'captured');
  assert.deepEqual(receipt.designFeedback.capture,multi ? expected : undefined);
  const read=(file:string)=>history.file(id,receipt.revision!,file);
  const directory='builds/'+run;
  const index=await read(directory+'/studio-build-manifest.json');
  assert.ok(JSON.parse(index.toString()).design_archive);
  const expanded=await readDesignManifest(index,directory,read);
  assert.deepEqual(JSON.parse(expanded.toString()).design_capture.stock,design_capture.stock);
  assert.deepEqual((await builds.publish(id,run)).designFeedback,receipt.designFeedback);
  const query=new URLSearchParams({client,partId:part.partId!,revision:receipt.revision!});
  const response=await fetch('http://127.0.0.1:'+(server.address() as AddressInfo).port+'/api/projects/'+root.id+'/target/design?'+query);
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.available,true);
  assert.deepEqual(result.capture,multi ? {...expected,stepPath:'body.step'} : undefined);
});
