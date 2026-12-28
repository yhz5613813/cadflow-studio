import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Builds, encodePublication, verifiedCapture } from '../server/builds.js';
import { frozenDesign, frozenPublication, observedDesign } from '../server/design-context.js';
import { manifestReader, modelRecord } from '../server/native-export.js';
import { checkSelection } from '../server/native-plugins.js';
import { offeredToken } from './native-selection.js';
import { Events } from '../server/events.js';
import { History } from '../server/history.js';
import { Store, jsonWrite } from '../server/storage.js';
import { parseDesignRecord, type ObservedPattern } from '../shared/design-record.js';

function patternBuild() {
  const frame={origin:[2,-8,4],x_axis:[0.6,0.8,0],y_axis:[0,0,1],z_axis:[0.8,-0.6,0]} satisfies ObservedPattern['frame'];
  const node=(id:string,op:string,params:object,...inputs:string[])=>({id,op,params,inputs,id_source:'auto',frame,parameter_refs:{}});
  const pitch={name:'Pitch',value:8,unit:'mm'};
  const line:ObservedPattern={op:'linear_pattern_rsolidlist',seed:'drill',outputs:['first','next','last'],
    count:3,frame,direction:[-3,4,0],spacing:{mm:8,direct:'Pitch'}};
  const ring:ObservedPattern={op:'radial_pattern_rsolidlist',seed:'other',outputs:['zero','turn'],
    count:2,frame,center:[2,-1,3],axis:[0,0,-2],total_rotation_angle:287};
  const tool={radius:1,height:12,axis:[0,0,1],bottom_face_center:[5,3,-2]};
  const design=parseDesignRecord({version:2,engine:'GraphSession',root:'result',parameters:[pitch],nodes:[
    node('stock','make_box_rsolid',{width:74,height:72,depth:6,bottom_face_center:[0,0,0]}),
    node('drill','make_cylinder_rsolid',tool),
    ...line.outputs.map((id,i)=>({...node(id,'make_translate_rshape',{vector:i ? [-4.8*i,6.4*i,0] : [0,0,0]},'drill'),...(i && {
      parameter_refs:{'vector.0':['Pitch'],'vector.1':['Pitch']},parameter_scales:{
        'vector.0':{op:'multiply',parameter:'Pitch',constant:-0.6*i},
        'vector.1':{op:'multiply',parameter:'Pitch',constant:0.8*i}}})})),
    node('other','make_cylinder_rsolid',{...tool,bottom_face_center:[15,0,-2]}),
    node('zero','make_translate_rshape',{vector:[0,0,0]},'other'),
    node('turn','make_rotate_rshape',{axis:ring.axis,origin:ring.center,angle:143.5},'other'),
    node('result','make_cut_rsolid',{tool_count:5},'stock',...line.outputs,...ring.outputs),
  ]});
  assert.ok(design);
  return {design,pitch,line,ring,claim:{version:1,analysis:4,control_analysis:2 as const,parameters:['Pitch'],patterns:[line,ring]}};
}

test('pattern capture keeps only complete witnessed calls and never promotes equal manual placements',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'studio-patterns-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const receipt=path.join(dir,'capture.json');
  const {design,pitch,line,ring,claim}=patternBuild();
  const {patterns,...plain}=claim;
  async function verify(capture:object,record=design) {
    const bytes=Buffer.from(JSON.stringify({design_record:record,design_capture:capture}));
    await jsonWrite(receipt,{'blank.step':createHash('sha256').update(bytes).digest('hex')});
    return verifiedCapture(receipt,'blank.step',bytes,capture,record,[pitch]);
  }
  assert.deepEqual(await verify(claim),claim);
  assert.deepEqual(await verify(plain),plain);
  for (const invalid of [
    [line,line], [{...line,cut:'result'}], [{...line,seed:'other'}], [{...line,count:2}],
    [{...line,outputs:['first','next','next']}], [{...line,outputs:['first','last','next']}],
    [{...line,outputs:['first','next','missing']}], [{...line,frame:{...line.frame,origin:[0,0,0]}}],
    [{...line,direction:[3,4,0]}], [{...line,spacing:{mm:8}}], [{...line,spacing:{mm:9,direct:'Pitch'}}],
    [{...line,spacing:{mm:8,direct:'Peer'}}], [{...ring,total_rotation_angle:360}],
    [{...ring,center:[0,0,0]}], [{...ring,axis:[0,0,2]}], [{...ring,outputs:['zero','last']}],
    [line,{...ring,count:'2'}], [null], [], 'manual',
  ]) assert.deepEqual(await verify({...claim,patterns:invalid}),plain);
  const peer={...design,parameters:[pitch,{...pitch,name:'Peer'}]};
  assert.deepEqual(await verify({...claim,patterns:[{...line,spacing:{mm:8,direct:'Peer'}}]},peer),plain);
  const uncertain=structuredClone(design);
  uncertain.nodes.find(n=>n.id==='last')!.untraced_parameters=['Pitch'];
  assert.deepEqual(await verify(claim,uncertain),plain);
  const legacy={...claim,control_analysis:1};
  assert.deepEqual(await verify(legacy),{version:1,analysis:4,parameters:['Pitch']});
  const stale=Buffer.from(JSON.stringify({design_record:design,design_capture:claim}));
  assert.equal(await verifiedCapture(receipt,'blank.step',stale,claim,design,[pitch]),undefined);
  const unchanged={...plain,heading_ids:['header']};
  for (const notebook of [false,true]) {
    const design_capture={...unchanged,patterns};
    const manifest={design_capture,padding:''};
    const envelope=notebook ? {manifest} : manifest;
    const budget=2*1024*1024;
    manifest.padding='x'.repeat(budget-Buffer.byteLength(JSON.stringify(envelope))+1);
    const full=JSON.stringify(envelope);
    assert.equal(encodePublication(envelope,design_capture),full);
    const saved=JSON.parse(encodePublication(envelope,design_capture,[],budget));
    assert.deepEqual((saved.manifest ?? saved).design_capture,unchanged);
    assert.deepEqual(manifest.design_capture,unchanged);
  }
});

