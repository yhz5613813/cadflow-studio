import {useEffect,useState,useRef} from 'react';
import {LoaderCircle,SlidersHorizontal} from 'lucide-react';
import {request} from '../api';
import {Empty,StepIndicator} from './Steps';
import type {ModelOrigin} from './model-origin';
import {tr} from '../../shared/i18n';

// The server also offers `blank` (a box notebook the Agent rewrites); it has no card here, the conversation card covers new geometry.
const templates=()=>[
 {id:'cylinder',name:tr('圆柱壳','Cylindrical shell'),text:tr('加筋圆柱壳：外径、总高、蒙皮厚、翻边孔、纵环筋。','Stiffened cylindrical shell: outer diameter, total height, skin thickness, flanged holes, longitudinal and ring stiffeners.'),caps:[tr('可结构仿真','Structural analysis'),tr('可热仿真','Thermal analysis')]},
 {id:'plate',name:tr('平板','Flat plate'),text:tr('长、宽、厚与可选孔阵列。','Length, width, thickness and an optional hole pattern.'),caps:[tr('可结构仿真','Structural analysis'),tr('可热仿真','Thermal analysis')]},
];
const noParameters=():Record<Exclude<ModelOrigin,'notebook'>,string>=>({script:tr('脚本模型','Script model'),imported:tr('导入模型无参数','Imported models have no parameters'),other:tr('暂无可调参数','No adjustable parameters')});
/**
 * Parametric page: ① 从哪里开始 (conversation, a template, or an import) → ② 编辑参数 (the editor opens by itself) → ③ 发布. The editor frame stays mounted while another step is shown so publishing can confirm its saved state.
 * `model` is the part's current model; when it does not come from the parametric program the page offers 让 Agent 转为参数化 (`convert`) or 从模板新建 instead of the steps.
 * `describe` and `convert` start a conversation draft for the Agent and return the hint to show; `importModel` opens the import file picker.
 */
