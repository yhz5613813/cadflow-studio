import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../server/app.js';
import { NativePlugins, type NativeInput } from '../server/native-plugins.js';
import { nativePointer } from '../server/native-receipt.js';

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {promise,resolve};
}

async function startExport(t: TestContext, source='model.step', published=false, report?: (input:NativeInput)=>void, action='convert') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'native-export-lock-'));
  const {app,store,history,events} = await createApp(dir);
  const server = createServer(app);
  const entered = signal(), resume = signal();
  t.after(async () => {
    resume.resolve();
    events.dispose();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(dir,{recursive:true,force:true});
  });
  await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
  const root = await store.createProject('root');
  const part = await store.createPart(root.id,'shaft');
  const workspace = store.workspace(part.id), file = path.join(workspace,source);
  await fs.mkdir(path.dirname(file),{recursive:true});
  const publish = async (base:string|null) => {
    const release = store.acquire(part.id);
    try {
      const requestId = randomUUID();
      return await history.publish(part.id,{requestId,archive:'builds/'+requestId,primarySource:'part.py',sources:[]},
        new Map([[source,Buffer.from('original')]]),base);
    } finally { release(); }
  };
  if (published) await publish(null);
  else if (source) await fs.writeFile(file,source==='assembly.json' ? '{"components":[]}' : 'original');
  const provider = 'coserve-catia';
  const convert = t.mock.fn(async (_action:string,input:NativeInput) => {
    if (!source) assert.equal(input,undefined);
    else if (input.resolveComponent) assert.equal(input.reportSamplingTolerance,undefined);
    if (report) report(input);
    else input?.reportMethod?.('history');
    entered.resolve();
    await resume.promise;
    return input?.bytes ?? Buffer.from('skeleton');
  });
  t.mock.method(NativePlugins.prototype,'list',async () => [{id:provider,enabled:true,version:'1',settings:{}}]);
  t.mock.method(NativePlugins.prototype,'load',async () => ({
    format:'CATPart',actionFormats:new Map(),provider:{
      actions:async () => ({offers:[{id:'convert',source:true}],warnings:[]}),
      exportModel:convert,
    },
  }));
  const base = 'http://127.0.0.1:'+(server.address() as AddressInfo).port+'/api/projects/'+part.id;
  const token=source ? (await (await fetch(base+'/native-export/actions?path='+encodeURIComponent(source))).json()).offers[0].token : undefined;
  const headers = {'content-type':'application/json'};
  const client=new AbortController();
  const response = fetch(base+'/native-export',{method:'POST',headers,signal:client.signal,
    body:JSON.stringify({provider,action,path:source || undefined,token})});
  const early = await Promise.race([entered.promise,response]);
  if (early) assert.fail(await early.text());
  const finish = async () => {
    resume.resolve();
    const result = await response;
    assert.equal(convert.mock.callCount(),1);
    return result;
  };
  const edit = () => fetch(base+'/file',{method:'PUT',headers,body:JSON.stringify({path:'draft.py',text:'saved'})});
  return {store,history,root,part,workspace,file,finish,edit,publish,events,client};
}

test('a new publication with unchanged STEP supersedes the frozen CATIA selection',async t => {
  const {part,history,publish,finish,workspace} = await startExport(t,'shaft.step',true);
  const [first] = await history.publications(part.id);
  const next = await publish(first.id);
  assert.equal((await finish()).status,409);
  assert.equal((await history.list(part.id))[0].id,next.id);
  await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
});

test('only the registered export receipt supplies sampling and raw STEP evidence to native pointers',async t => {
  const samplingTolerance={boundaryMm:0.0001,interiorMm:0.0001};
  const boundaryVerification={route:'native-intersections',rawStep:'failed',toleranceMm:0.0001,
    curveCount:2,sampleCount:17,nativeToSourceMm:0,sourceToNativeMm:0.0001} as const;
  const source='shaft.step';
  const {store,part,history,finish,workspace} = await startExport(t,source,true,input=>{
    input.reportSamplingTolerance!(samplingTolerance);
    input.reportBoundaryVerification!(boundaryVerification);
  });
  const response=await finish();
  assert.equal(response.status,201);
  const relative=(await response.json()).path+'.json';
  const pin={source,revision:(await history.publications(part.id))[0].id,
    modelHash:createHash('sha256').update('original').digest('hex')};
  const pointer=()=>nativePointer(store,part.id,relative,pin,{treeName:'Unlinked'});
  const native=await pointer();
  assert.deepEqual(native.samplingTolerance,samplingTolerance);
  assert.deepEqual(native.boundaryVerification,boundaryVerification);
  assert.equal(native.status,'no-recorded-link');
  assert.equal(native.liveLinkVerified,false);
  await fs.appendFile(path.join(workspace,relative),' ');
  await assert.rejects(pointer(),/receipt_changed/);
});

test('CATIA completion cannot recreate a deleted workspace or its history',async t => {
  const {store,root,part,finish,workspace} = await startExport(t);
  await store.deletePart(root.id,part.slug);
  assert.equal((await finish()).status,404);
  await assert.rejects(fs.stat(workspace),{code:'ENOENT'});
  await assert.rejects(fs.stat(store.projectRoot(part.id)),{code:'ENOENT'});
});

test('an unrelated save keeps both edit snapshots and the completed CATIA export',async t => {
  const {edit,finish,history,part,workspace} = await startExport(t);
  assert.equal((await edit()).status,200);
  const response=await finish();
  assert.equal(response.status,201);
  assert.equal(await fs.readFile(path.join(workspace,(await response.json()).path),'utf8'),'original');
  assert.equal(await fs.readFile(path.join(workspace,'draft.py'),'utf8'),'saved');
  assert.deepEqual((await history.list(part.id)).map(r=>r.kind),['after-save','after-save','before-save']);
});