test('only an original published build can attest to patterns in a frozen model',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'studio-published-patterns-'));
  const store=new Store(dir);
  await store.init();
  const history=new History(store), builds=new Builds(store,history,new Events());
  t.after(async()=>{await builds.dispose();await fs.rm(dir,{recursive:true,force:true});});
  const {id}=await store.createProject('Pattern');
  const root=store.workspace(id),run=randomUUID(),archive='builds/'+run,folder=path.join(store.projectRoot(id),archive);
  const {design,claim}=patternBuild();
  const source='plate.py',script='# ---- params: spacing ----\nPitch = 8\n', model='result.step',file='plate.step';
  const bytes=Buffer.from('selected graph'),sha=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
  const payload=Buffer.from(JSON.stringify({source_sha256:sha(bytes),design_record:design,design_capture:claim}));
  await fs.writeFile(path.join(root,source),script);
  const revision=(await history.snapshot(id,'Before build')).id;
  const work=path.join(dir,'build-work',run);
  await jsonWrite(path.join(folder,'run.json'),{id:run,source,sourceHash:sha(script),revision,engine:'cadflow',
    state:'succeeded',artifacts:[{path:model,size:bytes.length,hash:sha(bytes)}]});
  await jsonWrite(path.join(folder,'capture.json'),{[model]:sha(payload)});
  await fs.mkdir(path.join(work,'.cadflow-preview'),{recursive:true});
  await fs.writeFile(path.join(work,source),script);
  await fs.writeFile(path.join(work,model),bytes);
  await fs.writeFile(path.join(work,'.cadflow-preview',sha(bytes)+'.json'),payload);
  await builds.publish(id,run);
  const releases=await history.publications(id);
  const pub=await frozenPublication(history,id,releases[0],releases);
  const read=manifestReader(pub,root,file);
  const result=await modelRecord(root,file,bytes,archive,read);
  assert.deepEqual(result?.design,design);
  assert.deepEqual(result?.observedPatterns,claim.patterns);
  const input=async()=>({root,source:file,archive,revision:pub.release.id,bytes:Buffer.from(bytes),readPublished:read});
  const offered=await offeredToken(t,input);
  await checkSelection(input,offered);
  assert.equal((await modelRecord(root,file,bytes,archive,name=>read(name)))?.observedPatterns,undefined);
  assert.equal((await modelRecord(root,file,Buffer.from('changed'),archive,read))?.observedPatterns,undefined);
  const privateRun=JSON.parse(await fs.readFile(path.join(folder,'run.json'),'utf8'));
  privateRun.archivedDesign.manifestHash='0'.repeat(64);
  await jsonWrite(path.join(folder,'run.json'),privateRun);
  const unconfirmed=await modelRecord(root,file,bytes,archive,read);
  assert.equal(unconfirmed?.observedPatterns,undefined);
  assert.deepEqual(unconfirmed?.design,design);
  await assert.rejects(checkSelection(input,offered),{status:409});
});

