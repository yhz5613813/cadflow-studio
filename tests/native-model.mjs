import {Store,jsonWrite} from '../server/storage.ts'
import {Builds} from '../server/builds.ts'
import {History} from '../server/history.ts'
import {Events} from '../server/events.ts'
import {nativeExport,surfaceSpec,validateTree} from '../server/native-export.ts'
import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
const root=await fs.mkdtemp(path.resolve('model-test-'))
console.log(root)
const store=new Store(root)
await store.init()
await jsonWrite(path.join(root,'runtime.json'),{executable:process.env.TEST_CAD_PYTHON})
const builds=new Builds(store,new History(store),new Events())
const cases={
  offset:`# ---- feature: base ----
base=m.box(70,37,18)
# ---- feature: blind ----
tool=m.translate(m.cylinder(5,12),31,13,9)
m.cut(base,tool).export_step('body.step')`,
  loft:`# ---- feature: loft ----
sections=[m.circle_profile(r,(x,0,z)) for x,r,z in [(0,19,0),(3,14,25),(1,24,50)]]
m.loft(sections,solid=False).export_step('body.step')`,
  sweep:`# ---- feature: sweep ----
section=m.circle_profile(4)
guide=m.polyline([(0,0,0),(0,0,35)])
m.sweep(section,guide,solid=False).export_step('body.step')`
}
for(const [name,code] of Object.entries(cases)){
 const {id}=await store.createProject(name)
 const run=await builds.start(id,'model.py',null,null,'cadflow','from cadflow import Model\nm=Model()\n'+code+'\n')
 let ready
 do{
  await new Promise(r=>setTimeout(r,150))
  ready=await builds.read(id,run.id)
 }while(['preparing','running'].includes(ready.state))
 assert.equal(ready.state,'succeeded',ready.log.slice(-500))
 await builds.publish(id,run.id)
 const folder=store.workspace(id), archive='builds/'+run.id
 const manifest=JSON.parse(await fs.readFile(path.join(folder,archive,'studio-build-manifest.json')))
 const tree=manifest.native_tree
 if(name==='offset'){
   assert.equal(validateTree(tree)?.length,3)
   assert.ok(ready.featureRegions.length)
   const output=await nativeExport(folder,'model.step','FCStd',archive)
   await fs.writeFile(path.join(root,'offset.FCStd'),output)
 }else{
   assert.ok(ready.featureRegions?.length,ready.log.slice(-500))
   const spec=surfaceSpec(tree?.surface)
   assert.equal(spec?.op,name)
   await fs.writeFile(path.join(root,name+'.json'),JSON.stringify(spec))
 }
 console.log('PASS',name,ready.featurePreview)
}
await builds.dispose()
