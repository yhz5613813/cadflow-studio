import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import express from 'express';
import { Store } from '../server/storage.js';
import { Events } from '../server/events.js';
import { History } from '../server/history.js';
import { exportRoutes } from '../server/exports.js';
import { createHash } from 'node:crypto';
import { modelRecord, plateSpec } from '../server/native-export.js';

test('published manifests distinguish missing, stale and invalid capture from a large valid record',async()=>{
  const source='builds/01234567-abcd-9876-6543-0123456789ab/part.step';
  const bytes=Buffer.from('published shape');
  const source_sha256=createHash('sha256').update(bytes).digest('hex');
  const lookup=(data:object)=>modelRecord('',source,bytes,undefined,async relative=>{
    assert.equal(relative,path.posix.dirname(source)+'/studio-build-manifest.json');
    return Buffer.from(JSON.stringify({source_sha256,...data}));
  });
  assert.equal((await lookup({design_status:'missing'}))?.capture,'missing');
  assert.equal((await lookup({design_status:'failed'}))?.capture,'failed');
  assert.equal((await lookup({design_status:'invalid'}))?.issue,'invalid');
  assert.equal((await lookup({source_sha256:'outdated'}))?.issue,'stale');
  assert.equal((await lookup({padding:'x'.repeat(1200000),native_tree:{version:1}}))?.issue,undefined);
  assert.equal((await lookup({padding:'x'.repeat(2200000)}))?.issue,'invalid');
});

test('CATIA plate grid has stable addresses and rejects stale or overlapping geometry', async t => {
  const root = await fs.mkdtemp(path.resolve('catia-plate-'));
  t.after(() => fs.rm(root, { recursive:true, force:true }));
  const source = 'parametric/exports/test/plate.step', bytes = Buffer.from('step fixture');
  const record = path.join(root, 'parametric/exports/test/plate.build.json');
  await fs.mkdir(path.dirname(record), {recursive:true});
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const template = await fs.readFile('resources/parametric/templates/plate.py');
  const parameters = { LENGTH:200, WIDTH:100, THICKNESS:8, HOLE_ROWS:2, HOLE_COLUMNS:3, HOLE_MARGIN:20, HOLE_DIAMETER:10 };
  const save = (volume = (20000 - parameters.HOLE_COLUMNS*parameters.HOLE_ROWS*Math.PI*25)*8) =>
    fs.writeFile(record, JSON.stringify({template:'plate', schema_version:1, parameters, source_sha256:sha(bytes),
      notebook_sha256:sha(template), volume_mm3:volume}));
  await save();
  const grid = await plateSpec(root,source,bytes);
  assert.deepEqual(await plateSpec(root,'底板.step',bytes,'parametric/exports/test'), grid);
  assert.equal(await plateSpec(root,'底板.step',Buffer.from('changed'),'parametric/exports/test'), undefined);
  assert.equal(await plateSpec(root,'底板.step',bytes,'parametric/exports/unrelated'), undefined);
  assert.equal(grid?.points.length, 6);
  assert.deepEqual(grid?.points[0], {row:1,column:1,x:-80,y:-30});
  assert.deepEqual(grid?.points[4], {row:2,column:2,x:0,y:30});
  assert.equal(await plateSpec(root,source,Buffer.from('changed')), undefined);
  await save(42);
  assert.equal(await plateSpec(root,source,bytes), undefined);
  parameters.HOLE_MARGIN = 3;
  await save();
  assert.equal(await plateSpec(root,source,bytes), undefined);
  parameters.HOLE_ROWS = 0;
  await save();
  assert.deepEqual((await plateSpec(root,source,bytes))?.points, []);
});

test('FreeCAD exports survive edits to one hole, pad and loft section', {skip:!process.env.TEST_FREECAD_CMD}, async t => {
  const cwd = await fs.mkdtemp(path.resolve('native-test-'));
  const fixture = () => execFileSync(process.env.TEST_FREECAD_CMD!,[path.resolve('tests/native-tree.py')],{cwd,stdio:['ignore','inherit','inherit'],windowsHide:true,timeout:60000});
  fixture();
  const store = new Store(path.join(cwd,'data'));
  await store.init();
  const project = await store.createProject('工作树');
  const app = express();
  app.use(express.json());
  exportRoutes(app,store,new History(store),async (_id,fn)=>fn(),new Events());
  app.use((e:any,_req:express.Request,res:express.Response,_next:express.NextFunction)=>res.status(e.status || 500).send(e.message));
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>{server.close();});
  await new Promise<void>(resolve=>server.once('listening',resolve));
  const addr=server.address();
  assert.ok(addr && typeof addr!=='string');
  const url='http://127.0.0.1:'+addr.port+'/api/projects/'+project.id+'/native-export';
  const root=store.workspace(project.id);
  for (const name of ['plate','cylinder','bored','loft','solid','sphere']) {
    const source=name+'.step';
    await fs.copyFile(path.join(cwd,source),path.join(root,source));
    const status=await (await fetch(url+'?path='+source)).json();
    assert.deepEqual(status,{freecad:true});
    const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path:source,format:'FCStd'})});
    const result=await response.text();
    assert.equal(response.status,name==='sphere'?422:201,name+' '+result);
    if(response.ok) await fs.copyFile(path.join(root,JSON.parse(result).path),path.join(cwd,name+'.FCStd'));
  }
  fixture();
  console.log(cwd,await fs.readFile(path.join(cwd,'verified.txt'),'utf8'));
  if (!process.env.KEEP_NATIVE_FIXTURES) await fs.rm(cwd,{recursive:true,force:true});
});

test('history limits, dependencies, signed axes and unsupported V5 graphs', async () => {
  const {validateTree}=await import('../server/native-export.js');

  const box={op:'box',dims:[8,9,10],base:[0,0,0],axis:[0,0,1]};
  const hole={op:'cylinder',dims:[1,20],base:[11,2,3],axis:[-2,0,0]};
  const cut={op:'cut',inputs:[0,1]};
  const parse=(...nodes:unknown[])=>validateTree({version:1,nodes});
  for(const bad of [parse(box,hole),parse(box,{...cut,inputs:[0,1]}),parse({...box,dims:[1,2,-3]}),
    parse({...hole,axis:[0,0,0]}),parse({...hole,base:[NaN,0,0]}),parse({op:'script'})]) assert.equal(bad,undefined);
  assert.ok(parse(box,hole,cut));

});

test('surface descriptions contain only bounded profile data', async () => {
  const {surfaceSpec}=await import('../server/native-export.js')
  const ring={kind:'circle',center:[1,2,3],radius:5}
  const guide={kind:'line',points:[[1,2,3],[1,2,45]]}
  const make=(curve:unknown)=>surfaceSpec({op:'sweep',curves:[ring,curve]})
  assert.deepEqual(make({...guide,code:'ignored'})?.profiles,[ring,guide])
  assert.equal(make({...guide,points:[[1,2,3],[NaN,1,2]]}),undefined)
  assert.equal(make({...ring,radius:0}),undefined)
  assert.equal(surfaceSpec({op:'loft',curves:[ring]}),undefined)
})