test('a fixed GraphSession pattern needs a matching notebook archive even without declared sliders',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'studio-notebook-patterns-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=new Store(dir);
  await store.init();
  const history=new History(store),{id}=await store.createProject('Fixed pattern'),root=store.workspace(id);
  const {design,ring}=patternBuild();
  design.parameters=[];
  for (const node of design.nodes) {
    node.parameter_refs={};
    delete node.parameter_scales;
  }
  const claim={version:1,analysis:4,parameters:[],patterns:[ring]};
  const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
  const script='import cadflow\n',source='parametric/part.py',bytes=Buffer.from('fixed model');
  const manifest={template:'blank',notebook_sha256:sha(script),source_sha256:sha(bytes),parameters:{},
    design_record:design,design_capture:claim};
  const receipt=path.join(dir,'capture.json'),payload=Buffer.from(JSON.stringify(manifest));
  await jsonWrite(receipt,{'blank.step':sha(payload)});
  assert.deepEqual(await verifiedCapture(receipt,'blank.step',payload,claim,design,[]),claim);
  await fs.mkdir(path.join(root,'parametric'),{recursive:true});
  await fs.writeFile(path.join(root,source),script);
  for (const matching of [true,false]) {
    const requestId=randomUUID(),archive='parametric/exports/'+requestId;
    await jsonWrite(path.join(root,'parametric/published.json'),{template:'blank',source:archive+'/blank.step',manifest});
    await jsonWrite(path.join(root,archive,'blank.build.json'),matching ? manifest : {...manifest,design_capture:undefined});
    const prior=(await history.publications(id))[0];
    await history.publish(id,{requestId,primarySource:source,sources:[source],archive},new Map([['part.step',bytes]]),prior?.id ?? null);
    const releases=await history.publications(id);
    const publication=await frozenPublication(history,id,releases[0],releases);
    const model=await modelRecord(root,'part.step',bytes,archive,manifestReader(publication,root,'part.step'));
    assert.deepEqual(model?.observedPatterns,matching ? [ring] : undefined);
    assert.equal(model?.observedParameters,undefined);
    assert.deepEqual(model?.design,design);
  }
});

test('a publication above 2 MiB retains stock until the byte budget requires trimming',()=>{
  const claim = {version:1,analysis:2,parameters:['Bore']};
  for (const notebook of [false,true]) {
    const design_capture = {...claim,stock:{node:'base',step:'A'.repeat(512*1024)}};
    const manifest = {design_capture,design_record:{version:2,root:'cut'}};
    const publication = notebook ? {manifest} : manifest;
    const small = encodePublication(publication,design_capture);
    assert.match(small,/"stock"/);
    const large = {...publication,meta:'模'.repeat(600000)};
    const full = JSON.stringify(large);
    const budget = 2*1024*1024;
    assert.ok(full.length < budget && Buffer.byteLength(full) > budget);
    assert.equal(encodePublication(large,design_capture),full);
    const text = encodePublication(large,design_capture,[],budget);
    assert.ok(Buffer.byteLength(text)<budget);
    const saved = JSON.parse(text);
    assert.deepEqual(notebook ? saved.manifest.design_capture : saved.design_capture,claim);
    assert.deepEqual(manifest.design_capture,claim);
    assert.deepEqual((saved.manifest ?? saved).design_record,manifest.design_record);
  }
});

test('a preview flag alone cannot claim source coverage or transfer it to a different export', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'studio-capture-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const receipt = path.join(dir,'capture.json');
  const declared = [{name:'Bore',value:8}];
  const claim = {version:1,analysis:4,parameters:['Bore']};
  const record = {version:2,engine:'Model',root:'tool',parameters:[...declared,{name:'sidecar',value:8}],
    nodes:[{id:'tool',id_source:'auto',op:'cylinder',inputs:[],params:{radius:4,height:12},
      frame:{origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]},parameter_refs:{radius:['Bore']}}]};
  const bytes = Buffer.from(JSON.stringify({design_capture:claim,design_record:record}));
  const design = parseDesignRecord(record);
  assert.ok(design);
  const verify = (model='part.step',payload=bytes)=>verifiedCapture(receipt,model,payload,claim,design,declared);
  assert.equal(await verify(),undefined);
  await fs.writeFile(receipt,JSON.stringify({'part.step':createHash('sha256').update(bytes).digest('hex')}));
  assert.deepEqual(await verify(),claim);
  for (const analysis of [undefined,0,1,2,3,5,true,'1','2','3','4']) {
    const legacy = {...claim,analysis};
    const payload = Buffer.from(JSON.stringify({design_capture:legacy,design_record:record}));
    await fs.writeFile(receipt,JSON.stringify({'part.step':createHash('sha256').update(payload).digest('hex')}));
    assert.equal(await verifiedCapture(receipt,'part.step',payload,legacy,design,declared),undefined);
    assert.equal(await verifiedCapture(receipt,'part.step',payload,claim,design,declared),undefined);
  }
  await fs.writeFile(receipt,JSON.stringify({'part.step':createHash('sha256').update(bytes).digest('hex')}));
  assert.equal(await verify('copy.step'),undefined);
  assert.equal(await verify('part.step',Buffer.from(bytes.toString().replace('"radius":["Bore"]',''))),undefined);
  assert.equal(await verifiedCapture(receipt,'part.step',bytes,claim,design,[...declared,{name:'missing',value:8}]),undefined);
  assert.equal(await verifiedCapture(receipt,'part.step',bytes,{version:1,analysis:4,parameters:['sidecar']},design,declared),undefined);
});

