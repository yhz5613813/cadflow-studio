// Integration test: a real parametric build, STEP datum checks, restore and open skins.
import { Store,jsonWrite } from '../server/storage.ts'
import { History } from '../server/history.ts'
import { saveRelations } from '../server/relations.ts'
import { parametricRoutes } from '../server/parametric.ts'
import express from 'express'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import fs from 'node:fs/promises'
import path from 'node:path'
import assert from 'node:assert/strict'
const dir=await fs.mkdtemp(path.resolve('publication-test-'))
const store=new Store(dir)
await store.init()
await jsonWrite(path.join(dir,'parametric-runtime.json'),{python:process.env.TEST_CAD_PYTHON})
const history=new History(store)
const {id,partId}=await store.createProject('probe')
const app=express()
app.use(express.json())
const manager=parametricRoutes(app,store,history)
const server=app.listen(0,'127.0.0.1')
await once(server,'listening')
const base='http://127.0.0.1:'+server.address().port+'/api/projects/'+id+'/parametric'
const post=(route,body)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
const entry=path.join(store.workspace(id),'parametric/blank.py')
async function publish(code,ok=true){
  await fs.writeFile(entry,code)
  const status=await (await fetch(base)).json()
  assert.equal(status.running,false)
  assert.ok(Object.hasOwn(status,'currentRevision'))
  const response=await post('/publish',{partId,baseRevision:status.currentRevision,editorId:null})
  assert.equal(response.status,202,await response.text())
  for(let i=0;i<600;i++){
    const {job}=await (await fetch(base)).json()
    if(job.state==='running'){await delay(200);continue}
    assert.equal(job.state,ok?'succeeded':'failed',job.error)
    if(!ok)assert.match(job.error,/实测/)
    return (await history.publications(id))[0]
  }
  throw Error('Timed out')
}
try{
  assert.equal((await post('/template',{template:'blank'})).status,201)
  const original=await fs.readFile(entry,'utf8')
  const anchors=[{name:'base',point:[0,0,-30],direction:[0,0,1]},{name:'top',point:[0,0,80],direction:[0,0,-1]}]
  const set=(mm,baseline)=>saveRelations(store,id,{partId,baseline},mm?{step:{anchors,offsets:[
    {a:'base',b:'top',axis:'z',mm,tolerance:0.01,evidence:'section',toleranceSource:'test'}
  ]}}:{},'test edit')
  await set(20,0)
  const first=await publish(original)
  const changed=original.replace('HEIGHT = 20.0','HEIGHT = 32.0')
  assert.equal((await publish(changed,false)).id,first.id)
  await set(32,1)
  const next=await publish(changed)
  await assert.rejects(history.restorePublication(id,first.id,next.id,randomUUID()),/实测/)
  assert.equal((await history.publications(id))[0].id,next.id)
  await set(null,2)
  await history.restorePublication(id,first.id,next.id,randomUUID())
  console.log('PASS initial, rejected mismatch, update, rejected restore, clear and restore')
  const skin=original.split('    body = cad.make_box_rsolid')[0]+
    '    body = cad.make_bezier_surface_rface([[(0,0,0),(0,WIDTH,8)],[(LENGTH,0,20),(LENGTH,WIDTH,-2)]])\n    return (body,)\n\n# cadflow: surface\n'
  const result=await publish(skin)
  assert.equal(result.formats.length,1)
  assert.match(result.formats[0],/\.step$/i)
  assert.equal(result.formats[0],first.formats[0])
  const published=JSON.parse(await fs.readFile(path.join(store.workspace(id),'parametric/published.json'),'utf8'))
  assert.equal(published.preview,published.source)
  console.log('PASS face-only notebook published as STEP')
}finally{await manager.dispose();server.close()}
