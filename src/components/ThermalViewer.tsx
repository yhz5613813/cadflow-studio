import {useEffect,useRef,useState} from 'react';
import type {MutableRefObject} from 'react';
import type {ThermalManifest,ThermalRun} from '../../shared/thermal';
import {StageCard,StageScale} from './Stage';
import {tr} from '../../shared/i18n';
import {ThermalScene,type ThermalPose} from './ThermalScene';

export const thermalFileUrl=(project:string,run:string,file:string)=>'api/projects/'+project+'/thermal/'+run+'/file?path='+encodeURIComponent(file);
function fieldHistory(run:ThermalRun):ThermalManifest['result']|undefined {
  if(run.result)return run.result.result;
  const preview=run.preview;if(!preview)return;
  return {analysis_mode:preview.analysis_mode,vertices:preview.vertices,frames:preview.frames.length,
    times_s:preview.frames.map(row=>row.time_s),stats:preview.frames,
    minimum_C:Math.min(...preview.frames.map(row=>row.minimum_C)),maximum_C:Math.max(...preview.frames.map(row=>row.maximum_C)),summary:{}};
}

export function ThermalViewer({projectId,run,pose}:{projectId:string;run:ThermalRun;pose?:MutableRefObject<ThermalPose|null>}) {
  const cached=useRef<{url:string;values:Float32Array}|undefined>(undefined);
  const [surface,setSurface]=useState<{points:number[];faces:number[]}|null>(null);
  const [field,setField]=useState<{values:Float32Array;min:number;max:number}>();
  const [frame,setFrame]=useState(0),[follow,setFollow]=useState(true),[error,setError]=useState('');
  const [display,setDisplay]=useState<{frame:number;min:number;max:number}|null>(null);
  const result=fieldHistory(run),live=!run.result,base='api/projects/'+projectId+'/thermal/'+run.id;
  const count=result?.frames||0,vertices=result?.vertices||0,min=result?.minimum_C||0,max=result?.maximum_C||0;
  const selected=Math.min(frame,Math.max(0,count-1));
  const fieldURL=live?base+'/preview/'+selected:thermalFileUrl(projectId,run.id,'job/surface.bin');
  useEffect(()=>{
    const abort=new AbortController();setSurface(null);setDisplay(null);setError('');cached.current=undefined;
    void fetch(base+'/geometry',{signal:abort.signal}).then(async response=>{
      if(!response.ok)throw new Error(tr('仿真表面读取失败','Failed to load the simulation surface'));const value=await response.json();
      if(!abort.signal.aborted)setSurface(value);
    }).catch(reason=>{if(!abort.signal.aborted)setError((reason as Error).message);});
    return()=>abort.abort();
  },[base,vertices]);
  useEffect(()=>{if(follow&&count)setFrame(count-1);},[follow,count]);
  useEffect(()=>{
    if(!surface||!count)return;const abort=new AbortController();
    async function load(){
      let values=cached.current?.url===fieldURL?cached.current.values:undefined;
      if(!values){
        const response=await fetch(fieldURL,{signal:abort.signal});
        if(!response.ok)throw new Error(tr('温度帧读取失败，正在保留上一次可见结果','Failed to load the temperature frame; keeping the last visible result'));
        const bytes=await response.arrayBuffer();if(bytes.byteLength%4!==0)throw new Error(tr('温度帧长度无效','Invalid temperature frame length'));
        values=new Float32Array(bytes);
        if(values.length!==vertices*(live?1:count)||!values.every(Number.isFinite))throw new Error(tr('温度场与几何顶点数量不一致','Temperature field and geometry vertex counts differ'));
        if(abort.signal.aborted)return;cached.current={url:fieldURL,values};
      }
      if(abort.signal.aborted)return;
      const start=(live?0:selected)*vertices;setField({values:values.subarray(start,start+vertices),min,max});
      setDisplay({frame:selected,min,max});setError('');
    }
    void load().catch(reason=>{if(!abort.signal.aborted)setError((reason as Error).message);});
    return()=>abort.abort();
  },[fieldURL,selected,surface,live,count,vertices,min,max]);
  if(!result)return null;
  const shown=display?.frame??selected,low=display?.min??min,high=display?.max??max;
  const span=Math.max(1e-6,max-min),time=Math.max(1,result.times_s.at(-1)||1);
  const line=(key:'minimum_C'|'maximum_C'|'average_C')=>result.stats.map((row,i)=>[30+result.times_s[i]/time*560,115-(row[key]-min)/span*95].join(',')).join(' ');
  return <section className="thermal-view ui-stack">
    {surface?<ThermalScene identity={base+':'+vertices} sourceHash={run.sourceHash} surface={surface} field={field} pose={pose} disabled onError={setError}/>:<p className="ui-hint">{tr('正在加载热表面…','Loading thermal surface…')}</p>}
    {error&&<p role="alert" className="form-error">{error}</p>}
    {!display&&!error&&<p className="ui-hint">{tr('正在加载温度场…','Loading temperature field…')}</p>}
    <StageCard title={tr('温度场','Temperature field')} aside={<span className="field-meta">{result.analysis_mode==='steady'?(shown===0?tr('初始状态','Initial state'):tr('稳态解','Steady-state solution')):`${result.times_s[shown]?.toFixed(1)} s`}</span>}>
      <StageScale low={`${low.toFixed(2)} °C`} high={`${high.toFixed(2)} °C`}/>
      {count>1&&<input aria-label={tr('温度场时刻','Temperature field time')} type="range" min={0} max={count-1} step={1} value={selected} disabled={!surface} onChange={event=>{setFollow(false);setFrame(Number(event.target.value));}}/>}
    </StageCard>
    {live&&<label className="ui-check"><input type="checkbox" checked={follow} onChange={event=>setFollow(event.target.checked)}/>{tr('自动跟随最新温度帧','Follow the latest temperature frame')}</label>}
    {live&&<p className="ui-hint">{tr('色标随温度范围更新','Color scale updates with the temperature range')}</p>}
    {result.analysis_mode==='steady'?<p className="ui-hint">{tr('稳态两帧不代表升温过程','The two steady-state frames do not represent a heating process')}</p>:<>
      <svg viewBox="0 0 620 155" role="img" aria-label={tr('温度随时间变化曲线','Temperature vs. time curve')} style={{width:'100%',maxHeight:180}}>
        <path d="M30 15V115H590" fill="none" stroke="#596273"/>
        {(['minimum_C','average_C','maximum_C'] as const).map((key,i)=><polyline key={key} points={line(key)} fill="none" stroke={['#6aaaff','#72d6c2','#ffb56a'][i]} strokeWidth={2}/>)}
        <text x={30} y={146} fill="currentColor" fontSize={23}>0 s</text><text x={590} textAnchor="end" y={146} fill="currentColor" fontSize={23}>{time} s</text>
      </svg>
      <p className="ui-hint">{tr('蓝 最低 · 绿 体积平均 · 橙 最高','Blue minimum · green volume average · orange maximum')}</p>
    </>}
  </section>;
}
