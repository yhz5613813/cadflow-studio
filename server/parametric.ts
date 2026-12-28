import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import type { Express } from 'express';
import { Store, HttpError, jsonRead, jsonWrite, rootOf, safePath } from './storage.js';
import { namedPartStep } from './step-names.js';
import { History } from './history.js';
import { encodePublication, verifiedCapture } from './builds.js';
import { DESIGN_ARCHIVE_FILE, DESIGN_INLINE_BYTES, DESIGN_MAX_BYTES, storePublication } from './design-storage.js';
import { captureFields, publishedCaptureFeedback } from './design-context.js';
import type { CaptureField } from '../shared/types.js';
import { parseDesignRecord, withholdDerivedGridRules } from '../shared/design-record.js';
import { runProcess } from './process.js';
import { tr } from '../shared/i18n.js';
import { outsideRequest } from './locale.js';

const resource = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../resources/parametric');
const delay = (n:number) => new Promise(ok=>setTimeout(ok,n));
async function pythonSources(root:string,relative=''):Promise<string[]>{
  const result:string[]=[];
  for(const entry of await fs.readdir(path.join(root,relative),{withFileTypes:true})){
    const name=path.join(relative,entry.name);
    if(entry.isDirectory()&&!['exports','__marimo__','__pycache__','.sca-editor'].includes(entry.name))result.push(...await pythonSources(root,name));
    else if(entry.isFile()&&entry.name.endsWith('.py'))result.push(name);
  }
  return result.sort();
}
type Worker = { editorId:string; port:number; abort:AbortController; done:Promise<unknown>; log:string; ended:boolean; ready:boolean };
const templates:Record<string,{entry:string;record:string;created:string}>={
  cylinder:{entry:'cylinder.py',record:'cylinder.build.json',created:'创建参数化圆柱'},
  plate:{entry:'plate.py',record:'plate.build.json',created:'创建参数化平板'},
  blank:{entry:'blank.py',record:'blank.build.json',created:'创建空白参数化程序'},
};
const sha256=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function notebookFeedback(manifest:Record<string,unknown>, formats:string[]) {
  const step = formats.find(name=>/\.(step|stp)$/i.test(name));
  if (!step || typeof manifest.source_sha256!=='string') return;
  const capture = publishedCaptureFeedback(manifest,step,manifest.source_sha256);
  if (manifest.design_status==='too-large') return {stage:'published',status:'too-large',capture};
  if (capture) return {stage:'published',status:'partial',capture};
}
/** `finished(id, open)` runs after a publish of project `id` has recorded its final job state; `open` is the published preview on success. `progress` runs when a publish starts and before a cell command is forwarded. */
export function parametricRoutes(app:Express, store:Store, history:History, finished:(id:string,open?:string)=>void=()=>{}, progress:(id:string,operation:string)=>void=()=>{}) {
  const workers=new Map<string,Worker>(), starting=new Map<string,Promise<Worker>>();
  const builds=new Map<string,AbortController>();
  const jobStates=new Map<string,any>();
  const workspace=(id:string)=>path.join(store.workspace(id),'parametric');
  // parametric/program.json records which template created the program; projects without it predate templates and are cylinders.
  async function program(id:string){
    const record=await jsonRead<any>(path.join(workspace(id),'program.json'),null);
    if(record){
      if(!Object.hasOwn(templates,record.template)||!/^[\w-]+\.py$/.test(record.entry))throw new HttpError(422,'参数化程序记录无效：parametric/program.json');
      return {template:String(record.template),entry:String(record.entry)};
    }
    return await fs.access(path.join(workspace(id),'cylinder.py')).then(()=>({template:'cylinder',entry:'cylinder.py'}),()=>null);
  }
  const config=()=>jsonRead<any>(path.join(store.root,'parametric-runtime.json'),null);
  const endpoint=(id:string)=>`/api/projects/${id}/parametric`;
  // Document-relative, served by parametric-proxy.ts on the CAStudio origin under any gateway prefix.
  const editorUrl=(id:string)=>`pm/${encodeURIComponent(id)}/`;
  async function stop(id:string) {
    workers.get(id)?.abort.abort();
    const pending=starting.get(id);if(pending)await pending.catch(()=>{});
    const worker=workers.get(id);if(worker){worker.abort.abort();await worker.done;workers.delete(id);}
  }
  // The editor page serves before its marimo kernel boots: kernel_state is starting | ready | failed (editor/server.py health).
  const health=async(port:number)=>{
    try{const r=await fetch(`http://127.0.0.1:${port}/api/health`,{signal:AbortSignal.timeout(1000)});return r.ok?await r.json() as {kernel_state?:string;kernel_error?:string|null}:null;}
    catch{return null;}
  };
  async function ensure(id:string,parent:string):Promise<Worker> {
    await store.project(id);
    const present=workers.get(id);
    if(present&&!present.ended&&present.ready){
      // A worker whose kernel failed or whose editor stopped answering is replaced, so the next start retries it.
      const state=await health(present.port);if(state&&state.kernel_state!=='failed')return present;
      await stop(id);
    }
    const pending=starting.get(id);if(pending)return pending;
    const task=(async()=>{
      const runtime=await config();if(!runtime)throw new HttpError(422,'未配置参数化建模环境');
      const prog=await program(id);if(!prog)throw new HttpError(422,tr('请先创建参数化程序','Create a parametric program first'));
      const socket=net.createServer();await new Promise<void>(ok=>socket.listen(0,'127.0.0.1',ok));
      const port=(socket.address() as net.AddressInfo).port;await new Promise<void>(ok=>socket.close(()=>ok()));
      const worker:Worker={editorId:randomUUID(),port,abort:new AbortController(),done:Promise.resolve(),log:'',ended:false,ready:false};
      workers.set(id,worker);
      worker.done=runProcess(runtime.python,['-u',path.join(resource,'bridge.py'),'serve',workspace(id),String(port),parent,prog.entry],
        {cwd:workspace(id),signal:worker.abort.signal,timeout:24*60*60*1000,output:t=>{worker.log=(worker.log+t).slice(-24000);}})
        .catch(e=>{worker.log+='\n'+e.message;}).finally(()=>{worker.ended=true;});
      for(let n=0;n<600;n++){
        if(worker.ended)throw new HttpError(422,worker.log);
        const state=await health(port);
        if(state?.kernel_state==='failed'){worker.abort.abort();await worker.done;throw new HttpError(422,tr(`参数化建模内核启动失败：${state.kernel_error||'未知错误'}\n${worker.log.slice(-4000)}`,`Parametric modeling kernel failed to start: ${state.kernel_error||'unknown error'}\n${worker.log.slice(-4000)}`));}
        if(state){worker.ready=true;return worker;}
        await delay(500);
      }
      worker.abort.abort();await worker.done;throw new HttpError(504,tr('参数化建模服务启动超时：','Parametric modeling service timed out while starting: ')+worker.log);
    })();
    starting.set(id,task);try{return await task;}finally{starting.delete(id);}
  }
  const base='/api/projects/:id/parametric';
  app.get('/api/parametric/runtime',async(_q,r)=>r.json({configured:!!await config(),upstream:'cadflow 0.2.0',commit:'0.2.0'}));
  app.get(base,async(q,r)=>{
    await store.project(String(q.params.id));const w=workers.get(String(q.params.id));
    const id=String(q.params.id),current=(await history.publications(id))[0];
    const published=current ? (current.archive.startsWith('parametric/') ? JSON.parse((await history.file(id,current.id,'parametric/published.json')).toString()) : null)
      : await jsonRead(path.join(workspace(id),'published.json'),null);
    const job=jobStates.get(String(q.params.id))||await jsonRead<any>(path.join(workspace(String(q.params.id)),'job.json'),null);
    const designFeedback=current && published?.manifest ? notebookFeedback(published.manifest,current.formats) : undefined;
    if(job?.state==='running'&&!builds.has(String(q.params.id))){job.state='interrupted';await jsonWrite(path.join(workspace(String(q.params.id)),'job.json'),job);}
    const prog=await program(String(q.params.id));
    // The kernel can fail after the page opened; the panel offers a restart, which /start performs for a failed kernel.
    const kernel=w&&!w.ended&&w.ready?await health(w.port).then(h=>h?{state:h.kernel_state??'ready',error:h.kernel_error??null}:{state:'failed',error:tr('编辑器无响应','The editor is not responding')}):null;
    r.json({exists:!!prog,kernel,template:prog?.template??null,entry:prog?.entry??null,
      running:!!w&&!w.ended,url:w&&!w.ended&&w.ready?editorUrl(id):null,editorId:w?.editorId,
      published,currentRevision:current?.id??null,designFeedback,
      job:job && {...job,designFeedback:job.state==='succeeded' && job.revision===current?.id &&
        current?.archive==='parametric/exports/'+job.id ? designFeedback : undefined},log:w?.log});
  });
  app.post(base+'/template',async(q,r)=>{
    const id=String(q.params.id);await store.project(id);const release=store.acquire(id);
    try{
      const name=String(q.body?.template??'cylinder');
      if(!Object.hasOwn(templates,name))throw new HttpError(400,tr('未知的参数化模板','Unknown parametric template'));
      const template=templates[name];
      const root=workspace(id);await fs.mkdir(root,{recursive:true});
      // `replace:true` swaps the template of an existing program: the editor stops, the old template files leave the workspace and stay in the history snapshot.
      const existing=await program(id);
      if(existing&&q.body?.replace!==true)throw new HttpError(409,tr('参数化程序已存在','A parametric program already exists'));
      if(existing&&builds.has(id))throw new HttpError(409,tr('正在发布 CAD，请稍候','Publishing CAD; please wait'));
      if(existing)await stop(id);
      await history.snapshot(id,existing?'更换参数化模板前':'创建参数化建模工作区前');
      const destination=await safePath(root,template.entry,false);
      const source=path.join(resource,'templates',template.entry);
      if(existing?.entry===template.entry){
        const temporary=path.join(root,'.template-'+randomUUID());
        try{
          await fs.copyFile(source,temporary);
          await fs.rename(temporary,destination);
        }finally{await fs.rm(temporary,{force:true});}
      }else{
        await fs.copyFile(source,destination,fs.constants.COPYFILE_EXCL).catch(error=>{
          if(error.code==='EEXIST')throw new HttpError(409,tr('目标文件已存在，请保留独立源码并选择其他模板','The target file already exists; keep that separate source and choose another template'));
          throw error;
        });
      }
      await jsonWrite(path.join(root,'program.json'),{template:name,entry:template.entry});
      if(existing&&existing.entry===templates[existing.template].entry&&existing.entry!==template.entry)
        await fs.rm(await safePath(root,existing.entry,false),{force:true});
      await history.snapshot(id,template.created);r.status(201).json({template:name,source:`parametric/${template.entry}`});
    }finally{release();}
  });
  app.post(base+'/start',async(q,r)=>{
    if(builds.has(String(q.params.id)))throw new HttpError(409,tr('正在发布 CAD，请稍候','Publishing CAD; please wait'));
    const id=String(q.params.id), release=store.acquire(id);
    try{
      await history.recover(id);
      const worker=await ensure(id,`http://127.0.0.1:${process.env.STUDIO_PORT||4317}`);
      r.json({url:editorUrl(id),agentApi:endpoint(id),editorId:worker.editorId});
    }finally{release();}
  });
  app.post(base+'/stop',async(q,r)=>{
    const id=String(q.params.id);await store.project(id);const release=store.acquire(id);
    try{await stop(id);r.json({ok:true});}finally{release();}
  });
  const editorChanged=()=>new HttpError(409,tr('编辑器已变化，请重新读取参数单元','The editor has changed. Read the cells again.'));
  // A constrained proxy for the built-in agent: no arbitrary upstream URL or path.
  const operations=new Set(['snapshot','cells','sdk','workspace','studio/selected']);
  const commands=new Set(['cells/edit','cells/insert','cells/delete','cells/run','workspace/open','studio/select']);
  app.all(base+'/agent/{*operation}',async(q,r)=>{
    await store.project(String(q.params.id));const operation=Array.isArray(q.params.operation)?q.params.operation.join('/'):String(q.params.operation);
    if(!(q.method==='GET'?operations:commands).has(operation)||!['GET','POST'].includes(q.method))throw new HttpError(400,tr('不支持的建模操作','Unsupported modeling operation'));
    if(builds.has(String(q.params.id)))throw new HttpError(409,tr('正在发布 CAD，请稍候','Publishing CAD; please wait'));
    const id=String(q.params.id),write=q.method==='POST';
    const pending=starting.get(id);if(pending)await pending;
    const release=write?store.acquire(id):undefined;
    try{
      const w=workers.get(id);if(!w||w.ended||!w.ready)throw new HttpError(409,tr('请先打开参数化建模','Open parametric modeling first'));
      let body=q.body;
      if(write&&operation.startsWith('cells/')){
        const {partId,baseRevision,editorId,...command}=q.body??{};
        if(editorId!==w.editorId)throw editorChanged();
        if(partId!==(await store.project(id)).partId)throw new HttpError(409,tr('零件已更换','The part has changed'));
        if(baseRevision!==((await history.publications(id))[0]?.id??null))throw new HttpError(409,tr('当前修订已变化','The current revision has changed'));
        if(operation==='cells/edit'&&typeof command.base!=='string')
          throw new HttpError(409,tr('请先读取单元源码','Read the cell source before editing'));
        body=command;
      }
      if(write)progress(id,operation);
      const response=await fetch(`http://127.0.0.1:${w.port}/api/${operation}`,{method:q.method,headers:{'Content-Type':'application/json'},body:write?JSON.stringify(body):undefined,signal:AbortSignal.timeout(write?60*60*1000:120000)});
      r.set('X-CAStudio-Editor-Id',w.editorId).status(response.status).type(response.headers.get('content-type')||'application/json').send(Buffer.from(await response.arrayBuffer()));
    }finally{release?.();}
  });
  app.post(base+'/publish',async(q,r)=>{
    const id=String(q.params.id);await store.project(id);
    // An editor that is still starting cannot confirm its saved state yet; wait for it before taking the lock.
    const pending=starting.get(id);if(pending)await pending.catch(()=>{});
    if(builds.has(id))throw new HttpError(409,tr('已有参数化构建正在进行','A parametric build is already running'));
    const release=store.acquire(id,'发布参数化模型');const runtime=await config();if(!runtime){release();throw new HttpError(422,tr('未配置参数化建模环境','Parametric modeling environment is not configured'));}
    const abort=new AbortController();builds.set(id,abort);
    try{
      await history.recover(id);
      if(q.body?.partId!==undefined&&q.body.partId!==(await store.project(id)).partId)throw new HttpError(409,tr('零件已更换','The part has changed'));
      const releases=await history.publications(id);
      const requestId=q.body?.requestId ?? randomUUID();
      if(typeof requestId!=='string'||!requestId||requestId.length>128)throw new HttpError(400,tr('请求编号无效','Invalid request ID'));
      const prior=releases.find(p=>p.requestId===requestId);
      if(prior){
        if(prior.restoredFrom||!prior.archive.startsWith('parametric/'))throw new HttpError(409,tr('请求编号已用于其他操作','This request ID was already used for another operation'));
        const pointer=JSON.parse((await history.file(id,prior.id,'parametric/published.json')).toString());
        builds.delete(id);release();r.json({id:path.basename(prior.archive),state:'succeeded',revision:prior.id,
          designFeedback:notebookFeedback(pointer.manifest,prior.formats)});return;
      }
      const baseRevision=releases[0]?.id??null;
      if(q.body?.baseRevision!==undefined&&q.body.baseRevision!==baseRevision)throw new HttpError(409,tr('当前修订已变化','The current revision has changed'));
      const w=workers.get(id);
      const editorId=w&&!w.ended?w.editorId:null;
      if(editorId!==null||q.body?.editor!==undefined||q.body?.editorId!==undefined){
        if(q.body?.editorId!==editorId||(q.body?.editor&&editorId===null))throw editorChanged();
        if(q.body?.baseRevision===undefined)throw new HttpError(409,tr('请确认当前修订','Confirm the current revision'));
      }
      const editorSettled=async(worker:Worker)=>{
        const response=await fetch(`http://127.0.0.1:${worker.port}/api/castudio/settled`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(q.body.editor),signal:AbortSignal.timeout(5000)});
        const state=await response.json() as {ready:boolean;error?:string};
        if(!response.ok)throw new HttpError(response.status,state.error||'无法确认编辑状态');
        return state.ready;
      };
      if(w&&!w.ended){
        if(!w.ready)throw new HttpError(409,tr('参数化编辑器尚未就绪，请稍后发布','The parametric editor is not ready yet; publish later'));
        if(!q.body?.editor)throw new HttpError(409,tr('请通过建模面板发布，以确认编辑内容已保存','Publish from the modeling panel so saved edits can be confirmed'));
        let settled=false;
        for(let n=0;n<240;n++){
          if(abort.signal.aborted)throw new HttpError(409,tr('已取消发布','Publish cancelled'));
          if(await editorSettled(w)){settled=true;break;}await delay(500);
        }
        if(!settled)throw new HttpError(409,tr('编辑保存或建模尚未完成，请等待后重新发布','Saving edits or modeling is not finished; wait, then publish again'));
      }
      const prog=await program(id);if(!prog)throw new HttpError(422,tr('请先创建参数化程序','Create a parametric program first'));
      const template=templates[prog.template];
      const part=(await store.parts(rootOf(id))).find(p=>p.id===id)!;
      const stem=releases[0]?.archive.startsWith('parametric/') ? path.parse(releases[0].formats[0]).name
        : /^[a-zA-Z0-9_-]+$/.test(part.name) ? part.name : path.parse(prog.entry).name;
      await history.checkOutputs(id,[stem+'.step',stem+'.scadpkg'],q.body?.confirmFiles);
      await history.snapshot(id,'参数化 CAD 发布前');
      const rid=randomUUID(),root=workspace(id),output=path.join(root,'exports',rid);
      await safePath(root,prog.entry);
      const snapshot=path.join(output,'source');await fs.mkdir(snapshot,{recursive:true});
      // Freeze all local Python modules and their hashes. The editor keeps running; the build reads only this copy, so the exports describe exactly the frozen source.
      const frozen:Record<string,string>={};
      for(const name of await pythonSources(root)){
        await fs.mkdir(path.dirname(path.join(snapshot,name)),{recursive:true});await fs.copyFile(await safePath(root,name),path.join(snapshot,name));
        frozen[name]=sha256(await fs.readFile(path.join(snapshot,name)));
      }
      const unchanged=async(directory:string)=>{
        const names=await pythonSources(directory);
        return JSON.stringify(names)===JSON.stringify(Object.keys(frozen).sort())&&(await Promise.all(names.map(async name=>sha256(await fs.readFile(path.join(directory,name)))===frozen[name]))).every(Boolean);
      };
      const job:any={id:rid,state:'running',createdAt:new Date().toISOString(),log:'',sourceHash:frozen[prog.entry]};
      jobStates.set(id,job);
      await jsonWrite(path.join(root,'job.json'),job);
      const task=async()=>{
        let finalState='succeeded';
        const receipt=path.join(store.projectRoot(id),rid+'.capture.json');
        try{
          // Per-cell caching is disabled in the runtime (bridge.py, stage 1), so building from a copy costs nothing extra. Saved slider values stay keyed to the live notebook path, hence params_from.
          const result=await runProcess(runtime.python,['-u',path.join(resource,'bridge.py'),'build',path.join(snapshot,prog.entry),output,prog.template,path.join(root,prog.entry),'--capture-receipt',receipt],
            {cwd:snapshot,signal:abort.signal,timeout:60*60*1000,output:t=>{job.log=(job.log+t).slice(-32000);}});
          job.exitCode=result.code;job.timedOut=result.timedOut;
          if(result.code!==0||result.timedOut||abort.signal.aborted)throw Error('CAD 进程退出码 '+result.code+(result.timedOut?'（超时）':'')+'\n'+job.log.slice(-5000));
          if(!await unchanged(snapshot))throw Error('构建期间冻结的源码被修改，产物未发布');
          const recordFile=await safePath(output,template.record);
          const tooLarge=()=>new HttpError(413,tr('发布记录超过 64 MiB','Publication exceeds 64 MiB'));
          if((await fs.stat(recordFile)).size>DESIGN_MAX_BYTES)throw tooLarge();
          const payload=await fs.readFile(recordFile);
          if(payload.length>DESIGN_MAX_BYTES)throw tooLarge();
          const manifest=JSON.parse(payload.toString('utf8'));
          const step=`${prog.template}.step`;
          const stepFile=path.join(output,step),bytes=await fs.readFile(stepFile);
          if(!manifest||manifest.source_sha256!==sha256(bytes))throw Error('CAD 与构建记录不匹配');
          if(Object.hasOwn(manifest,'design_archive'))throw Error(tr('构建记录不能指定设计归档','Build record cannot supply design_archive'));
          const design=parseDesignRecord(manifest.design_record);
          const bridgeTrim:CaptureField[]=[];
          if(manifest.design_capture !== undefined){
            const claim=manifest.design_capture;
            delete manifest.design_capture;
            if(manifest.notebook_sha256===frozen[prog.entry] && (claim===null || Array.isArray(claim?.parameters)) && !manifest.design_status)
              manifest.design_capture=await verifiedCapture(receipt,step,payload,claim,design,
                claim===null ? [] : claim.parameters.map((name:string)=>({name,value:manifest.parameters?.[name]})),undefined,undefined,bridgeTrim);
          }
          if(!manifest.design_capture && manifest.geometry_kind==='surface' && design){
            const {record,affected}=withholdDerivedGridRules(design);
            if(affected.size){
              // The snapshot includes ordinary constants and the graph can declare its own symbols.
              // Use the bridge's parser on the frozen notebook without executing its cells again.
              let declarations='';
              const check=await runProcess(runtime.python,['-I','-c',[
                'import sys',
                'from castudio_runtime.runtime.params import list_parameters',
                'if any(s.kind != "bool" for s in list_parameters(sys.argv[1])): print("CASTUDIO_NUMERIC_INPUTS")',
              ].join('\n'),path.join(snapshot,prog.entry)],{cwd:snapshot,signal:abort.signal,timeout:30000,output:t=>{declarations+=t;}});
              if(check.code!==0||check.timedOut)throw Error('无法读取笔记本参数声明\n'+declarations.slice(-5000));
              if(declarations.includes('CASTUDIO_NUMERIC_INPUTS'))manifest.design_record=record;
            }
          }
          const named=Buffer.from(namedPartStep(bytes.toString('utf8'),part.name));
          await fs.writeFile(stepFile,named);
          manifest.source_sha256=sha256(named);
          const archive='parametric/exports/'+rid;
          const surface=manifest.geometry_kind==='surface';
          const published={template:prog.template,source:archive+'/'+step,preview:archive+'/'+(surface?step:prog.template+'.scadpkg'),manifest,createdAt:new Date().toISOString(),sourceChangedDuringBuild:false};
          const captured=[...bridgeTrim,...captureFields(manifest.design_capture)];
          let encoded=encodePublication(published,manifest.design_capture,bridgeTrim);
          // Match script publications: keep the STEP if its design graph alone cannot fit.
          if(Buffer.byteLength(encoded)>DESIGN_MAX_BYTES && (manifest.design_record || manifest.native_tree)){
            delete manifest.design_record;
            delete manifest.native_tree;
            delete manifest.design_capture;
            manifest.design_status='too-large';
            manifest.trim=captured.length ? captured.join(',') : undefined;
            encoded=JSON.stringify(published);
          }
          if(Buffer.byteLength(encoded)>DESIGN_MAX_BYTES)throw tooLarge();
          const pointer=await storePublication(output,encoded,true);
          const index=JSON.parse(pointer.toString('utf8'));
          const pretty=Buffer.from(JSON.stringify(index.manifest,null,2));
          const archiveBytes=pretty.length<=DESIGN_INLINE_BYTES ? pretty : Buffer.from(JSON.stringify(index.manifest));
          // Replace the launcher file atomically, without following a link or reformatting the checked bytes.
          const temporary=recordFile+'.'+randomUUID()+'.tmp';
          await fs.writeFile(temporary,archiveBytes,{mode:0o600,flag:'wx'});
          try {
            // Keep jsonWrite's Windows sharing-violation retries on the launcher output.
            for(let attempt=0;;attempt++){
              try{await fs.rename(temporary,recordFile);break;}
              catch(error){
                if(process.platform!=='win32'||!['EPERM','EBUSY','EACCES'].includes((error as NodeJS.ErrnoException).code||'')||attempt>=8)throw error;
                await delay(25*(attempt+1));
              }
            }
          } finally {await fs.rm(temporary,{force:true});}
          const formats=new Map([[stem+'.step',named]]);
          if(!surface){
            const preview=await fs.readFile(await safePath(output,prog.template+'.scadpkg'));
            if(!preview.length)throw Error('缺少预览包');
            formats.set(stem+'.scadpkg',preview);
          }
          const sources=Object.keys(frozen).map(name=>'parametric/'+name.split(path.sep).join('/'));
          const edits=new Map([['parametric/published.json',pointer]]);
          const archiveHashes=index.manifest.design_archive ? new Map([
            [archive+'/'+template.record,sha256(archiveBytes)],
            [archive+'/'+DESIGN_ARCHIVE_FILE,index.manifest.design_archive.sha256 as string],
          ]) : undefined;
          const revision=await history.publish(id,{requestId,archive,primarySource:'parametric/'+prog.entry,sources},formats,baseRevision,edits,async()=>{
            if(w&&!await editorSettled(w))throw Error('编辑器存在未保存内容');
            abort.signal.throwIfAborted();
            if(!await unchanged(root)||JSON.stringify(await program(id))!==JSON.stringify(prog))throw Error('构建期间源码已变化，请重新发布');
          },q.body?.confirmFiles,q.body?.relationPin,archiveHashes);
          job.published=index;job.revision=revision.id;
        }catch(e){finalState=abort.signal.aborted?'cancelled':'failed';job.error=(e as Error).message;}
        finally{
          try{await fs.rm(receipt,{force:true});await jsonWrite(path.join(root,'job.json'),{...job,state:finalState});}
          finally{job.state=finalState;jobStates.delete(id);builds.delete(id);release();finished(id,job.state==='succeeded'?job.published?.preview:undefined);}
        }
      };
      progress(id,'publish');
      void outsideRequest(task).catch(error=>console.error('参数化发布记录保存失败',error));r.status(202).json(job);
    }catch(e){jobStates.delete(id);builds.delete(id);release();throw e;}
  });
  app.post(base+'/cancel',async(q,r)=>{await store.project(String(q.params.id));builds.get(String(q.params.id))?.abort();r.json({ok:true});});
  const workerPort=(id:string)=>{const w=workers.get(id);return w&&!w.ended&&w.ready?w.port:null;};
  return {workerPort,dispose:async()=>{for(const abort of builds.values())abort.abort();await Promise.allSettled([...workers.keys()].map(stop));}};
}
