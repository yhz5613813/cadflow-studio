import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Store, HttpError, jsonRead, jsonWrite, safePath } from './storage.js';
import { runProcess } from './process.js';
import type { Express } from 'express';
import { tr } from '../shared/i18n.js';
import { outsideRequest } from './locale.js';
/** Only `solid_static` runs are produced; records without `analysis` or with the legacy shell type are listed but their results are no longer supported. */
type Run = { id:string; state:string; createdAt:string; analysis?:string; source:string; sourceHash:string; material?:{E_MPa:number;nu:number}; log:string; output?:string; error?:string; summary?:any; progress?:any };
/** `changed(id)` runs when a run of project `id` starts and after it has recorded its final state. */
export function structuralRoutes(app:Express,store:Store,changed:(id:string)=>void=()=>{}) {
  const active=new Map<string,{abort:AbortController;done:Promise<void>}>();
  let preparing=false;
  const root=(id:string)=>path.join(store.workspace(id),'structural');
  const valid=(id:string)=>{if(!/^[a-f0-9-]{36}$/.test(id))throw new HttpError(400,tr('无效任务编号', 'Invalid job ID'));return id;};
  const config=()=>jsonRead<any>(path.join(store.root,'structural-runtime.json'),null);
  const workRoot=(runtime:any)=>runtime?.workRoot||path.join(store.root,'structural-work');
  // run.json keeps the absolute output folder of the install that ran it; after the data moves (another drive)
  // the folder is found again under the current work root, and the stored path is used only when that one is missing.
  const outputOf=async(r:Run)=>{
    if(!r.output)return undefined;
    const current=path.join(workRoot(await config()),r.id);
    return current===r.output?current:await fs.access(current).then(()=>current,()=>r.output);
  };
  const read=async(id:string,rid:string)=> {
    await store.project(id);
    const folder=path.join(root(id),valid(rid));let r=await jsonRead<Run|null>(path.join(folder,'run.json'),null);
    if(!r)throw new HttpError(404,tr('任务不存在', 'Job does not exist'));
    if(['queued','running'].includes(r.state)&&!active.has(rid)){
      // A worker can finish between the first disk read and the active-map check.
      const latest=await jsonRead<Run|null>(path.join(folder,'run.json'),null);
      if(latest)r=latest;
      if(['queued','running'].includes(r.state)&&!active.has(rid)){r.state='interrupted';await jsonWrite(path.join(folder,'run.json'),r);}
    }
    r.output=await outputOf(r);
    r.progress=await jsonRead(path.join(r.output||path.join(folder,'result'),'status.json'),null);
    return r;
  };
  app.get('/api/structural/runtime',async(_req,res)=>{const c=await config();res.json({configured:!!c,analyses:['solid_static'],version:'0.2.0'});});
  // Faces of a solid STEP for support and load selection; results are cached per file hash under the work root.
  const inspectGeometry=async(runtime:any,src:string,hash:string)=>{
    const folder=path.join(workRoot(runtime),'inspect',hash);
    let geometry=await jsonRead<any>(path.join(folder,'geometry.json'),null);
    if(!geometry){
      let log='';
      const result=await runProcess(runtime.python,['-u','-m','structural_sim','inspect',src,'--output',folder],{cwd:runtime.packageRoot,timeout:10*60*1000,output:t=>{log=(log+t).slice(-8000);}});
      geometry=await jsonRead<any>(path.join(folder,'geometry.json'),null);
      if(result.code!==0||!geometry)throw new HttpError(422,tr('模型检查失败：', 'Model check failed: ')+(log.trim().split('\n').pop()||tr('未知错误', 'Unknown error')));
    }
    return {geometry,folder};
  };
  app.post('/api/projects/:id/structural/inspect',async(req,res)=>{
    const id=String(req.params.id);await store.project(id);
    const runtime=await config();if(!runtime)throw new HttpError(422,tr('尚未配置结构求解环境', 'The structural solver environment is not configured'));
    const src=await safePath(store.workspace(id),String(req.body.source||''));
    if(!/\.(step|stp)$/i.test(src))throw new HttpError(400,tr('请选择 STEP 文件', 'Choose a STEP file'));
    const hash=createHash('sha256').update(await fs.readFile(src)).digest('hex');
    const {geometry,folder}=await inspectGeometry(runtime,src,hash);
    const display=await jsonRead<any>(path.join(folder,'display.json'),null);
    res.json({sourceHash:hash,bounds_m:geometry.bounds_m,components:geometry.components.map((c:any)=>({id:c.id,name:c.name})),
      named_selections:geometry.named_selections,surfaces:geometry.surfaces.map((s:any)=>({id:s.id,name:s.name,area_m2:s.area_m2})),display});
  });
  app.get('/api/projects/:id/structural',async(req,res)=>{
    await store.project(req.params.id);const names=await fs.readdir(root(req.params.id)).catch(()=>[]);
    const rows=await Promise.all(names.filter(n=>/^[a-f0-9-]{36}$/.test(n)).map(n=>read(req.params.id,n)));
    res.json(rows.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)));
  });
  app.get('/api/projects/:id/structural/:run',async(req,res)=>res.json(await read(req.params.id,req.params.run)));
  app.post('/api/projects/:id/structural',async(req,res)=>{
    const id=String(req.params.id);await store.project(id);
    if(active.size||preparing)throw new HttpError(409,tr('已有结构分析正在运行', 'A structural analysis is already running'));
    preparing=true;
    try {
    const runtime=await config();if(!runtime)throw new HttpError(422,tr('尚未配置结构求解环境', 'The structural solver environment is not configured'));
    const source=String(req.body.source||'');const src=await safePath(store.workspace(id),source);
    if(!/\.(step|stp)$/i.test(src))throw new HttpError(400,tr('请选择 STEP 文件', 'Choose a STEP file'));
    if(req.body.analysis!=='solid_static')throw new HttpError(400,tr('仅支持通用实体分析（analysis: solid_static）', 'Only general solid analysis is supported (analysis: solid_static)'));
    if(typeof req.body.case!=='object'||req.body.case===null)throw new HttpError(400,tr('通用实体分析需要约束与载荷设置', 'General solid analysis needs supports and loads'));
    const E_MPa=req.body.case.material?.young_modulus_Pa/1e6,nu=req.body.case.material?.poisson_ratio;
    if(!(typeof E_MPa==='number'&&E_MPa>0&&E_MPa<=1e6))throw new HttpError(400,tr('弹性模量 E 应为 0 到 1000000 MPa 之间的正数', "Young's modulus E must be a positive number up to 1000000 MPa"));
    if(!(typeof nu==='number'&&nu>=0&&nu<.49))throw new HttpError(400,tr('泊松比 ν 应大于等于 0 且小于 0.49', "Poisson's ratio ν must be at least 0 and less than 0.49"));
    const release=store.acquire(id,'运行结构仿真');const rid=randomUUID(),folder=path.join(root(id),rid);
    const r:Run={id:rid,state:'running',createdAt:new Date().toISOString(),analysis:'solid_static',source,sourceHash:'',material:{E_MPa,nu},log:''};
    let handedOff=false;
    try {
      const bytes=await fs.readFile(src);
      r.output=path.join(workRoot(runtime),rid);
      r.sourceHash=createHash('sha256').update(bytes).digest('hex');
      await fs.mkdir(folder,{recursive:true});
      const snapshot=path.join(folder,'source.step');await fs.writeFile(snapshot,bytes);
      const loadCase={...req.body.case};
      if(loadCase.assembly_mode==='independent'){
        const {geometry}=await inspectGeometry(runtime,snapshot,r.sourceHash);
        const overrides=loadCase.component_materials;
        if(overrides!==undefined&&(overrides===null||typeof overrides!=='object'||Array.isArray(overrides)))throw new HttpError(400,tr('组件材料应按组件编号指定', 'Component materials must be keyed by component ID'));
        loadCase.component_materials={...Object.fromEntries(geometry.components.map((c:{id:number})=>[c.id,loadCase.material])),...overrides};
      }
      const request={analysis:'solid_static',geometry:snapshot,geometry_sha256:r.sourceHash,units:'mm',case:loadCase};
      await jsonWrite(path.join(folder,'request.json'),request);await jsonWrite(path.join(folder,'run.json'),r);
      const abort=new AbortController();
      const done=outsideRequest(()=>Promise.resolve().then(async()=>{
        try {
          const result=await runProcess(runtime.python,['-u','-m','structural_sim','run',path.join(folder,'request.json'),'--output',r.output!,'--solver',runtime.solver],
            {cwd:runtime.packageRoot,signal:abort.signal,timeout:12*60*60*1000,output:t=>{r.log=(r.log+t).slice(-64000);}});
          // The CLI's last log line names the failure (validation or solver); it leads the message so the panel's first line explains it.
          if(result.code!==0||result.timedOut)throw Error(result.timedOut?'求解超时':[(await jsonRead<any>(path.join(r.output!,'status.json'),null))?.detail,r.log.slice(-2500)].filter(Boolean).join('\n'));
          const manifest=await jsonRead<any>(path.join(r.output!,'manifest.json'),null);
          if(!manifest||manifest.source_sha256!==r.sourceHash)throw Error('结果与源模型不匹配');
          r.summary=manifest.summary;r.state='succeeded';
        }catch(e){r.state=abort.signal.aborted?'cancelled':'failed';r.error=(e as Error).message;}
        finally{await jsonWrite(path.join(folder,'run.json'),r);active.delete(rid);release();changed(id);}
      }));
      active.set(rid,{abort,done});handedOff=true;changed(id);res.status(202).json(r);
    }finally{if(!handedOff)release();}
    }finally{preparing=false;}
  });
  app.post('/api/projects/:id/structural/:run/cancel',async(req,res)=>{
    await read(req.params.id,req.params.run);const a=active.get(req.params.run);if(a){a.abort.abort();await a.done;}res.json(await read(req.params.id,req.params.run));
  });
  app.get('/api/projects/:id/structural/:run/file',async(req,res)=>{
    const r=await read(req.params.id,req.params.run);
    if(r.state!=='succeeded')throw new HttpError(409,tr('计算尚未成功', 'The analysis has not succeeded yet'));
    const file=await safePath(r.output||path.join(root(req.params.id),r.id,'result'),String(req.query.path||''));
    if(req.query.download==='1')res.download(file);else res.sendFile(file);
  });
  // A queued/running record without a live worker was interrupted (read() rewrites it the same way).
  return {running:(rid:string)=>active.has(rid),dispose:async()=>{for(const a of active.values())a.abort.abort();await Promise.allSettled([...active.values()].map(a=>a.done));}};
}
