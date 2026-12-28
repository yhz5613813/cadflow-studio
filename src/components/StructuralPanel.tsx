import {useEffect,useMemo,useState,useRef} from 'react';
import {Activity,Box,LoaderCircle} from 'lucide-react';
import {Empty,Step,Steps,type StepState} from './Steps';
import {Numeric} from './Numeric';
import {StageCard,StageRows,StageStatus} from './Stage';
import {SurfaceProbe} from './SurfaceProbe';
import {fileLabel} from './FilePanel';
import {tr} from '../../shared/i18n';
import type {Artifact} from '../../shared/types';
import {SolidCaseEditor,SolidResult,initialSolidRows,type SolidRow} from './SolidStructural';
async function request(url:string,method='GET',body?:unknown){const r=await fetch(url,{method,headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const j=await r.json();if(!r.ok)throw Error(j.error||r.statusText);return j;}
const stateLabels=():Record<string,string>=>({queued:tr('排队中','Queued'),running:tr('计算中','Running'),succeeded:tr('已完成','Completed'),failed:tr('失败','Failed'),cancelled:tr('已取消','Cancelled'),interrupted:tr('已中断','Interrupted')});
/** `currentModel` is the part's current model resolved to a STEP path when it has one; the page follows it whenever it changes, and says why when it is not a solver input. */
export function StructuralPanel({projectId,partName,files,initialSource,sourceRequest,currentModel,active=true}:{projectId:string;partName:string;files:Artifact[];initialSource?:string;sourceRequest?:number;currentModel?:string;active?:boolean}){
 const [step,setStep]=useState<1|2|3>(initialSource?2:1),runsSeen=useRef(false),followedRun=useRef('');
 const sourceSelected=useRef(!!initialSource),followed=useRef(currentModel);
 const [probe,setProbe]=useState(false);
 const base='api/projects/'+projectId;const [runs,setRuns]=useState<any[]>([]),[chosen,setChosen]=useState(''),[source,setSource]=useState(initialSource||''),[youngs,setYoungs]=useState(70000),[poisson,setPoisson]=useState(.33),[error,setError]=useState(''),[working,setWorking]=useState(false);
 const [density,setDensity]=useState(2700),[yieldMPa,setYield]=useState<number>(),[solidRows,setSolidRows]=useState<SolidRow[]>(initialSolidRows);
 // Face ids belong to one STEP file, so another model starts a fresh case.
 useEffect(()=>{setSolidRows(initialSolidRows());},[source]);
 const run=runs.find(r=>r.id===chosen)||runs[0],steps=useMemo(()=>files.filter(f=>/\.(step|stp)$/i.test(f.name)&&!f.path.startsWith('structural/')&&!f.path.startsWith('studio/cad-inspections/')),[files]);
 const materialError=!(youngs>0&&youngs<=1e6)?tr('弹性模量 E 应大于 0 且不超过 1000000 MPa',"Young's modulus E must be greater than 0 and at most 1000000 MPa"):!(poisson>=0&&poisson<.49)?tr('泊松比 ν 应大于等于 0 且小于 0.49',"Poisson's ratio ν must be at least 0 and less than 0.49"):!(density>0)?tr('密度应大于 0','Density must be greater than 0'):'';
 // A newly opened model in 模型 overrides an earlier pick in this page.
 useEffect(()=>{if(followed.current!==currentModel){followed.current=currentModel;sourceSelected.current=false;}if (!sourceSelected.current) setSource(currentModel ? steps.find(f=>f.path===currentModel)?.path || '' : steps[0]?.path || '');},[steps,currentModel]);
 useEffect(()=>{if(!active)return;let live=true;const refresh=()=>request(base+'/structural').then(r=>{if(!live)return;setRuns(r);const solving=r.find((row:any)=>row.state==='running')?.id??'';if(!runsSeen.current){runsSeen.current=true;if(r.length&&!initialSource)setStep(3);}else if(solving&&solving!==followedRun.current){setChosen(solving);setStep(3);}followedRun.current=solving;}).catch(e=>{if(live)setError(e.message);});void refresh();const t=setInterval(refresh,2000);return()=>{live=false;clearInterval(t);};},[base,active]);
 useEffect(()=>{if(initialSource){sourceSelected.current=true;setSource(initialSource);setStep(2);}},[initialSource,sourceRequest]);
 const file=(p:string,download=false)=>base+'/structural/'+run.id+'/file?path='+encodeURIComponent(p)+(download?'&download=1':'');
 const ready=!!source&&!materialError,computing=runs.some(r=>['queued','running'].includes(r.state));
 const shown=step===3&&runs.length?3:step>=2&&ready?2:1;
 const stepState=(n:1|2|3,enabled:boolean,complete:boolean):StepState=>n===shown?'current':!enabled?'locked':complete?'done':'open';
 const blocked=!source?tr('先选择 STEP 模型','Select a STEP model first'):materialError;
 const unsuitable=currentModel&&!source&&tr('当前模型没有可用的 STEP，请选择 STEP 模型。','The current model has no usable STEP file. Select a STEP model.');
 const solidMaterial={young_modulus_Pa:youngs*1e6,poisson_ratio:poisson,density_kg_m3:density,...yieldMPa?{yield_strength_Pa:yieldMPa*1e6}:{}};
 const solveSolid=async(loadCase:unknown)=>{setWorking(true);setError('');try{const r=await request(base+'/structural','POST',{analysis:'solid_static',source,case:loadCase});setChosen(r.id);setRuns(v=>[r,...v]);setStep(3);}catch(e){setError((e as Error).message);}finally{setWorking(false);}};
 const solidRun=run?.analysis==='solid_static';
 const firstLine=(text:string)=>text.split('\n').find(line=>line.trim())||text;
 // Request failures belong to whichever step is on screen, so a retry from the result step reports there too.
 const errorLine=error&&<p role="alert" className="form-error">{error}</p>;
 const result=solidRun&&shown===3?run:undefined,summary=result?.state==='succeeded'?result.summary:undefined,stale=!!result&&!!source&&result.source!==source;
 const [badge,tone]=!result?[tr('待计算','Not run'),undefined] as const:result.state==='queued'?[tr('排队中','Queued'),'busy'] as const:result.state==='running'?[tr('计算中','Running'),'busy'] as const:result.state!=='succeeded'?[stateLabels()[result.state]??result.state,'fail'] as const:stale?[tr('旧版结果','Outdated result'),undefined] as const:[tr('已完成','Completed'),'pass'] as const;
 return <div className="structural-panel ui-stack">
 {active&&<StageStatus tone={tone}>{badge}</StageStatus>}
 {active&&<StageCard icon={<Activity/>} title={tr('结构分析','Structural analysis')} badge={badge} tone={tone}>{result?<>{tone==='busy'&&result.progress?.detail&&<p>{result.progress.detail}</p>}<StageRows rows={[
  ...(!summary ? [[tr('模型','Model'),result.source.split('/').pop()] as const] : []),
  [tr('最大等效应力','Max von Mises stress'),summary&&`${(summary.maximum_von_mises_Pa/1e6).toFixed(2)} MPa`],
  [tr('最大位移','Max displacement'),summary&&(summary.maximum_displacement_m<1e-6?`${(summary.maximum_displacement_m*1e6).toPrecision(3)} µm`:`${(summary.maximum_displacement_m*1000).toFixed(3)} mm`)],
  [tr('安全系数','Safety factor'),summary&&(summary.minimum_safety_factor!=null?summary.minimum_safety_factor.toFixed(2):tr('未计算','Not computed')),summary?.minimum_safety_factor!=null&&summary.minimum_safety_factor<1?'fail':undefined],
 ]}/></>:<p>{blocked|| (shown===2?tr('选择固定面和受力面，设置载荷','Select fixed and loaded faces, then set loads'):tr('确认模型和材料属性','Confirm the model and material properties'))}</p>}</StageCard>}
 <Steps label={tr('结构仿真步骤','Structural simulation steps')}>
 <Step n={1} title={tr('模型与材料','Model and material')} state={stepState(1,true,ready)} summary={tr(`零件：${partName} · ${ready?`模型：${source.split('/').pop()} · E ${youngs} MPa · ν ${poisson}`:blocked}`,`Part: ${partName} · ${ready?`Model: ${source.split('/').pop()} · E ${youngs} MPa · ν ${poisson}`:blocked}`)} onOpen={()=>setStep(1)}>
  {steps.length?<label className="ui-field">{tr('STEP 模型','STEP model')}<select value={source} onChange={e=>{sourceSelected.current=true;setSource(e.target.value);}}>{!source&&<option value="">{tr('选择 STEP 模型','Select STEP model')}</option>}{steps.map(f=><option key={f.path} value={f.path} title={f.path}>{steps.some(other=>other!==f&&other.name===f.name)?fileLabel(f):f.name}</option>)}</select></label>
  :<Empty icon={<Box size={20}/>} text={tr('请导入或生成 STEP 模型','Import or generate a STEP model')}/>}
  {steps.length>0&&unsuitable&&<p className="ui-hint warn" role="status">{unsuitable}</p>}
  <div className="ui-grid"><Numeric required label={tr('弹性模量 E（MPa）',"Young's modulus E (MPa)")} min={1} max={1000000} step={1000} value={youngs} onCommit={v=>{if(v!==undefined)setYoungs(v);}}/><Numeric required label={tr('泊松比 ν（0 ≤ ν < 0.49）',"Poisson's ratio ν (0 ≤ ν < 0.49)")} min={0} max={0.49} value={poisson} onCommit={v=>{if(v!==undefined)setPoisson(v);}}/></div>
  <div className="ui-grid"><Numeric required label={tr('密度（kg/m³）','Density (kg/m³)')} min={1} value={density} onCommit={v=>{if(v!==undefined)setDensity(v);}}/><Numeric label={tr('屈服强度（MPa，可选）','Yield strength (MPa, optional)')} min={0} value={yieldMPa} onCommit={setYield}/></div>
  {materialError?<p role="alert" className="form-error">{materialError}</p>:<p className="ui-hint">{tr('默认铝合金。','Defaults to aluminum alloy. ')}{yieldMPa==null?tr('安全系数需屈服强度。','Safety factor needs yield strength.'):''}</p>}
  {errorLine}
  <div className="ui-actions"><button className="button primary" disabled={!ready} title={ready?undefined:blocked} onClick={()=>setStep(2)}>{tr('下一步','Next')}</button>{!ready&&<span className="ui-hint">{blocked}</span>}</div>
 </Step>
 <Step n={2} title={tr('约束、载荷与运行','Constraints, loads and run')} state={stepState(2,ready,runs.length>0)} summary={!ready?blocked:tr('在模型上选择固定面和受力面','Select fixed and loaded faces on the model')} onOpen={()=>setStep(2)}>
  <SolidCaseEditor active={active} base={base} source={source} material={solidMaterial} disabled={working||!ready||computing} rows={solidRows} setRows={setSolidRows} onRun={c=>void solveSolid(c)}/>{computing&&<span className="ui-hint">{tr('已有计算在进行','A computation is already running')}</span>}{errorLine}
 </Step>
 <Step n={3} title={tr('结果','Results')} state={stepState(3,runs.length>0,false)} summary={run?`${stateLabels()[run.state]??run.state} · ${run.createdAt.slice(5,16).replace('T',' ')}`:tr('运行后查看应力与位移','Run to view stress and displacement')} onOpen={()=>setStep(3)}>
  {solidRun&&run.state==='running'&&<div className="ui-actions" role="status"><LoaderCircle className="spin" size={14}/><span className="ui-hint">{run.progress?.detail||tr('正在计算','Computing')}</span><button className="text-button" onClick={()=>void request(base+'/structural/'+run.id+'/cancel','POST').catch(e=>setError((e as Error).message))}>{tr('取消','Cancel')}</button></div>}
  {solidRun&&['failed','interrupted'].includes(run.state)&&<div className="ui-actions"><p role="alert" className="form-error">{tr('计算未完成：','Computation did not finish: ')}{firstLine(run.error||stateLabels()[run.state])}</p><button className="button" disabled={!ready} onClick={()=>setStep(2)}>{tr('修改设置后重试','Change settings and retry')}</button></div>}
  {errorLine}
  {solidRun&&source&&run.source!==source&&<p className="ui-hint warn" role="status">{tr('几何已变更，请重新计算','Geometry has changed; run again')}</p>}
  {solidRun&&run.state==='succeeded'&&run.summary&&<>
   <button className="button" aria-pressed={probe} onClick={()=>setProbe(!probe)}>{probe?tr('返回变形云图和报告','Back to deformed contour and report'):tr('表面取样 · 未变形网格','Surface probe · undeformed mesh')}</button>
   {probe ? active&&<SurfaceProbe key={run.id} geometry={file('static/display.json')}/> : <SolidResult run={run} file={file} active={active}/>}
  </>}
  {run&&!solidRun&&<p className="ui-hint">{tr('不再支持此分析类型','This analysis type is no longer supported')}</p>}
  <details className="ui-disclosure"><summary>{tr('高级','Advanced')}</summary><div className="ui-stack">
   <label className="ui-field">{tr('计算记录','Run history')}<select aria-label={tr('计算记录','Run history')} value={run?.id||''} onChange={e=>setChosen(e.target.value)}>{runs.map(r=><option value={r.id} key={r.id}>{r.createdAt.slice(0,19).replace('T',' ')} · {stateLabels()[r.state]??r.state}</option>)}</select></label>
   {solidRun&&run?.error&&<pre className="ui-log">{run.error}</pre>}
  </div></details>
 </Step>
 </Steps>
 </div>;
}