test('stock needs the receipted pre-placement node and bounded STEP bytes', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'studio-stock-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const receipt = path.join(dir,'receipt.json');
  const parameters = [{name:'Bore',value:8}];
  const frame = {origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const node = (id:string,op:string,params:object,...inputs:string[]) =>
    ({id,op,params,inputs,id_source:'auto',frame,parameter_refs:{}});
  const nodes = [node('block','box',{width:30,depth:24,height:10}),node('blank','fillet',{radius:1},'block'),
    node('placed','translate',{x:3,y:2,z:1},'blank'),node('tool','cylinder',{radius:4,height:14}),
    node('drill','translate',{x:12,y:11,z:-1},'tool'),node('part','cut',{},'placed','drill')];
  const coverage = {version:1,analysis:4,parameters:['Bore']};
  const step = Buffer.from('ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n').toString('base64');
  const stock = {node:'blank',step};
  const omitted:import('../shared/types.js').CaptureField[]=[];
  async function verify(value:object, signed=true, workplanes?:unknown, declared=parameters) {
    const design = parseDesignRecord({version:2,engine:'Model',root:nodes.at(-1)!.id,nodes,parameters});
    assert.ok(design);
    const claim = {...coverage,parameters:declared.map(p=>p.name),stock:value,...(workplanes!==undefined && {workplanes})};
    const payload = Buffer.from(JSON.stringify({design_capture:claim,design_record:design}));
    if (signed) await jsonWrite(receipt,{'model.step':createHash('sha256').update(payload).digest('hex')});
    return verifiedCapture(receipt,'model.step',payload,claim,design,declared,undefined,undefined,omitted);
  }
  assert.equal(await verify(stock,false),undefined);
  assert.deepEqual(await verify(stock),{...coverage,stock});
  const limit=8*1024*1024;
  const envelope=Buffer.from(step,'base64').toString();
  const sized=(size:number)=>({...stock,step:Buffer.from(envelope.replace('DATA;', 'DATA;'+' '.repeat(size-envelope.length))).toString('base64')});
  const exact=sized(limit), over=sized(limit+1);
  assert.equal(exact.step.length,over.step.length);
  assert.deepEqual(await verify(exact),{...coverage,stock:exact});
  assert.equal(await verify(over,false),undefined);
  assert.deepEqual(omitted,[]);
  assert.deepEqual(await verify(over),coverage);
  assert.deepEqual(omitted,['stock']);
  const plane = {id:'plane:1',label:'斜面',features:['block','blank']};
  assert.equal(await verify(stock,true,undefined,[]),undefined);
  assert.equal(await verify(stock,true,[],[]),undefined);
  assert.deepEqual(await verify(stock,true,[plane],[]),{...coverage,parameters:[],workplanes:[plane]});
  await assert.rejects(verify(stock,true,[{...plane,label:'a\u0085b'}],[]),{status:422});
  assert.equal(await verify(stock,false,[{...plane,label:'invented'}],[]),undefined);
  assert.equal(await verify(stock,false,[plane]),undefined);
  assert.deepEqual(await verify(stock,true,[plane]),{...coverage,stock,workplanes:[plane]});
  assert.deepEqual(await verify({...stock,node:'placed'},true,[plane]),{...coverage,workplanes:[plane]});
  for (const invalid of [null,{},[{...plane,features:['missing']}],[{...plane,label:' '}],
    [{...plane,label:'模'.repeat(257)}],[{...plane,id:'block'}],[{...plane,features:[]}],
    [plane,{...plane,features:['tool']}],[plane,{...plane,id:'plane:2'}]]) {
    await assert.rejects(verify(stock,true,invalid),{status:422});
  }
  for (const invalid of [{...stock,node:'placed'},{...stock,extra:true},{...stock,step:step+'!'},
    {...stock,step:Buffer.alloc(512*1024+1).toString('base64')}]) assert.deepEqual(await verify(invalid),coverage);
  nodes.push(node('scaled','scale',{factor:2,center:[0,0,0]},'part'));
  assert.deepEqual(await verify(stock),coverage);
});

