import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {encodePublication, verifiedCapture} from '../server/builds.js';
import {frozenPublication} from '../server/design-context.js';
import {History} from '../server/history.js';
import {manifestReader, modelRecord} from '../server/native-export.js';
import {Store, jsonWrite} from '../server/storage.js';
import {parseDesignRecord} from '../shared/design-record.js';

const sha = (data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
const first = {node:'skin',path:'control_points.0.0.1',parameter:'Rise',numerator:2,denominator:3};
const second = {...first,path:'control_points.0.1.1',numerator:-2};
const half = 'control_points.1.0.1', divided = 'control_points.1.1.1', weight = 'weights.0.0';
const rise = {...first,path:'control_points.1.0.0'};
const span = {...rise,parameter:'Span',numerator:-3,denominator:5};
const parameters = [{name:'Rise',value:9,unit:'mm'},{name:'Span',value:5,unit:'mm'},{name:'Width',value:5,unit:'mm'}];
const design = parseDesignRecord({version:2,engine:'GraphSession',parameters,root:'skin',nodes:[{
  id:'skin',id_source:'auto',label:'Panel',inputs:[],op:'make_bspline_surface_rface',
  frame:{origin:[3,1,-1],x_axis:[0,1,0],y_axis:[0,0,1],z_axis:[1,0,0]},
  params:{control_points:[[[0,6,0],[0,-10,5]],[[3,4.5,0],[3,6,5]]],weights:[[6,1],[1,0.9166666666666666]],
    u_degree:1,v_degree:1,u_knots:[0,1],v_knots:[0,1],u_mults:[2,2],v_mults:[2,2]},
  parameter_refs:{...Object.fromEntries([first.path,second.path,half,divided,weight].map(p=>[p,['Rise']])),
    [rise.path]:['Rise','Span'],'control_points.0.1.2':['Width']},
  direct_parameters:{'control_points.0.1.2':'Width'},
  parameter_combinations:{[rise.path]:{terms:[{parameter:'Rise',scale:2/3},{parameter:'Span',scale:-3/5}],offset_mm:0}},
  parameter_scales:{
    [first.path]:{parameter:'Rise',op:'multiply',constant:2/3},
    [half]:{parameter:'Rise',op:'multiply',constant:0.5},
    [divided]:{parameter:'Rise',op:'divide',constant:1.5},
    [weight]:{parameter:'Rise',op:'multiply',constant:2/3}},
  parameter_affines:{[second.path]:{parameter:'Rise',scale:-2/3,offset_mm:-4}},
}]});
assert.ok(design);
const base = {version:1,analysis:4,parameters:parameters.map(p=>p.name),heading_ids:['skin'],control_analysis:2 as const,surface_grid_analysis:1 as const};
const claim = {...base,exact_slopes:[first,second,span,rise]};
const file = 'panel.step';

test('receipt drops the entire invalid witness and keeps independent evidence',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'slope-receipt-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const receipt=path.join(dir,'receipt.json');
  for (const bad of [null,first,span,{...span,parameter:'Width'},{...span,parameter:'Rise'},
    {...second,extra:true},{...second,node:'other'},{...second,parameter:'other'},
    {...second,numerator:-4,denominator:6},{...second,numerator:2,denominator:-3},{...second,numerator:0},
    {...second,numerator:-1.5},{...second,numerator:-(2**53),denominator:3*2**52},
    {...second,numerator:-6004799503160661,denominator:9007199254740991},
    {...first,path:half,numerator:1,denominator:2},{...first,path:weight},{...first,path:divided}]) {
    const invalid={...base,exact_slopes:[first,span,bad]};
    const payload:Buffer=Buffer.from(JSON.stringify({design_record:design,design_capture:invalid}));
    await jsonWrite(receipt,{[file]:sha(payload)});
    assert.deepEqual(await verifiedCapture(receipt,file,payload,invalid,design,parameters),base);
  }
});