export function ParametricPanel({projectId,model,adjust,changed,simulate,open,describe,convert,importModel,active=true}:{projectId:string;adjust?:()=>void;model?:{path:string;origin:ModelOrigin};changed:()=>Promise<void>;simulate:(source:string)=>void;open:(path:string)=>void;describe?:()=>string;convert?:()=>string;importModel:()=>void;active?:boolean}){
 const [described,setDescribed]=useState(''),[fromTemplate,setFromTemplate]=useState(false);
 useEffect(()=>{setFromTemplate(false);setDescribed('');},[model?.path]);
 const foreign=model&&model.origin!=='notebook'&&!fromTemplate?model.origin:null;
 const base=`api/projects/${projectId}/parametric`;
 const [state,setState]=useState<any>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[url,setUrl]=useState('');
 const [picked,setPicked]=useState<1|2|3|null>(null),[starting,setStarting]=useState(false),[startError,setStartError]=useState(''),[stopped,setStopped]=useState(false),[replacing,setReplacing]=useState('');
 const frame=useRef<HTMLIFrameElement>(null);
 const prepareEditor=()=>new Promise<any>((resolve,reject)=>{
  if(!url){resolve(undefined);return;}
  // randomUUID exists only in secure contexts; plain-HTTP intranet pages need the fallback.
  const requestId=globalThis.crypto?.randomUUID?.()??(Math.random().toString(36).slice(2)+Date.now().toString(36));
  const cleanup=()=>{clearTimeout(timer);window.removeEventListener('message',receive);};
  const receive=(e:MessageEvent)=>{if(e.source===frame.current?.contentWindow&&e.origin===new URL(url,window.location.href).origin&&e.data?.type==='castudio.prepared'&&e.data.requestId===requestId){cleanup();resolve(e.data.editor);}};
  const timer=setTimeout(()=>{cleanup();reject(Error(tr('编辑器尚未就绪，无法确认保存状态','The editor is not ready; cannot confirm its saved state')));},5000);
  window.addEventListener('message',receive);frame.current?.contentWindow?.postMessage({type:'castudio.prepare',requestId},new URL(url,window.location.href).origin);
 });
 const post=(action:string,body:any={})=>request<any>(base+'/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 const refresh=async()=>{const next=await request<any>(base);setState(next);setUrl(next.url||'');return next;};
 useEffect(()=>{if(!active)return;let live=true;const update=()=>request<any>(base).then(s=>{if(live){setState(s);setUrl(s.url||'');}}).catch(e=>live&&setError(e.message));void update();const t=setInterval(update,2000);return()=>{live=false;clearInterval(t);};},[base,active]);
 useEffect(()=>{if(state?.job?.state==='succeeded')void changed();},[state?.job?.id,state?.job?.state]);
 const act=async(action:string,body:any={})=>{setBusy(true);setError('');try{await post(action,action==='publish'?{...body,editor:await prepareEditor()}:body);await refresh();await changed();return true;}catch(e){setError((e as Error).message);return false;}finally{setBusy(false);}};
 const exists=!!state?.exists,step=!exists?1:picked??2,running=state?.job?.state==='running',entry=`parametric/${state?.entry}`;
 // A publication made with another template (before 更换模板) does not describe the current program.
 const published=state?.published&&(state.published.template??'cylinder')===state.template?state.published:null,manifest=published?.manifest;
 const start=async()=>{setStarting(true);setStartError('');setStopped(false);try{await post('start');await refresh();}catch(e){setStartError((e as Error).message);}finally{setStarting(false);}};
 useEffect(()=>{if(active&&!foreign&&exists&&step===2&&!url&&!starting&&!startError&&!stopped&&!running&&!busy)void start();},[active,foreign,exists,step,url,starting,startError,stopped,running,busy]);
 const choose=async(template:string,replace=false)=>{setReplacing('');if(await act('template',{template,replace})){setStartError('');setStopped(false);setPicked(2);}};
 const publish=async()=>{if(await act('publish',{baseRevision:state.currentRevision,editorId:url?state.editorId:null}))setPicked(3);};
 const firstLine=(text:string)=>text.split('\n').find(line=>line.trim())||text,noRuntime=/未配置参数化建模环境|Parametric modeling environment is not configured/.test(startError);
 const status=running?tr('发布中，可继续编辑','Publishing; you can keep editing'):published?tr(`最近发布 ${new Date(published.createdAt).toLocaleString()}`,`Last published ${new Date(published.createdAt).toLocaleString()}`):tr('尚未发布','Not published yet');
 const cells=manifest&&tr(`构建步骤：${manifest.cells.filter((c:any)=>c.status==='cached').length} 个缓存命中，${manifest.cells.filter((c:any)=>c.status==='ran').length} 个实际运行。${manifest.timings?` 总耗时 ${manifest.timings.total_seconds.toFixed(1)} 秒。`:''}`,`Build steps: ${manifest.cells.filter((c:any)=>c.status==='cached').length} cached, ${manifest.cells.filter((c:any)=>c.status==='ran').length} run.${manifest.timings?` Total time ${manifest.timings.total_seconds.toFixed(1)} s.`:''}`);
 return <div className="parametric-panel">
  {!foreign&&<StepIndicator label={tr('参数步骤','Parameter steps')} onOpen={i=>setPicked((i+1) as 1|2|3)} steps={[
   {title:tr('从哪里开始','Where to start'),state:step===1?'current':'done'},
   {title:tr('编辑参数','Edit parameters'),state:step===2?'current':exists?'open':'locked',reason:tr('先选择模板','Choose a template first')},
   {title:tr('发布','Publish'),state:step===3?'current':!exists?'locked':published&&!running?'done':'open',reason:tr('先选择模板','Choose a template first')}]}/>}
  {error&&<p role="alert" className="form-error">{error}</p>}
  {foreign?<>
    {/* The part may already hold a parametric program while the viewer shows another file: offer that program first. */}
    <Empty icon={<SlidersHorizontal size={20}/>} text={adjust?tr('在右侧调整参数','Adjust parameters on the right'):exists?tr(`可编辑已有参数化程序`,`An existing parametric program can be edited`):noParameters()[foreign]} action={<div className="ui-actions">{adjust&&<button className="button primary" onClick={adjust}>{tr('打开参数','Open parameters')}</button>}{exists&&<button className="button primary" onClick={()=>{setFromTemplate(true);setDescribed('');setPicked(2);}}>{tr('编辑参数化程序','Edit parametric program')}</button>}{convert&&<button className={exists?'button':'button primary'} onClick={()=>setDescribed(convert())}>{tr('让 Agent 转为参数化','Ask the Agent to make it parametric')}</button>}{!exists&&<button className="button" onClick={()=>{setFromTemplate(true);setDescribed('');setPicked(1);}}>{tr('从模板新建','New from template')}</button>}</div>}/>
    {described&&<p className="ui-hint" role="status">{described}</p>}
   </>
  :!state?<Empty icon={<LoaderCircle className="spin" size={20}/>} text={tr('正在读取参数化状态…','Loading parametric state…')}/>
  :step===1?<div className="parametric-templates" role="group" aria-label={tr('从哪里开始','Where to start')}>
    <p className="ui-hint">{exists?tr('更换模板会用新模板替换 parametric/ 下的模板源码并关闭编辑器；原源码保留在项目历史里，可以恢复。','Changing the template replaces the template source under parametric/ and closes the editor; the old source stays in project history and can be restored.'):tr('原源码与分析记录保留','Existing source and analysis records are kept')}</p>
    {describe&&<button className="parametric-template" onClick={()=>setDescribed(describe())}><strong>{tr('用对话描述','Describe in chat')}</strong><span>{tr('描述形状、尺寸与用途','Describe the shape, dimensions and purpose')}</span></button>}
    {described&&<p className="ui-hint" role="status">{described}</p>}
    {templates().map(t=><button key={t.id} className="parametric-template" aria-pressed={exists?state.template===t.id:undefined} disabled={busy||running||state.template===t.id} title={running?tr('正在发布，完成后才能更换模板','Publishing; you can change the template when it finishes'):undefined} onClick={()=>exists?setReplacing(t.id):void choose(t.id)}><strong>{t.name}{state.template===t.id&&tr(' · 当前模板',' · Current template')}</strong><span>{t.text}</span><span className="parametric-caps">{t.caps.map(c=><span key={c} className="ui-chip">{c}</span>)}</span></button>)}
    <button className="parametric-template" onClick={importModel}><strong>{tr('导入已有模型','Import an existing model')}</strong><span>{tr('导入 STEP、STL、GLB 或 CATIA 文件到当前零件；导入的模型没有模板参数。','Import a STEP, STL, GLB or CATIA file into the current part; imported models have no template parameters.')}</span></button>
    {replacing&&<div className="ui-actions" role="alertdialog" aria-label={tr('确认更换模板','Confirm template change')}><p className="ui-hint warn">{tr(`更换为「${templates().find(t=>t.id===replacing)?.name}」会替换 ${entry}，确定吗？`,`Switching to "${templates().find(t=>t.id===replacing)?.name}" will replace ${entry}. Continue?`)}</p><button className="button" autoFocus onClick={()=>setReplacing('')}>{tr('取消','Cancel')}</button><button className="button danger" disabled={busy} onClick={()=>void choose(replacing,true)}>{tr('更换模板','Change template')}</button></div>}
    {exists&&!replacing&&<div className="ui-actions"><button className="button primary" onClick={()=>setPicked(2)}>{tr('继续编辑','Continue editing')}</button></div>}
   </div>
  :step===2?<>
    <div className="ui-actions"><button className="button primary" title={!url?tr('编辑器打开后才能发布','Publishing is available once the editor is open'):tr('生成 STEP 与预览','Generate STEP and preview')} disabled={busy||running||!url} onClick={()=>void publish()}>{running?tr('正在发布…','Publishing…'):tr('发布','Publish')}</button><span className="ui-hint parametric-status">{status}</span></div>
    {url&&state?.kernel?.state==='failed'&&<p className="ui-hint" role="alert">{tr('参数化建模内核已停止：','Parametric modeling kernel stopped: ')}{firstLine(state.kernel.error||tr('未知错误','Unknown error'))} <button className="text-button" disabled={starting} onClick={()=>void start()}>{tr('重启编辑器','Restart editor')}</button></p>}
    {!url&&(startError?<Empty icon={<SlidersHorizontal size={20}/>} text={noRuntime?<>{tr('参数化建模环境尚未安装。在 CAStudio 目录运行一次 ','The parametric modeling environment is not installed. In the CAStudio directory, run ')}<code>node scripts/setup-cad-env.mjs</code>{tr('（说明见 docs/runtime.md），然后重试。',' once (see docs/runtime.md), then retry.')}</>:tr(`编辑器未能打开：${firstLine(startError)}`,`The editor could not open: ${firstLine(startError)}`)} action={<button className="button" onClick={()=>void start()}>{tr('重试','Retry')}</button>}/>
     :stopped?<Empty icon={<SlidersHorizontal size={20}/>} text={tr(`编辑器已关闭。打开后修改 ${entry} 的参数与建模步骤。`,`The editor is closed. Open it to edit the parameters and modeling steps of ${entry}.`)} action={<button className="button primary" onClick={()=>void start()}>{tr('打开编辑器','Open editor')}</button>}/>
     :running?<Empty icon={<LoaderCircle className="spin" size={20}/>} text={tr('正在发布，完成后自动打开编辑器。','Publishing; the editor opens automatically when it finishes.')}/>
     :<Empty icon={<LoaderCircle className="spin" size={20}/>} text={tr('正在打开编辑器，首次启动可能需要一分钟…','Opening the editor; the first start may take a minute…')}/>)}
   </>
  :<>
    <div className="ui-actions">
     <button className="button primary" title={noRuntime?tr('参数化建模环境尚未安装，见「编辑参数」里的说明','The parametric modeling environment is not installed; see the instructions under "Edit parameters"'):tr('生成 STEP 与预览','Generate STEP and preview')} disabled={busy||running||starting||noRuntime||(!!state.running&&!url)} onClick={()=>void publish()}>{running?tr('正在发布…','Publishing…'):published?tr('重新发布','Publish again'):tr('发布','Publish')}</button>
     {running&&<button className="text-button" onClick={()=>void act('cancel')}>{tr('取消','Cancel')}</button>}
     <span className="ui-hint parametric-status">{status}</span>
    </div>
    {state.job?.error&&<p role="alert" className="form-error">{tr('发布未完成：','Publish did not finish: ')}{firstLine(state.job.error)}{tr('（详情见高级）',' (details under Advanced)')}</p>}
    {published?.sourceChangedDuringBuild&&<p className="ui-hint warn" role="status">{tr('源码已更改，请重新发布','The source has changed; publish again')}</p>}
    {published?<div className="ui-section">
      <strong>{tr('已发布 STEP','Published STEP')}</strong>
      <div className="ui-actions"><button className="button" onClick={()=>open(published.source)}>{tr('在查看器中打开','Open in viewer')}</button><button className="button" onClick={()=>simulate(published.source)}>{tr('送入结构仿真','Send to structural analysis')}</button></div>
     </div>
    :!running&&<p className="ui-hint">{tr(`保存 ${entry} 并生成 STEP 预览`,`Save ${entry} and generate a STEP preview`)}</p>}
    <details className="ui-disclosure"><summary>{tr('高级','Advanced')}</summary><div className="ui-stack">
     <p className="ui-hint">{tr('点选面、边或顶点写入模型','Click faces, edges or vertices to write them into the model')}</p>
     {url&&<div className="ui-actions"><button className="button" disabled={busy||running} onClick={()=>void act('stop').then(ok=>{if(ok)setStopped(true);})}>{tr('关闭编辑器','Close editor')}</button><span className="ui-hint">{tr('释放编辑器占用的后台进程','Frees the background process used by the editor')}</span></div>}
     {manifest?.volume_mm3!=null&&<><h4>{tr('最近发布 · STEP','Last published · STEP')}</h4><p className="ui-hint">{tr(`实体体积 ${manifest.volume_mm3.toFixed(3)} mm³；参数 ${Object.entries(manifest.parameters).map(([k,v])=>`${k}=${v}`).join('，')}。`,`Solid volume ${manifest.volume_mm3.toFixed(3)} mm³; parameters ${Object.entries(manifest.parameters).map(([k,v])=>`${k}=${v}`).join(', ')}. `)}{cells}</p></>}
     {state.job?.error&&<pre className="ui-log">{state.job.error}</pre>}
     {state.job?.log&&<pre className="ui-log">{state.job.log}</pre>}
    </div></details>
   </>}
  {url&&<iframe key={state.editorId} ref={frame} title={tr('CAStudio 参数化建模编辑器','CAStudio parametric modeling editor')} src={url} className="parametric-frame" hidden={step!==2||!!foreign}/>}
 </div>;
}