test('restoring an unpublished document with identical STEP still invalidates the pending export',async t=>{
  const {store,part,history,finish,workspace} = await startExport(t);
  const release=store.acquire(part.id);
  try {
    const before=await history.snapshot(part.id,'before');
    await history.restore(part.id,before.id,before.fingerprint);
  } finally { release(); }
  assert.equal((await finish()).status,409);
  await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
});

test('CATIA rechecks selection even when replacing STEP did not create history',async t => {
  const {file,finish,workspace} = await startExport(t);
  await fs.writeFile(file,'replacement');
  assert.equal((await finish()).status,409);
  await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
});

test('a recreated part with identical selection and empty history cannot inherit an export',async t => {
  const {store,root,part,file,finish,workspace,history} = await startExport(t);
  await store.deletePart(root.id,part.slug);
  const replacement = await store.createPart(root.id,part.name);
  assert.equal(replacement.id,part.id);
  assert.notEqual(replacement.partId,part.partId);
  await fs.writeFile(file,'original');
  assert.equal((await finish()).status,409);
  assert.deepEqual(await history.list(part.id),[]);
  await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
});

for (const action of ['skeleton','layout']) {
  test(action+' allows editing during conversion without a STEP selection',async t=>{
    const {edit,finish,workspace}=await startExport(t,'',false,undefined,action);
    assert.equal((await edit()).status,200);
    const response=await finish();
    assert.equal(response.status,201);
    assert.equal(await fs.readFile(path.join(workspace,(await response.json()).path),'utf8'),'skeleton');
  });
}

test('a source-less skeleton cannot publish after restore',async t=>{
  const {history,part,finish,workspace}=await startExport(t,'',false,undefined,'skeleton');
  const before=await history.snapshot(part.id,'initial');
  await history.restore(part.id,before.id,before.fingerprint);
  assert.equal((await finish()).status,409);
  await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
});

test('a short write during CATIA completion releases the same export for publication',async t=>{
  const {store,part,finish}=await startExport(t);
  const waiting=signal(), release=store.acquire(part.id);
  const wait=store.waitForWriter.bind(store);
  t.mock.method(store,'waitForWriter',(id:string,signal:AbortSignal)=>{
    waiting.resolve();
    return wait(id,signal);
  });
  const result=finish();
  await waiting.promise;
  release();
  assert.equal((await result).status,201);
});

test('disconnect during contention drops the waiter without writing after release',async t=>{
  const {store,part,finish,workspace,client}=await startExport(t);
  const release=store.acquire(part.id), wait=store.waitForWriter.bind(store), waiting=signal(), cancelled=signal();
  t.mock.method(store,'waitForWriter',async (id:string,signal:AbortSignal)=>{
    waiting.resolve();
    await wait(id,signal);
    if (signal.aborted) cancelled.resolve();
  });
  const aborted=assert.rejects(finish(),{name:'AbortError'});
  await waiting.promise;
  client.abort();
  await Promise.all([aborted,cancelled.promise]);
  release();
  await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
});

test('a long write at CATIA completion times out without another conversion',async t => {
  const {store,part,finish,workspace} = await startExport(t);
  const timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',(ms:number)=>timeout(ms===30_000 ? 15 : ms));
  const release = store.acquire(part.id);
  try { assert.equal((await finish()).status,409); } finally { release(); }
  await assert.rejects(fs.stat(path.join(workspace,'exports')),{code:'ENOENT'});
});

for (const failure of ['snapshot','touch','both']) {
  test('a committed CATIA file survives a failed '+failure+' with an explicit warning',async t=>{
    const {store,history,events,finish,workspace}=await startExport(t);
    const emit=t.mock.method(events,'emit');
    const fail=async()=>{ throw new Error('simulated bookkeeping failure'); };
    t.mock.method(console,'warn',()=>{});
    if (failure!=='touch') t.mock.method(history,'snapshot',fail);
    const touch=t.mock.method(store,'touch',failure==='snapshot' ? store.touch.bind(store) : fail);
    const result=await finish();
    assert.equal(result.status,201);
    const body=await result.json();
    assert.equal(await fs.readFile(path.join(workspace,body.path),'utf8'),'original');
    assert.equal(JSON.parse(await fs.readFile(path.join(workspace,body.path+'.json'),'utf8')).method,'history');
    assert.equal(touch.mock.callCount(),1);
    assert.equal(/历史|history/.test(body.historyWarning),failure!=='touch');
    assert.equal(/修改时间|modification time/.test(body.historyWarning),failure!=='snapshot');
    assert.deepEqual(emit.mock.calls.map(c=>c.arguments[1]),failure==='touch' ? ['artifacts_changed','history_changed'] : ['artifacts_changed']);
  });
}

test('unchanged CATIA selection publishes one receipt and one snapshot',async t => {
  const {part,history,finish,workspace} = await startExport(t);
  const result = await finish();
  assert.equal(result.status,201);
  const output = path.join(workspace,(await result.json()).path);
  assert.equal(await fs.readFile(output,'utf8'),'original');
  assert.equal(JSON.parse(await fs.readFile(output+'.json','utf8')).method,'history');
  assert.deepEqual((await history.list(part.id)).map(r=>r.kind),['after-save']);
});

for (const source of ['assembly.json','parametric/exports/run/plate.step']) {
  test('non-ZIP actions with live workspace dependencies retain the write lock for '+source,async t => {
    const {edit,finish} = await startExport(t,source);
    assert.equal((await edit()).status,409);
    assert.equal((await finish()).status,201);
  });
}
