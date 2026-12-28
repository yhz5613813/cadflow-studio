import {useEffect,useRef,useState} from 'react';
import {LoaderCircle,X} from 'lucide-react';
import {api,request} from '../api';
import type {OptimizationTask,OptimizationPolicy,OptimizationPhase} from '../../shared/optimization';
import type {DeliveryRecord} from '../../shared/delivery';
import {mergeDeliveries} from '../thermal/delivery-state';
import {DEFAULT_OPTIMIZATION_POLICY as defaults} from '../../shared/optimization';
import {Viewport} from './Viewport';
import {Numeric} from './Numeric';
import {tr} from '../../shared/i18n';
import '../thermal/optimization.css';

const phaseLabels=():Record<OptimizationPhase,string>=>({preparing:tr('恢复基准与冻结工况','Restoring baseline and freezing load case'),awaiting_proposal:tr('等待设计代理','Waiting for design agent'),claimed:tr('DeepSeek 正在生成设计','DeepSeek is generating a design'),building:tr('构建 CAD','Building CAD'),inspecting:tr('检查几何与重绑热边界','Checking geometry and rebinding thermal boundaries'),solving:tr('GPU 热仿真','GPU thermal simulation'),verifying:tr('加密网格复核','Refined mesh verification'),completed:tr('已完成并复核','Completed and verified'),no_improvement:tr('已完成，未获得显著降温','Completed with no significant temperature reduction'),cancelled:tr('已停止','Stopped'),failed:tr('任务失败','Task failed'),interrupted:tr('运行中断，可恢复','Interrupted; can be resumed'),unverified:tr('待验证','Unverified')});
const terminal=new Set<OptimizationPhase>(['completed','no_improvement','cancelled','failed','interrupted','unverified']);
const send=(body:unknown):RequestInit=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
const fixedView={edges:true,grid:true,ortho:false,section:100,explode:0,mode:'component' as const};
const degrees=(value:number|undefined)=>value===undefined?'—':value.toFixed(3)+' °C';

