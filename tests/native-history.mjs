// Run in a clean Windows test directory with the packaged runtime and registered FreeCAD.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import {Store} from '../server/storage.ts';
import {Events} from '../server/events.ts';
import {History} from '../server/history.ts';
import {exportRoutes} from '../server/exports.ts';
import {namedPartStep} from '../server/step-names.ts';
import {validateTree} from '../server/native-export.ts';
import {catiaHistory} from '../../plugins/coserve-catia/provider.ts';

const out = fs.mkdtempSync(path.resolve('native-run-'));
console.log(out);
const store = new Store(path.join(out,'data'));
await store.init();
const history = new History(store);
const app = express();
app.use(express.json());
exportRoutes(app,store,history,async (_id,fn)=>fn(),new Events());
const server = app.listen(0,'127.0.0.1');
await new Promise(resolve=>server.once('listening',resolve));
const run = (exe,args,cwd)=>execFileSync(exe,args,{cwd,windowsHide:true,timeout:90000});
const template = fs.readFileSync('resources/parametric/templates/blank.py','utf8');
const cases = new Map();
for (const [name,axis,base] of [['cross','-1,0,0','73,9,17'],['inclined','1,0,0.2','-60,9,4']]) {
  cases.set(name,template.replace(/    body = cad.make_box_rsolid.*/, `    _tool = cad.make_cylinder_rsolid(3.25, 160, (${base}), axis=(${axis}))
    _stock = cad.make_box_rsolid(87, 33, 38, (8,9,-3))
    _unused = cad.make_box_rsolid(3, 4, 5)
    body = cad.cut_rsolid(_stock, _tool)`));
}
for (const file of process.argv.slice(2)) cases.set(path.basename(path.dirname(file)),fs.readFileSync(file,'utf8'));
try {
  for (const [name,code] of cases) {
    const {id} = await store.createProject(name);
    const root = store.workspace(id), archive='parametric/exports/'+randomUUID();
    const folder=path.join(root,archive), primarySource='parametric/blank.py';
    fs.mkdirSync(folder,{recursive:true});
    const source=path.join(root,primarySource);
    fs.writeFileSync(source,code);
    run(process.env.TEST_CAD_PYTHON,[path.resolve('resources/parametric/bridge.py'),'build',source,folder,'blank',source],root);
    const record=path.join(folder,'blank.build.json');
    const manifest=JSON.parse(fs.readFileSync(record));
    const step=path.join(folder,'blank.step');
    const bytes=Buffer.from(namedPartStep(fs.readFileSync(step,'utf8'),name));
    fs.writeFileSync(step,bytes);
    manifest.source_sha256=createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(record,JSON.stringify(manifest));
    const nodes=validateTree(manifest.native_tree);
    const spec=nodes && catiaHistory(nodes);
    console.log(name,nodes?.length,spec?.kind);
    if (name==='cross'||name==='inclined') {
      assert.equal(nodes.length,3);
      assert.equal(!!spec,name==='cross');
    }
    if(spec) fs.writeFileSync(path.join(out,name+'.json'),JSON.stringify(spec));
    const file=name+'.step';
    await history.publish(id,{archive,primarySource,sources:[primarySource],requestId:randomUUID()},new Map([[file,bytes]]),null);
    const url='http://127.0.0.1:'+server.address().port+'/api/projects/'+id+'/native-export';
    const post=()=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path:file,format:'FCStd'})});
    const response=await post();
    const result=await response.text();
    assert.equal(response.status,201,result);
    fs.copyFileSync(path.join(root,JSON.parse(result).path),path.join(out,name+'.FCStd'));
    fs.copyFileSync(step,path.join(out,file));
    if(name==='cross'){
      fs.appendFileSync(path.join(root,file),'\n');
      assert.equal((await post()).status,422,'stale history accepted');
    }
  }
  run(process.env.TEST_FREECAD_CMD,[path.resolve('tests/native-edit.py')],out);
  console.log(fs.readFileSync(path.join(out,'verified.txt'),'utf8'));
} finally { server.close(); }