test('only matching frozen script and notebook publications expose verified slopes',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'slope-history-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const store=new Store(dir);
  await store.init();
  const history=new History(store), receipt=path.join(dir,'receipt.json');
  const payload=Buffer.from(JSON.stringify({design_record:design,design_capture:claim}));
  await jsonWrite(receipt,{[file]:sha(payload)});
  assert.equal(await verifiedCapture(receipt,file,payload,base,design,parameters),undefined);
  const verified=await verifiedCapture(receipt,file,payload,claim,design,parameters);
  assert.deepEqual(verified,claim);
  // A proof for one term does not attest to any other coefficient on the same coordinate.
  const single={...base,exact_slopes:[span]};
  const singlePayload=Buffer.from(JSON.stringify({design_record:design,design_capture:single}));
  await jsonWrite(receipt,{[file]:sha(singlePayload)});
  assert.deepEqual(await verifiedCapture(receipt,file,singlePayload,single,design,parameters),single);
  const bytes=Buffer.from('published STEP'), declared='# ---- params ----\nRise = 9\nSpan = 5\nWidth = 5\n';
  const explicit='import cadflow as cad\nRise = cad.var("Rise", 9)\nSpan = cad.var("Span", 5)\nWidth = cad.var("Width", 5)\n';
  const legacy={...claim,surface_grid_analysis:undefined};
  const captures=[verified,base,legacy,{...claim,control_analysis:1},
    {...claim,exact_slopes:[rise,span,rise]}, {...claim,exact_slopes:[first,{...span,parameter:'Width'}]},
    {...claim,exact_slopes:[first,{...rise,parameter:'Span'}]}];
  for (const notebook of [false,true]) for (const {capture,script,savedOverride} of [
    ...captures.map(capture=>({capture,script:declared,savedOverride:false})),
    {capture:undefined,script:notebook ? explicit : declared,savedOverride:notebook},
    // The same notebook snapshot without a saved override is ordinary metadata.
    {capture:undefined,script:explicit,savedOverride:false},
  ]) {
    const {id}=await store.createProject('Slopes');
    const root=store.workspace(id), requestId=randomUUID();
    const archive=(notebook ? 'parametric/exports/' : 'builds/')+requestId;
    const source=notebook ? 'parametric/part.py' : 'part.py';
    const manifest={source_sha256:sha(bytes),design_record:design,design_capture:capture,
      ...(notebook ? {template:'blank',notebook_sha256:sha(script),parameters:capture ? {Rise:9,Span:5,Width:5} : {Rise:9},
        ...(savedOverride && {saved_parameter_overrides:{Rise:9}})}
        : {id:requestId,source,sourceHash:sha(script),design_status:'captured'})};
    await fs.mkdir(path.dirname(path.join(root,source)),{recursive:true});
    await fs.writeFile(path.join(root,source),script);
    await jsonWrite(path.join(root,archive,notebook ? 'blank.build.json' : 'studio-build-manifest.json'),manifest);
    if (notebook) await jsonWrite(path.join(root,'parametric/published.json'),{template:'blank',source:archive+'/blank.step',manifest});
    const release=await history.publish(id,{requestId,archive,primarySource:source,sources:[source]},new Map([[file,bytes]]),null);
    const publication=await frozenPublication(history,id,release,await history.publications(id));
    const read=manifestReader(publication,root,file);
    const result=await modelRecord(root,file,bytes,archive,read);
    assert.deepEqual(result?.observedHeadingIds,capture ? ['skin'] : undefined);
    assert.deepEqual(result?.observedExactSlopes,capture===verified ? claim.exact_slopes : undefined);
    assert.equal(result?.observedSurfaceGridAnalysis,capture?.control_analysis===2 && capture!==legacy ? 1 : undefined);
    const withheld=capture===legacy || (!capture && (savedOverride || script===declared));
    assert.equal(result?.withheldSurfaceGrid,withheld ? true : undefined);
    if (withheld) {
      assert.deepEqual(result?.observedParameters,capture ? ['Width'] : undefined);
      const node=result?.design?.nodes[0];
      assert.deepEqual(node?.parameter_refs,design.nodes[0].parameter_refs);
      assert.deepEqual(node?.direct_parameters,design.nodes[0].direct_parameters);
      assert.deepEqual(node?.untraced_parameters,['Rise','Span']);
      assert.equal(node?.parameter_affines,undefined);
      assert.equal(node?.parameter_scales,undefined);
      assert.equal(node?.parameter_combinations,undefined);
    } else if (!capture || capture.control_analysis===2) assert.deepEqual(result?.design,design);
    else assert.equal(result?.legacyCapture,true);
    if (capture===verified) assert.equal((await modelRecord(root,file,bytes,archive,name=>read(name)))?.observedExactSlopes,undefined);
  }
});

test('publication sheds slopes before existing evidence only when over budget',()=>{
  const budget=2*1024*1024;
  for (const notebook of [false,true]) {
    const capture={...claim,stock:{node:'blank',step:'stock'}};
    const manifest={design_capture:capture,padding:''};
    const record=notebook ? {manifest} : manifest;
    manifest.padding='x'.repeat(budget-Buffer.byteLength(JSON.stringify(record))+1);
    const full=JSON.stringify(record);
    assert.equal(encodePublication(record,capture),full);
    const trimmed=encodePublication(record,capture,[],budget);
    assert.equal(trimmed,JSON.stringify(record));
    assert.deepEqual(capture,{...base,stock:{node:'blank',step:'stock'}});
  }
});