/** The backend owns optimization state; unmounting this view only stops its polling. */
export function OptimizationPanel({projectId,baselineRunId,disabled,active=true}:{projectId:string;baselineRunId:string;disabled:boolean;active?:boolean}){
  const [tasks,setTasks]=useState<OptimizationTask[]>([]),[selection,setSelection]=useState('');
  const [working,setWorking]=useState(false),[error,setError]=useState(''),[online,setOnline]=useState(false);
  const [policy,setPolicy]=useState<Partial<OptimizationPolicy>>({}),[preview,setPreview]=useState('');
  const [loaded,setLoaded]=useState(false),generation=useRef(0);
  const [exports,setExports]=useState<DeliveryRecord[]>([]),[exporting,setExporting]=useState(false);
  const base=`api/projects/${projectId}/optimizations`;
  const task=tasks.find(row=>row.id===selection)||tasks.find(row=>row.baseline.runId===baselineRunId)||tasks[0];
  const running=tasks.some(row=>!terminal.has(row.phase));
  useEffect(()=>{
    setExports([]);if(!task)return;let disposed=false;
    void request<DeliveryRecord[]>(`${base}/${task.id}/deliveries`).then(rows=>{if(!disposed)setExports(old=>mergeDeliveries(old,rows));}).catch(reason=>{if(!disposed)setError((reason as Error).message);});
    return()=>{disposed=true;};
  },[base,task?.id]);
  const exportTask=async()=>{
    if(!task)return;const epoch=generation.current;setExporting(true);setError('');
    try{const record=await request<DeliveryRecord>(`${base}/${task.id}/deliveries`,send({}));if(epoch===generation.current)setExports(old=>mergeDeliveries(old,[record]));}
    catch(reason){if(epoch===generation.current)setError((reason as Error).message);}
    finally{if(epoch===generation.current)setExporting(false);}
  };
  useEffect(()=>{
    if(!active)return;
    const epoch=++generation.current;let timer:ReturnType<typeof setTimeout>;
    const poll=async()=>{
      try{
        const [rows,driver]=await Promise.all([request<OptimizationTask[]>(base),request<{available:boolean}>('api/optimizations/driver')]);
        if(epoch!==generation.current)return;
        setTasks([...rows].sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)));setOnline(driver.available);setLoaded(true);
      }catch(reason){if(epoch===generation.current)setError((reason as Error).message);}
      finally{if(epoch===generation.current)timer=setTimeout(poll,1500);}
    };
    void poll();return()=>{generation.current++;clearTimeout(timer);};
  },[base,active]);
  const act=async(action:()=>Promise<OptimizationTask>)=>{
    setWorking(true);setError('');const epoch=generation.current;
    try{const updated=await action();if(epoch===generation.current){setTasks(old=>[updated,...old.filter(row=>row.id!==updated.id)]);setSelection(updated.id);}}
    catch(reason){if(epoch===generation.current)setError((reason as Error).message);}
    finally{if(epoch===generation.current)setWorking(false);}
  };
  const best=task?.candidates.find(candidate=>candidate.id===task.bestCandidateId);
  const ranked=task?[...task.candidates].sort((a,b)=>(a.state==='valid'?0:1)-(b.state==='valid'?0:1)||(a.maximumC??Infinity)-(b.maximumC??Infinity)||(a.massKg??Infinity)-(b.massKg??Infinity)||a.attempt-b.attempt):[];
  const selectedPreview=task?.candidates.find(candidate=>candidate.id===preview);
  const policyField=(key:keyof OptimizationPolicy,label:string,min:number,max?:number,factor=1,step:number|'any'=1)=><Numeric required label={label} min={min} max={max} step={step} factor={factor} value={policy[key]??defaults[key]} onCommit={value=>{if(value!==undefined)setPolicy(old=>({...old,[key]:Number(value.toPrecision(10))}));}}/>;
  const candidateStates={proposed:tr('已提案','Proposed'),building:tr('构建中','Building'),inspecting:tr('检查中','Inspecting'),solving:tr('求解中','Solving'),valid:tr('有效','Valid'),invalid:tr('未通过','Failed'),interrupted:tr('已中断','Interrupted')};
  return <section className="optimization-panel ui-stack" aria-label={tr('仿真驱动 CAD 自动优化','Simulation-driven CAD optimization')}>
    <p className="ui-hint">{tr('固定工况与接口，仅改几何','Load case and interfaces fixed; only geometry changes')}</p>
    {loaded&&!online&&<p className="ui-hint warn" role="status">{tr('请启动 CoServe 桌面端','Start the CoServe desktop app')}</p>}
    {error&&<p className="form-error" role="alert">{error}</p>}
    <div className="ui-actions">
      <button className="button primary" disabled={!loaded||!online||disabled||working||running} onClick={()=>void act(()=>request<OptimizationTask>(base,send({baselineRunId,policy})))}>{working?tr('正在处理…','Working…'):tr('开始自动优化','Start optimization')}</button>
      {task&&!terminal.has(task.phase)&&<button className="button" disabled={working} onClick={()=>void act(()=>request(`${base}/${task.id}/cancel`,send({})))}>{tr('停止','Stop')}</button>}
      {task&&['interrupted','cancelled'].includes(task.phase)&&<button className="button" disabled={working||!online||running} onClick={()=>void act(()=>request(`${base}/${task.id}/resume`,send({})))}>{tr('恢复','Resume')}</button>}
    </div>
    {task&&<>
      <div className="ui-actions" role="status">{!terminal.has(task.phase)&&<LoaderCircle className="spin" size={14}/>}<span>{phaseLabels()[task.phase]}</span><span className="ui-hint">{tr('尝试 ','Attempt ')}{task.claim?.attempt??task.candidates.length} / {task.policy.maxAttempts}</span></div>
      <div className="ui-metrics"><div><span>{tr('基准末帧最高','Baseline final-frame max')}</span><strong>{degrees(task.baseline.maximumC)}</strong></div><div><span>{tr('最佳候选','Best candidate')}</span><strong>{degrees(best?.maximumC)}</strong></div><div><span>{tr('降温','Reduction')}</span><strong>{best?.maximumC===undefined?'—':(task.baseline.maximumC-best.maximumC).toFixed(3)+' °C'}</strong></div></div>
      {task.verification&&<p className="ui-hint">{tr(`加密网格复核：基准 ${degrees(task.verification.baselineMaximumC)}，候选 ${degrees(task.verification.candidateMaximumC)}，降温 ${task.verification.improvementC.toFixed(3)} °C`,`Refined mesh verification: baseline ${degrees(task.verification.baselineMaximumC)}, candidate ${degrees(task.verification.candidateMaximumC)}, reduction ${task.verification.improvementC.toFixed(3)} °C`)}</p>}
      {(task.stopReason||task.error)&&<p className={task.error?'form-error':'ui-hint'}>{task.stopReason}{task.error&&' · '+task.error}</p>}
      <div className="optimization-table-wrap"><table className="optimization-table"><thead><tr><th>{tr('排名 / 尝试','Rank / attempt')}</th><th>{tr('状态','Status')}</th><th>{tr('末帧最高','Final-frame max')}</th><th>{tr('降温','Reduction')}</th><th>{tr('质量','Mass')}</th><th/></tr></thead><tbody>
        <tr><td>{tr('基准','Baseline')}</td><td>{tr('冻结','Frozen')}</td><td>{degrees(task.baseline.maximumC)}</td><td>—</td><td>{task.baseline.massKg.toFixed(4)} kg</td><td/></tr>
        {ranked.map((row,index)=><tr key={row.id} className={row.id===preview?'active':undefined}><td>{row.state==='valid'?index+1:'—'} / {row.attempt}{row.id===best?.id?tr(' · 最佳',' · Best'):''}</td><td>{candidateStates[row.state]}</td><td>{degrees(row.maximumC)}</td><td>{row.maximumC===undefined?'—':(task.baseline.maximumC-row.maximumC).toFixed(3)+' °C'}</td><td>{row.massKg===undefined?'—':row.massKg.toFixed(4)+' kg'}</td>
          <td><button className="text-button" aria-pressed={row.id===preview} onClick={()=>setPreview(row.id===preview?'':row.id)}>{tr('详情','Details')}</button></td></tr>)}
      </tbody></table></div>
      {selectedPreview&&<div className="ui-section">
        <div className="ui-actions"><strong>{tr('候选 ','Candidate ')}{selectedPreview.attempt}</strong><span className="ui-hint">{candidateStates[selectedPreview.state]}</span><span className="ui-spacer"/><button className="icon-button" aria-label={tr('关闭候选详情','Close candidate details')} title={tr('关闭','Close')} onClick={()=>setPreview('')}><X size={14}/></button></div>
        <p className="ui-hint">{selectedPreview.rationale||tr('未生成设计理由','No design rationale generated')}</p>
        {selectedPreview.changes.length>0&&<ul className="ui-hint">{selectedPreview.changes.map((change,i)=><li key={i}>{change}</li>)}</ul>}
        {selectedPreview.error&&<p className="form-error">{selectedPreview.error}</p>}{selectedPreview.warnings?.map((warning,i)=><p className="ui-hint" key={i}>{warning}</p>)}
        {selectedPreview.runId&&<div className="ui-actions"><a className="button" href={`api/projects/${task.projectId}/thermal/${selectedPreview.runId}/file?path=job%2Freport.pdf`} target="_blank" rel="noreferrer">{tr('仿真报告','Simulation report')}</a></div>}
        {selectedPreview.source&&selectedPreview.buildId&&<div className="optimization-viewport"><Viewport url={api.buildFileUrl(task.projectId,selectedPreview.buildId,'model.step')} name="model.step" options={fixedView}/></div>}
      </div>}
      <div className="ui-actions">
        <button className="button" disabled={exporting||!terminal.has(task.phase)} onClick={()=>void exportTask()}>{exporting?tr('正在核对并打包…','Checking and packaging…'):tr('导出交付包','Export delivery package')}</button>
        {best?.buildId&&<a className="button" href={api.buildFileUrl(task.projectId,best.buildId,'model.step')} download>{tr('最佳候选 STEP','Best candidate STEP')}</a>}
      </div>
      {exports.filter(row=>row.taskId===task.id).map(row=><div className="ui-actions" key={row.id}>
        <span className="ui-hint">{new Date(row.createdAt).toLocaleString()} · {(row.archive.size/1024/1024).toFixed(1)} MB · {row.selected.kind==='verified_candidate'?tr('已复核候选','Verified candidate'):tr('保留基准','Baseline kept')}{row.taskRevision!==task.revision?tr(' · 历史版本',' · Earlier revision'):''}</span>
        <a className="text-button" href={`${base}/${task.id}/deliveries/${row.id}/file`} download>{tr('下载 ZIP','Download ZIP')}</a>
        <a className="text-button" href={`${base}/${task.id}/deliveries/${row.id}/view/reports/overview.html`} target="_blank" rel="noreferrer">{tr('闭环报告','Closed-loop report')}</a>
      </div>)}
    </>}
    <details className="ui-disclosure"><summary>{tr('高级','Advanced')}</summary><div className="ui-stack">
      <details className="ui-hint"><summary>{tr('适用模型与限制','Supported models and limits')}</summary><p className="ui-hint">{tr('仅支持带 Gmsh Python 源码的单实体散热器、矩形接触热源、可定位平面冷却区和垂直贯穿安装孔；安装外形上限、孔位孔径、热源位置、材料、功率、环境与时间保持固定。','Supports only single-body heat sinks with Gmsh Python source, rectangular contact heat sources, positionable planar cooling zones and vertical through mounting holes. The mounting envelope, hole positions and diameters, heat source positions, material, power, environment and time stay fixed.')}</p></details>
      <div className="ui-grid">
        {policyField('maxAttempts',tr('候选尝试预算','Candidate attempt budget'),1,20)}
        {policyField('timeBudgetMs',tr('时间预算（分钟）','Time budget (min)'),1,120,1/60000)}
        {policyField('massRatio',tr('质量上限（基准 %）','Mass limit (% of baseline)'),1,200,100)}
        {policyField('significantImprovementC',tr('显著降温（°C）','Significant reduction (°C)'),0.001,undefined,1,'any')}
        {policyField('stagnationCandidates',tr('无改善停止轮数','Stop after rounds without improvement'),1,10)}
      </div>
      <details className="ui-hint"><summary>{tr('修复与预算规则','Repair and budget rules')}</summary><p className="ui-hint">{tr('每个候选最多修复 1 次并计入预算；总时间含加密网格复核。策略用于新任务。','Each candidate is repaired at most once, counted against the budget; total time includes refined mesh verification. Policy applies to new tasks.')}</p></details>
      {tasks.length>0&&<label className="ui-field">{tr('任务历史','Task history')}<select aria-label={tr('优化任务历史','Optimization task history')} value={task?.id||''} onChange={e=>{setSelection(e.target.value);setPreview('');}}>{tasks.map(row=><option key={row.id} value={row.id}>{new Date(row.createdAt).toLocaleString()} · {phaseLabels()[row.phase]} · {row.id.slice(0,8)}</option>)}</select></label>}
      {task&&<>
        <div className="ui-actions"><a className="button" href={`${base}/${task.id}/report`} download={`optimization-${task.id}.md`}>{tr('对比报告','Comparison report')}</a><a className="button" href={`${base}/${task.id}`} download={`optimization-${task.id}.json`}>{tr('任务记录','Task record')}</a></div>
        <details className="ui-hint"><summary>{tr('交付与复核规则','Delivery and verification rules')}</summary><p className="ui-hint">{tr('交付包含可编辑源码、STEP、基准与全部候选、原始温度场、各次求解 PDF 和闭环对比报告；未通过复核时保留基准为推荐设计。','The delivery contains editable source, STEP, the baseline and all candidates, raw temperature fields, a PDF for each solve and the closed-loop comparison report. If verification fails, the baseline stays the recommended design.')}</p></details>
        <pre className="ui-log">{JSON.stringify({taskId:task.id,optimizationProject:task.projectId,sessionId:task.sessionId,baselineRun:task.baseline.runId,baselineHash:task.baseline.sourceHash,policy:task.policy},null,2)}</pre>
      </>}
    </div></details>
  </section>;
}