test('only a receipted script blank survives publication without any driver evidence', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'studio-manual-stock-'));
  const store = new Store(dir);
  await store.init();
  const history = new History(store), builds = new Builds(store,history,new Events());
  t.after(async()=>{ await builds.dispose(); await fs.rm(dir,{recursive:true,force:true}); });
  const {id} = await store.createProject('Manual');
  const root=store.workspace(id), requestId=randomUUID(), archive='builds/'+requestId;
  const privateDir=path.join(store.projectRoot(id),archive);
  const sha=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
  const source='body.py', script='import cadflow\n', model='cut.stp', file='body.step';
  const blank=await fs.readFile(new URL('./fixtures/stepped-boss.step',import.meta.url));
  const bytes=Buffer.from('selected model'), hash=sha(bytes);
  const frame={origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const node=(id:string,op:string,params:object,...inputs:string[])=>({id,op,params,inputs,id_source:'auto',frame,parameter_refs:{}});
  const design=parseDesignRecord({version:2,engine:'Model',root:'cut',parameters:[],nodes:[
    node('base','box',{width:30,depth:20,height:10}),node('blank','fillet',{radius:1},'base'),
    node('tool','cylinder',{radius:4,height:15}),{...node('cut','cut',{},'blank','tool'),label:'Mounting hole'}]});
  assert.ok(design);
  const stock={node:'blank',step:blank.toString('base64')};
  const claim={version:1,analysis:4,parameters:[],stock};
  const receipt=path.join(privateDir,'capture.json');
  const payload=async (capture:object,extra:object={})=>{
    const raw=Buffer.from(JSON.stringify({source_sha256:hash,design_record:design,design_capture:capture,...extra}));
    await jsonWrite(receipt,{[model]:sha(raw)});
    return raw;
  };
  const verify=(raw:Buffer,capture:object,modelHash=hash)=>verifiedCapture(receipt,model,raw,capture,design,[],undefined,modelHash);
  for (const bad of [{analysis:3},{version:2},{control_analysis:2},{control_analysis:null},{unknown:true},
    {stock:{...stock,node:'tool'}},{stock:{...stock,extra:true}},{stock:{...stock,step:stock.step+'!'}},
    {stock:{...stock,step:Buffer.from('ISO-10303-21;END-ISO-10303-21;').toString('base64')}},
    {stock:{...stock,step:Buffer.alloc(8*1024*1024+1).toString('base64')}}]) {
    const invalid={...claim,...bad};
    assert.equal(await verify(await payload(invalid),invalid),undefined);
  }
  for (const extra of [{design_status:'failed'},{source_sha256:sha('foreign')},{template:'blank'},{notebook_sha256:sha(script)}])
    assert.equal(await verify(await payload(claim,extra),claim),undefined);
  assert.equal(await verify(await payload(claim,{source_sha256:sha(blank)}),claim,sha(blank)),undefined);
  const plane={id:'plane:1',label:'Fixture',features:['base']};
  const display={...claim,heading_ids:['cut'],workplanes:[plane]};
  const displayed=await payload(display);
  assert.deepEqual(await verify(displayed,display),display);
  const {stock:_stock,...metadata}=display;
  assert.deepEqual(await verifiedCapture(receipt,model,displayed,display,design,[]),metadata);
  assert.deepEqual(await verifiedCapture(receipt,model,displayed,display,design,[],[],hash),metadata);
  const raw=await payload(claim);
  assert.equal(await verifiedCapture(receipt,model,raw,claim,design,[]),undefined);
  assert.equal(await verifiedCapture(receipt,model,raw,claim,design,[],[],hash),undefined);
  assert.equal(await verifiedCapture(receipt,model,raw,claim,design,[{name:'D',value:8}],undefined,hash),undefined);
  assert.equal(await verifiedCapture(receipt,'foreign.step',raw,claim,design,[],undefined,hash),undefined);
  assert.equal(await verify(Buffer.concat([raw,Buffer.from(' ')]),claim),undefined);
  assert.equal(await verify(raw,display),undefined);
  await fs.writeFile(path.join(root,source),script);
  async function stage(run:string,baseRevision?:string,other?:Buffer,capture=raw) {
    const revision=(await history.snapshot(id,'Before build')).id;
    const work=path.join(dir,'build-work',run), record=path.join(store.projectRoot(id),'builds',run);
    const artifacts=[{path:model,size:bytes.length,hash}];
    if (other) artifacts.unshift({path:'other.step',size:other.length,hash:sha(other)});
    await jsonWrite(path.join(record,'run.json'),{id:run,source,sourceHash:sha(script),revision,baseRevision,
      engine:'cadflow',state:'succeeded',artifacts});
    await jsonWrite(path.join(record,'capture.json'),{[model]:sha(capture)});
    await fs.mkdir(path.join(work,'.cadflow-preview'),{recursive:true});
    await fs.writeFile(path.join(work,source),script);
    await fs.writeFile(path.join(work,model),bytes);
    if (other) await fs.writeFile(path.join(work,'other.step'),other);
    await fs.writeFile(path.join(work,'.cadflow-preview',hash+'.json'),capture);
  }
  await stage(requestId);
  await builds.publish(id,requestId);
  const releases=await history.publications(id), release=releases[0];
  const publication=await frozenPublication(history,id,release,releases);
  const verified=await frozenDesign(publication);
  assert.ok(verified);
  assert.deepEqual(await observedDesign(publication,verified),{observedStock:stock});
  const read=manifestReader(publication,root,file);
  const result=await modelRecord(root,file,bytes,archive,read,true);
  assert.deepEqual(result?.observedStock,stock);
  for (const key of ['legacyCapture','observedAnalysis','observedParameters','observedControlAnalysis'])
    assert.equal(Object.hasOwn(result!,key),false);
  const initial=async()=>({root,source:file,archive,revision:release.id,bytes:Buffer.from(bytes),readPublished:read});
  await checkSelection(initial,await offeredToken(t,initial));
  const {original,selected,origin}=publication;
  for (const reader of [undefined,async()=>result!.manifest!,manifestReader({release,original,selected,origin},root,file)]) {
    const rejected=await modelRecord(root,file,bytes,archive,reader);
    assert.equal(rejected?.observedStock,undefined);
    assert.equal(rejected?.legacyCapture,true);
  }
  assert.equal((await modelRecord(dir,file,bytes,archive,manifestReader(publication,dir,file)))?.observedStock,undefined);
  assert.equal((await modelRecord(root,file,blank,archive,read))?.issue,'stale');
  const retry=randomUUID();
  await stage(retry,release.id);
  await fs.writeFile(path.join(root,file),'independent model');
  let confirmFiles='';
  await assert.rejects(builds.publish(id,retry),(error:Error & {confirmFiles:string})=>!!(confirmFiles=error.confirmFiles));
  const edited=path.join(root,'builds',retry,'studio-build-manifest.json');
  const forged=JSON.parse(await fs.readFile(edited,'utf8'));
  forged.design_capture.stock.step=Buffer.concat([blank,Buffer.from('\n')]).toString('base64');
  await jsonWrite(edited,forged);
  const second=await builds.publish(id,retry,false,{confirmFiles});
  async function latest(selected=bytes) {
    const list=await history.publications(id);
    const frozen=await frozenPublication(history,id,list[0],list);
    return modelRecord(root,file,selected,list[0].archive,manifestReader(frozen,root,file));
  }
  assert.equal((await latest())?.observedStock,undefined);
  const restored=await history.restorePublication(id,release.id,second.revision!,randomUUID());
  assert.deepEqual((await latest())?.observedStock,stock);
  const multi=randomUUID();
  await stage(multi,restored.id,blank);
  const chosen=await builds.publish(id,multi,false,{primaryModel:model});
  assert.deepEqual((await history.publications(id))[0].formats,[file]);
  assert.equal(chosen.designFeedback,undefined);
  assert.deepEqual((await latest())?.observedStock,stock);
  assert.equal((await builds.publish(id,multi)).designFeedback,undefined);
  const publicRun=await builds.read(id,multi);
  assert.equal('archivedDesign' in publicRun,false);
  assert.deepEqual(publicRun.artifacts.map(a=>a.path),['other.step',model]);
  const archived=JSON.parse((await history.file(id,chosen.revision!,chosen.path+'/studio-build-manifest.json')).toString());
  assert.deepEqual(archived.artifacts,publicRun.artifacts);
  assert.equal('primaryModel' in archived,false);
  let base=chosen.revision!;
  for (const other of [blank,bytes]) {
    const wrong=randomUUID();
    await stage(wrong,base,other);
    const saved=await builds.publish(id,wrong,false,{primaryModel:'other.step'});
    assert.equal(saved.designFeedback,undefined);
    const record=await latest(other);
    assert.ok(record && !record.issue);
    assert.equal(record.observedStock,undefined);
    base=saved.revision!;
  }
  const same=randomUUID();
  await stage(same,base,bytes);
  await fs.writeFile(path.join(root,file),'external change');
  confirmFiles='';
  await assert.rejects(builds.publish(id,same,false,{primaryModel:model}),
    (error:Error & {confirmFiles:string})=>!!(confirmFiles=error.confirmFiles));
  await assert.rejects(builds.publish(id,same,false,{primaryModel:'other.step',confirmFiles}),{status:409});
  await assert.rejects(builds.publish(id,same,false,{primaryModel:model,confirmFiles:'wrong'}),{status:409});
  assert.equal((await history.publications(id))[0].id,base);
  const confirmed=await builds.publish(id,same,false,{primaryModel:model,confirmFiles});
  assert.equal(confirmed.designFeedback,undefined);
  assert.deepEqual((await latest())?.observedStock,stock);
  const headed=randomUUID();
  await stage(headed,confirmed.revision,undefined,displayed);
  const published=await builds.publish(id,headed);
  await t.test('losing the private stock pin invalidates selection even when heading and workplane evidence survive',async()=>{
    const list=await history.publications(id);
    const frozen=await frozenPublication(history,id,list[0],list);
    const reader=manifestReader(frozen,root,file);
    const input=async()=>({root,source:file,archive:published.path,revision:published.revision,bytes:Buffer.from(bytes),readPublished:reader});
    const before=await modelRecord(root,file,bytes,published.path,reader,true);
    assert.deepEqual(before?.observedStock,stock);
    const offered=await offeredToken(t,input);
    await checkSelection(input,offered);
    const privateRun=path.join(store.projectRoot(id),published.path,'run.json');
    const stored=JSON.parse(await fs.readFile(privateRun,'utf8'));
    delete stored.archivedDesign;
    await jsonWrite(privateRun,stored);
    const after=await modelRecord(root,file,bytes,published.path,reader,true);
    assert.deepEqual(after?.manifest,before!.manifest);
    assert.deepEqual(after?.observedHeadingIds,['cut']);
    assert.deepEqual(after?.observedWorkplanes,[plane]);
    assert.equal(after?.legacyCapture,undefined);
    assert.equal(after?.observedStock,undefined);
    await assert.rejects(checkSelection(input,offered),{status:409});
    await checkSelection(input,await offeredToken(t,input));
  });
  await jsonWrite(path.join(root,'body.parameters.json'),{parameters:[]});
  await history.restorePublication(id,release.id,published.revision!,randomUUID());
  assert.equal((await latest())?.observedStock,undefined);
  const runFile=path.join(privateDir,'run.json'), run=JSON.parse(await fs.readFile(runFile,'utf8'));
  await jsonWrite(runFile,{...run,publishedRevision:randomUUID()});
  assert.equal((await modelRecord(root,file,bytes,archive,read))?.observedStock,undefined);
});

