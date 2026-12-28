import {useEffect,useRef,useState,type MutableRefObject} from 'react';
import {LoaderCircle,Thermometer} from 'lucide-react';
import {StageCard,StageRows,StageStatus} from './Stage';
import {SurfaceProbe} from './SurfaceProbe';
import {request} from '../api';
import type {Artifact} from '../../shared/types';
import type {ThermalRun,ThermalConfig} from '../../shared/thermal';
import {ThermalComparison} from './ThermalComparison';
import {OptimizationPanel} from './OptimizationPanel';
import {ThermalViewer,thermalFileUrl} from './ThermalViewer';
import {ThermalCaseEditor,type ThermalCaseHandle} from './ThermalCaseEditor';
import type {ThermalPose} from './ThermalScene';
import {Empty,Step,Steps} from './Steps';
import {canonical} from '../thermal/editor-state';
import {tr} from '../../shared/i18n';
import '../thermal/editor.css';
const send=(method:string,body:unknown):RequestInit=>({method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
const labels=():Record<ThermalRun['state'],string>=>({queued:tr('等待设计编辑结束','Waiting for design edits to finish'),running:tr('正在仿真','Simulating'),succeeded:tr('仿真完成','Simulation complete'),failed:tr('仿真失败','Simulation failed'),cancelled:tr('已取消','Cancelled'),interrupted:tr('服务中断','Service interrupted')});
const firstLine=(text:string)=>text.split('\n').find(line=>line.trim())||text;
/** Thermal page: ① 热模型 → ② 热源与散热 → ③ 材料与求解 → ④ 结果 → ⑤ 自动优化 (optional); steps 1–3 live in the case editor. */
export function ThermalPanel({projectId,partName,files,currentModel,busy,changed,feedback,unsaved,active=true}:{projectId:string;partName:string;files:Artifact[];currentModel?:string;busy:boolean;changed:()=>Promise<void>;feedback:(text:string)=>void;unsaved?:MutableRefObject<boolean>;active?:boolean}){
  const [runs,setRuns]=useState<ThermalRun[]>([]),[selected,setSelected]=useState(''),[step,setStep]=useState(1);
  const [error,setError]=useState(''),[working,setWorking]=useState(false),[context,setContext]=useState<{source:string;config:ThermalConfig}|null>(null);
  const [unavailable,setUnavailable]=useState(false);
  const [probe,setProbe]=useState(false);
  const seenRunning=useRef(''),initialPoll=useRef(true),editor=useRef<ThermalCaseHandle>(null),pose=useRef<ThermalPose|null>(null);
  const run=runs.find(row=>row.id===selected)||runs[0],computing=runs.some(row=>['queued','running'].includes(row.state)),base=`api/projects/${projectId}/thermal`;
  useEffect(()=>{
    if(!active)return;
    let live=true,timer:ReturnType<typeof setTimeout>;
    const refresh=async()=>{
      let running=false;
      try{
        const rows=await request<ThermalRun[]>(base);if(!live)return;setRuns(rows);
        const activeRun=rows.find(row=>['queued','running'].includes(row.state));running=!!activeRun;
        if(initialPoll.current){initialPoll.current=false;if(rows.length)setStep(4);}
        if(activeRun&&seenRunning.current!==activeRun.id){seenRunning.current=activeRun.id;setSelected(activeRun.id);setStep(4);}
      }catch(reason){if(live)setError((reason as Error).message);}
      finally{if(live)timer=setTimeout(refresh,running?1000:2000);}
    };
    void refresh();return()=>{live=false;clearTimeout(timer);};
  },[projectId,active]);
  const latest=run?.preview?.frames.at(-1),summary=run?.result?run.result.result:latest&&run.preview?{minimum_C:latest.minimum_C,maximum_C:latest.maximum_C,frames:run.preview.frames.length}:undefined;
  const pending=!!run&&['queued','running'].includes(run.state);
  const detail=run?.state==='running'&&latest&&latest.time_s>=Number(run.config.duration_s)?tr('正在生成报告','Generating report'):pending?run.progress?.detail:undefined;
  const modified=!!run&&!!context&&(run.source!==context.source||canonical(run.config)!==canonical(context.config));
  const [eligibility,setEligibility]=useState<{url:string;reason:string|null}>();
  const eligibilityUrl=run?.state==='succeeded'&&run.result&&!run.stale?base+'/'+run.id+'/optimization-eligibility':'';
  useEffect(()=>{
    if(!active||!eligibilityUrl)return;
    let live=true;
    request<{reason:string|null}>(eligibilityUrl).then(({reason})=>{
      if(live)setEligibility({url:eligibilityUrl,reason});
    }).catch(e=>{if(live)setEligibility({url:eligibilityUrl,reason:e.message});});
    return()=>{live=false;};
  },[active,eligibilityUrl]);
  const reason=run?.stale?tr('模型已变化，请重新仿真','The model has changed; run the simulation again'):!eligibilityUrl?tr('热仿真完成后可用','Available after the thermal simulation finishes'):eligibility?.url===eligibilityUrl?eligibility.reason:tr('正在检查优化条件','Checking optimization requirements');
  const optimizable=reason===null;
  const act=async(fn:()=>Promise<void>)=>{setWorking(true);setError('');try{await fn();}catch(reason){setError((reason as Error).message);}finally{setWorking(false);}};
  const reuse=(row:ThermalRun)=>{editor.current?.reuse(row);setStep(1);};
  const shown=step===5&&!optimizable||step===4&&!runs.length?3:step;
  const output=shown===4?run:undefined,figures=output&&summary;
  const [badge,tone]=!output?[tr('待计算','Not run'),undefined] as const:pending?[tr('计算中','Running'),'busy'] as const:output.state!=='succeeded'?[labels()[output.state],'fail'] as const:output.stale?[tr('旧版结果','Outdated result'),undefined] as const:[tr('已完成','Completed'),'pass'] as const;
  return <div className="thermal-panel ui-stack">
    {active&&<StageStatus tone={unavailable&&!output?'fail':tone}>{unavailable&&!output?tr('环境不可用','Environment unavailable'):badge}</StageStatus>}
    {active&&<StageCard icon={<Thermometer/>} title={tr('热分析','Thermal analysis')} badge={unavailable&&!output?tr('环境不可用','Environment unavailable'):badge} tone={unavailable&&!output?'fail':tone}>{output?<>{pending&&<progress aria-label={tr('热分析求解进度','Thermal solve progress')} max={100} value={output.progress?.progress}/>}{pending&&detail&&<p>{detail}</p>}<StageRows rows={[
      [tr('分析','Analysis'),(output.config.analysis_mode==='steady'?tr('稳态','Steady state'):tr(`瞬态 ${String(output.config.duration_s??60)} s`,`Transient ${String(output.config.duration_s??60)} s`))],
      [!output.result?tr('最新帧最高','Latest frame max'):tr('最高温度','Max temperature'),figures&&`${figures.maximum_C.toFixed(2)} °C`],
      [!output.result?tr('最新帧最低','Latest frame min'):tr('最低温度','Min temperature'),figures&&`${figures.minimum_C.toFixed(2)} °C`],
    ]}/></>:<p>{unavailable?tr('请检查求解环境','Check the solver environment'):shown===2?tr('选择热源和散热表面','Select heat source and cooling surfaces'):shown===3?tr('确认材料与求解条件','Confirm material and solver settings'):tr('选择待分析的模型','Select the model to analyze')}</p>}</StageCard>}
    <Steps label={tr('热仿真步骤','Thermal simulation steps')} only={unavailable&&!runs.length}>
      <ThermalCaseEditor ref={editor} projectId={projectId} partName={partName} files={files} currentModel={currentModel} visible={active} step={shown} onStep={setStep} busy={busy||computing} pose={pose} unsaved={unsaved} changed={changed}
        onDraft={(source,config)=>setContext({source,config})} onRuntime={setUnavailable} onRun={record=>{setSelected(record.id);setRuns(old=>[record,...old]);setStep(4);}}/>
      <Step n={4} title={tr('结果','Results')} state={shown===4?'current':!runs.length?'locked':shown>4&&run?.state==='succeeded'?'done':'open'} summary={!run?tr('运行热仿真后查看温度场','Run a thermal simulation to view the temperature field'):`${labels()[run.state]}${summary?tr(` · 最高 ${summary.maximum_C.toFixed(2)} °C`,` · max ${summary.maximum_C.toFixed(2)} °C`):''}`} onOpen={()=>setStep(4)}>
        {run&&<>
          {pending&&<div className="ui-actions"><button className="text-button" disabled={working} onClick={()=>void act(async()=>{await request(base+'/'+run.id+'/cancel',send('POST',{}));setRuns(await request(base));})}>{tr('取消仿真','Cancel simulation')}</button></div>}
          {run.stale&&<p className="ui-hint warn">{tr('当前模型已变化，本结果对应旧模型，请重新仿真。','The current model has changed; this result belongs to the old model. Run the simulation again.')}</p>}
          {modified&&<p className="ui-hint warn">{tr('工况已修改，本结果对应上次计算。','The load case has changed; this result belongs to the previous run.')}</p>}
          {run.error&&<div className="ui-actions"><p role="alert" className="form-error">{tr('仿真未完成：','Simulation did not finish: ')}{firstLine(run.error)}</p><button className="button" disabled={working||busy||computing} title={tr('用当前工况重新运行','Run again with the current load case')} onClick={()=>void act(()=>editor.current!.rerun())}>{tr('重试','Retry')}</button><button className="text-button" disabled={working||computing} title={tr('把这条记录的工况载入编辑器，从第 1 步开始修改','Load this run’s load case into the editor and edit from step 1')} onClick={()=>reuse(run)}>{tr('以此工况修改','Edit from this load case')}</button></div>}
          {run.previewError&&<p role="alert" className="form-error">{run.previewError}</p>}
          {run.result&&<button className="button" aria-pressed={probe} onClick={()=>setProbe(!probe)}>{probe?tr('返回温度历程','Back to temperature history'):tr('末帧表面取样','Final-frame surface probe')}</button>}
          {probe&&run.result ? active&&<SurfaceProbe key={run.id} geometry={base+'/'+run.id+'/geometry'} temperatures={thermalFileUrl(projectId,run.id,'job/surface.bin')} frames={run.result.result.frames}/>
            :(run.preview||run.result)?active&&<ThermalViewer key={run.id} projectId={projectId} run={run} pose={pose}/>:pending&&<Empty icon={<LoaderCircle className="spin" size={20}/>} text={run.state==='queued'?tr('等待设计编辑结束后启动求解器。','The solver starts after design edits finish.'):tr('首个温度帧保存后显示温度场。','The temperature field appears once the first frame is saved.')}/>}
          {run.result&&<div className="ui-actions">
            <button className="button primary" disabled={working||busy||computing} onClick={()=>void act(async()=>{
              const saved=await request<{path:string}>(base+'/'+run.id+'/publish',send('POST',{}));await changed();
              feedback(['请根据热仿真结果检查并改进设计。','建模来源：'+run.source,'模型 SHA-256：'+run.sourceHash,'报告：'+saved.path+'/job/report.md','工况：'+saved.path+'/job/config.json','最高温度：'+run.result!.result.maximum_C.toFixed(2)+' °C。'+(run.stale?'注意：当前模型已变化，此结果仅对应旧模型。':''),'先阅读报告、核对热边界和材料，再提出建模修改；修改后导出 STEP/STL 并重新仿真验证。'].join('\n'));
            })}>{tr('加入设计对话','Add to design chat')}</button>
            <a className="button" href={thermalFileUrl(projectId,run.id,'job/report.pdf')} download>{tr('下载报告','Download report')}</a>
            <button className="text-button" disabled={working||computing} onClick={()=>reuse(run)}>{tr('以此工况修改','Edit from this load case')}</button>
          </div>}
          {error&&<p className="form-error" role="alert">{error}</p>}
        </>}
        <details className="ui-disclosure"><summary>{tr('高级','Advanced')}</summary><div className="ui-stack">
          <label className="ui-field">{tr('计算记录','Run history')}<select aria-label={tr('热仿真记录','Thermal run history')} value={run?.id||''} onChange={event=>setSelected(event.target.value)}>{runs.map(row=><option key={row.id} value={row.id}>{new Date(row.createdAt).toLocaleString()} · {row.source.split('/').pop()} · {labels()[row.state]}</option>)}</select></label>
          {run?.preview&&<p className="ui-hint thermal-live-status">{run.state==='running'?tr('计算中','Running'):tr('未完成预览','Partial preview')}{tr(` · 已保存 ${run.preview.frames.length} 帧`,` · ${run.preview.frames.length} ${run.preview.frames.length===1?'frame':'frames'} saved`)}{run.preview.analysis_mode==='transient'&&tr(' · 已求至 ',' · solved to ')+latest!.time_s.toFixed(1)+' s'}</p>}
          {run?.result&&<>
            <ThermalComparison key={'compare-'+run.id} run={run} runs={runs}/>
            {run.result.result.summary.warnings?.map((warning,i)=><p key={i} className="ui-hint">{warning}</p>)}
            <div className="ui-actions">
              <button className="button" disabled={working||busy||computing||!!run.publishedRevision} onClick={()=>void act(async()=>{await request(base+'/'+run.id+'/publish',send('POST',{}));await changed();setRuns(await request(base));})}>{run.publishedRevision?tr('已保存到项目','Saved to project'):tr('保存结果到项目','Save results to project')}</button>
              {['job/report.md','job/history.csv','job/result.zip','manifest.json'].map(file=><a key={file} className="button" href={thermalFileUrl(projectId,run.id,file)} download>{file.split('/').pop()}</a>)}
            </div>
          </>}
          {run&&<><p className="ui-hint">{tr('来源 ','Source ')}<code>{run.source}</code> · SHA-256 <code>{run.sourceHash}</code></p><pre className="ui-log">{run.log||tr('等待执行…','Waiting to run…')}</pre></>}
        </div></details>
      </Step>
      <Step n={5} title={tr('自动优化','Optimization')} state={shown===5?'current':optimizable?'open':'locked'} summary={reason??tr('可选：按仿真结果自动改进几何','Optional: improve geometry automatically from simulation results')} onOpen={()=>setStep(5)}>
        {run?.result&&<OptimizationPanel key={'optimize-'+projectId} projectId={projectId} baselineRunId={run.id} disabled={working||busy||computing||!optimizable} active={active}/>}
      </Step>
    </Steps>
    {error&&shown!==4&&<p className="form-error" role="alert">{error}</p>}
  </div>;
}