test('oversized zero-input scripts lose stock before display metadata and never retain empty claims',()=>{
  const stock={node:'blank',step:'A'.repeat(512*1024)};
  const workplanes=[{id:'plane:1',label:'Datum',features:['base']}];
  for (const display of [{},{heading_ids:['cut']},{workplanes},{heading_ids:['cut'],workplanes}]) {
    const base={version:1,analysis:4,parameters:[],...display};
    const design_capture={...base,stock};
    const manifest={design_capture,meta:'x'.repeat(1600000)};
    const full=JSON.stringify(manifest);
    assert.equal(encodePublication(manifest,design_capture),full);
    const encoded=encodePublication(manifest,design_capture,[],2*1024*1024);
    assert.deepEqual(JSON.parse(encoded).design_capture,Object.keys(display).length ? base : undefined);
    assert.deepEqual(manifest.design_capture,JSON.parse(encoded).design_capture);
  }
});

test('publication withholds derived grid rules for rejected claims or unverified script declarations', async t => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'studio-grid-'));
  const store=new Store(dir);
  await store.init();
  const history=new History(store), builds=new Builds(store,history,new Events());
  t.after(async()=>{ await builds.dispose(); await fs.rm(dir,{recursive:true,force:true}); });
  const sha=(data:string)=>createHash('sha256').update(data).digest('hex');
  const model='skin.step', bytes='surface', hash=sha(bytes), source='skin.py';
  const parameters=[{name:'Rise',value:6,unit:'mm'},{name:'Weight',value:2,unit:'unitless'}];
  const node={id:'skin',id_source:'auto',op:'make_bspline_surface_rface',inputs:[],
    frame:{origin:[3,1,-1],x_axis:[0,1,0],y_axis:[0,0,1],z_axis:[1,0,0]},
    params:{control_points:[[[0,0,3],[0,4,0]],[[8,0,0],[8,4,0]]],weights:[[2,1],[1,1]],
      u_degree:1,v_degree:1,u_knots:[0,1],v_knots:[0,1],u_mults:[2,2],v_mults:[2,2]},
    parameter_refs:{'control_points.0.0.2':['Rise'],'weights.0.0':['Weight']},
    direct_parameters:{'weights.0.0':'Weight'}};
  const parameter_scales={'control_points.0.0.2':{parameter:'Rise',op:'divide',constant:2}};
  const design_record={version:2,engine:'GraphSession',root:'skin',parameters,nodes:[{...node,parameter_scales}]};
  for (const mode of ['legacy','rejected','rejectedWithoutInputs','sidecar','manual']) {
    const {id}=await store.createProject(mode), run=randomUUID(), work=path.join(dir,'build-work',run);
    const script='import cadflow\n'+(mode==='legacy'||mode==='rejected'?'# ---- params ----\n':'')+'Rise = 6\nWeight = 2\n';
    await fs.writeFile(path.join(store.workspace(id),source),script);
    const sidecar='skin.parameters.json';
    const document=JSON.stringify({version:1,title:'Skin',constraints:[],parameters:parameters.map(p=>({...p,label:p.name,type:'number',min:1,max:10}))});
    if (mode==='sidecar') await fs.writeFile(path.join(store.workspace(id),sidecar),document);
    const revision=(await history.snapshot(id,'Before build')).id;
    await jsonWrite(path.join(store.projectRoot(id),'builds',run,'run.json'),{id:run,source,revision,sourceHash:sha(script),
      parameters:mode==='sidecar'?{path:sidecar,hash:sha(document),values:parameters}:undefined,
      engine:'cadflow',state:'succeeded',artifacts:[{path:model,size:bytes.length,hash}]});
    await jsonWrite(path.join(work,'.cadflow-preview',hash+'.json'),{source_sha256:hash,design_record,
      design_capture:mode.startsWith('rejected')?{version:1,analysis:4,parameters:['Rise','Weight']}:undefined});
    if (mode!=='legacy') await fs.writeFile(path.join(work,source),script);
    await fs.writeFile(path.join(work,model),bytes);
    const saved=await builds.publish(id,run);
    const manifest=JSON.parse((await history.file(id,saved.revision!,saved.path+'/studio-build-manifest.json')).toString());
    assert.equal(manifest.design_capture,undefined);
    assert.deepEqual(manifest.design_record,mode==='manual'||mode==='sidecar'?design_record:
      {...design_record,nodes:[{...node,untraced_parameters:['Rise']}]},mode);
  }
});

test('publishing a script-written preview retains v2 without promoting its coverage flag or running the script again', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'studio-script-'));
  const store = new Store(root);
  await store.init();
  const {id} = await store.createProject('Capture');
  const history = new History(store), builds = new Builds(store,history,new Events());
  t.after(async()=>{ await builds.dispose(); await fs.rm(root,{recursive:true,force:true}); });
  await jsonWrite(path.join(root,'runtime.json'),{executable:process.env.STUDIO_TEST_PYTHON || (process.platform==='win32'?'python':'python3')});
  const workspace = store.workspace(id);
  await fs.mkdir(path.join(workspace,'cadflow'));
  await fs.writeFile(path.join(workspace,'cadflow','__init__.py'),'');
  const source = `import cadflow
import hashlib, json
from pathlib import Path
Bore = 8 # ui: slider(2, 10)
with Path("ran").open("x") as f:
    f.write("once")
step = Path("part.step")
step.write_text("#1=MANIFOLD_SOLID_BREP(part)")
key = hashlib.sha256(step.read_bytes()).hexdigest()
frame = dict(origin=[0,0,0], x_axis=[1,0,0], y_axis=[0,1,0], z_axis=[0,0,1])
node = dict(id="tool", id_source="auto", op="cylinder", inputs=[], frame=frame, params=dict(radius=4,height=12), parameter_refs={})
design = dict(version=2,engine="Model",root="tool",parameters=[dict(name="Bore",value=Bore)],nodes=[node])
record = dict(source_sha256=key,design_record=design,design_capture=dict(version=1,analysis=4,parameters=["Bore"]))
Path(".cadflow-preview",key+".json").write_text(json.dumps(record))
`;
  const run = await builds.start(id,'part.py',null,null,'cadflow',source);
  const until = Date.now()+30000;
  while (['preparing','running'].includes((await builds.read(id,run.id)).state) && Date.now()<until)
    await new Promise(resolve=>setTimeout(resolve,50));
  const finished = await builds.read(id,run.id);
  assert.equal(finished.state,'succeeded',finished.log);
  await builds.publish(id,run.id);
  const publication = (await history.publications(id))[0];
  const manifest = JSON.parse((await history.file(id,publication.id,publication.archive+'/studio-build-manifest.json')).toString());
  assert.equal(manifest.design_record.version,2);
  assert.equal(manifest.design_capture,undefined);
});
