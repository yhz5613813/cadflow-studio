import {useContext,useEffect,useMemo,useRef,useState} from 'react';
import {LoaderCircle} from 'lucide-react';
import {Numeric} from './Numeric';
import {solidField,type FieldScale,type SolidSurface} from '../scene/solid-field';
import {StageCard,StageContext,StageScale} from './Stage';
import {tr} from '../../shared/i18n';

export type SolidGeometry={sourceHash:string;components:{id:number;name:string}[];named_selections:Record<string,number[]>;surfaces:{id:number;name:string;area_m2:number}[];display:SolidSurface};
/** One support or load row as edited, in mm/N/MPa; `faces` are CAD face ids. */
export type SolidRow={key:number;role:'support'|'force'|'pressure';name:string;faces:number[];vector:[number,number,number];pressure:number};

const roleColor={support:'#2f6fd6',force:'#d64532',pressure:'#d68a1e'};

export function solidFieldScale(values:number[],field:string):FieldScale{
 const maximum=values.reduce((peak,v)=>Math.max(peak,Math.abs(v)),0);
 const label=field==='stress'?(maximum/1e6).toFixed(2)+' MPa':(maximum*1000).toFixed(3)+' mm';
 return {values,maximum,label};
}

/** Shows `surface` in the main viewport in place of the model while mounted and `active`; `paint` colours faces and `onPick` receives the clicked CAD face. */
function useStageField({surface,scale,factor=0,paint,onPick,active}:{surface?:SolidSurface;scale?:FieldScale;factor?:number;paint?:(face:number)=>string|undefined;onPick?:(face:number)=>void;active:boolean}){
 const {view}=useContext(StageContext),pick=useRef(onPick),colour=useRef(paint),shown=useRef<ReturnType<typeof solidField>>(undefined);
 pick.current=onPick;colour.current=paint;const picks=!!onPick;
 useEffect(()=>{
  const stage=view.current;if(!active||!surface||!stage)return;
  const field=solidField(surface,scale,factor);field.paint(colour.current);shown.current=field;
  stage.field(field.group,picks?triangle=>pick.current?.(field.faceOf(triangle)):undefined);
  return()=>{shown.current=undefined;stage.field(null);};
 },[view,surface,scale,factor,active,picks]);
 useEffect(()=>{shown.current?.paint(paint);view.current?.refresh();},[view,paint]);
}

let nextKey=1;
const row=(role:SolidRow['role'],name:string):SolidRow=>({key:nextKey++,role,name,faces:[],vector:[0,0,-1000],pressure:1});
/** A new case starts with one fixed support and one force, both without faces. */
export const initialSolidRows=()=>[row('support',tr('固定约束','Fixed support')),row('force',tr('集中力','Point force'))];

/**
 * Step 2 of a general solid analysis: inspects the STEP, lets the user pick faces in 3D for each support and load,
 * and builds the strength LoadCase (SI units) passed to `onRun`.
 */
export function SolidCaseEditor({base,source,material,disabled,rows,setRows,onRun,active:visible}:{active:boolean;base:string;source:string;material:{young_modulus_Pa:number;poisson_ratio:number;density_kg_m3:number;yield_strength_Pa?:number};disabled:boolean;rows:SolidRow[];setRows:(update:(rows:SolidRow[])=>SolidRow[])=>void;onRun:(loadCase:unknown)=>void}){
 const [geometry,setGeometry]=useState<SolidGeometry>(),[error,setError]=useState(''),[active,setActive]=useState(0),[mesh,setMesh]=useState<number>();
 useEffect(()=>{let live=true;setGeometry(undefined);setError('');
  fetch(base+'/structural/inspect',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({source})}).then(async r=>{const j=await r.json();if(!r.ok)throw Error(j.error||r.statusText);if(live)setGeometry(j);}).catch(e=>{if(live)setError((e as Error).message);});
  return()=>{live=false;};},[base,source]);
 const current=rows[active];
 const update=(i:number,patch:Partial<SolidRow>)=>setRows(v=>v.map((r,k)=>k===i?{...r,...patch}:r));
 const toggle=(face:number)=>{if(!current)return;update(active,{faces:current.faces.includes(face)?current.faces.filter(f=>f!==face):[...current.faces,face]});};
 const paint=useMemo(()=>{const owner=new Map<number,SolidRow>();rows.forEach(r=>r.faces.forEach(f=>owner.set(f,r)));
  return (face:number)=>{const r=owner.get(face);return r&&(r===current?'#f2b632':roleColor[r.role]);};},[rows,current]);
 useStageField({surface:geometry?.display,paint,onPick:toggle,active:visible});
 const supports=rows.filter(r=>r.role==='support'),loads=rows.filter(r=>r.role!=='support');
 const multi=(geometry?.components.length??0)>1;
 const problem=!geometry?'':!supports.some(r=>r.faces.length)?tr('至少为一个约束选择固定面','Select fixed faces for at least one support'):rows.find(r=>!r.faces.length)?tr(`「${rows.find(r=>!r.faces.length)!.name}」还没有选面`,`"${rows.find(r=>!r.faces.length)!.name}" has no faces selected`):!loads.length?tr('至少添加一个载荷','Add at least one load'):'';
 const run=()=>{const selection=(r:SolidRow)=>({kind:'faces',face_ids:r.faces});
  const globalMaterial={name:'用户材料',...material};
  const loadCase={name:'结构静力分析',material:globalMaterial,assembly_mode:multi?'independent':'unconfigured',
   ...(multi&&{component_materials:Object.fromEntries(geometry!.components.map(c=>[c.id,globalMaterial]))}),
   supports:supports.map(r=>({name:r.name,selection:selection(r)})),
   loads:loads.map(r=>r.role==='force'?{name:r.name,kind:'force',selection:selection(r),vector:r.vector}:{name:r.name,kind:'pressure',selection:selection(r),pressure_Pa:r.pressure*1e6}),
   mesh:mesh?{size_m:mesh/1000}:{}};
  onRun(loadCase);};
 if(error)return <p role="alert" className="form-error">{error}</p>;
 if(!geometry)return <div className="ui-actions" role="status"><LoaderCircle className="spin" size={14}/><span className="ui-hint">{tr('正在识别模型表面…','Detecting model surfaces…')}</span></div>;
 return <div className="ui-stack">
  <p className="ui-hint">{tr('选中条目后点选作用面','Select an entry, then pick the faces it acts on')}</p>
  {rows.map((r,i)=><div key={r.key} className="ui-grid load-row" data-active={i===active||undefined} style={{['--role' as string]:i===active?'#f2b632':roleColor[r.role]}} onClick={()=>setActive(i)} onFocus={()=>setActive(i)}>
   <label className="ui-field">{tr('类型','Type')}<select value={r.role} onChange={e=>update(i,{role:e.target.value as SolidRow['role']})}><option value="support">{tr('固定约束','Fixed support')}</option><option value="force">{tr('集中力','Point force')}</option><option value="pressure">{tr('压力','Pressure')}</option></select></label>
   <label className="ui-field">{tr('名称','Name')}<input value={r.name} onChange={e=>update(i,{name:e.target.value})}/></label>
   <label className="ui-field">{tr('快速选面','Quick face selection')}<select value="" onChange={e=>{if(e.target.value)update(i,{faces:geometry.named_selections[e.target.value]});}}><option value="">{tr(`已选 ${r.faces.length} 个面`,`${r.faces.length} ${r.faces.length===1?'face':'faces'} selected`)}</option>{Object.keys(geometry.named_selections).filter(k=>k!=='全部表面').map(k=><option key={k} value={k}>{k}</option>)}</select></label>
   {r.role==='force'&&(['x','y','z'] as const).map((a,k)=><Numeric key={a} required label={`F${a}（N）`} value={r.vector[k]} onCommit={v=>{if(v!==undefined){const vector=[...r.vector] as SolidRow['vector'];vector[k]=v;update(i,{vector});}}}/>)}
   {r.role==='pressure'&&<Numeric required label={tr('压力（MPa，正值压向表面）','Pressure (MPa, positive pushes into the surface)')} step={.01} value={r.pressure} onCommit={v=>{if(v!==undefined)update(i,{pressure:v});}}/>}
   <div className="ui-actions"><button className="text-button" onClick={e=>{e.stopPropagation();update(i,{faces:[]});}}>{tr('清空选面','Clear faces')}</button>{rows.length>1&&<button className="text-button" onClick={e=>{e.stopPropagation();setRows(v=>v.filter((_,k)=>k!==i));setActive(0);}}>{tr('删除','Delete')}</button>}</div>
  </div>)}
  <div className="ui-actions"><button className="button" onClick={()=>{setRows(v=>[...v,row('support',tr('固定约束','Fixed support'))]);setActive(rows.length);}}>{tr('添加约束','Add support')}</button><button className="button" onClick={()=>{setRows(v=>[...v,row('force',tr('集中力','Point force'))]);setActive(rows.length);}}>{tr('添加载荷','Add load')}</button></div>
  {multi&&<p className="ui-hint warn">{tr(`模型含 ${geometry.components.length} 个实体，将按“各实体独立计算、互不传力”处理，每个实体都需要自己的约束。`,`The model has ${geometry.components.length} bodies. Each body is solved independently with no load transfer between them, so each needs its own support.`)}</p>}
  <details className="ui-disclosure"><summary>{tr('高级','Advanced')}</summary><Numeric label={tr('网格尺寸（mm，留空自动）','Mesh size (mm, blank for automatic)')} min={0.1} value={mesh} onCommit={setMesh}/></details>
  <div className="ui-actions"><button className="button primary" disabled={disabled||!!problem} onClick={run}>{tr('运行分析','Run analysis')}</button>{problem&&<span className="ui-hint">{problem}</span>}</div>
 </div>;
}

/** Display options and downloads of a succeeded `solid_static` run; the field is on the model and its scale in a card beside it. */
export function SolidResult({run,file,active}:{run:any;file:(p:string,download?:boolean)=>string;active:boolean}){
 const s=run.summary,[display,setDisplay]=useState<SolidSurface>(),[field,setField]=useState('stress'),[factor,setFactor]=useState(0);
 const [error,setError]=useState(''),displayUrl=file('static/display.json');
 useEffect(()=>{
  let live=true;
  setDisplay(undefined);setError('');
  fetch(displayUrl).then(r=>{
   if(!r.ok)throw new Error('HTTP '+r.status);
   return r.json();
  }).then(d=>{if(live)setDisplay(d);}).catch(e=>{if(live)setError(tr('无法加载结果云图：','Could not load the result contour: ')+e.message);});
  return()=>{live=false;};
 },[displayUrl]);
 const safety=s.minimum_safety_factor;
 const scale=useMemo(()=>{const values=display?.fields?.[field];return values&&solidFieldScale(values,field);},[display,field]);
 useStageField({surface:scale&&display,scale,factor,active});
 return <>
  <p className="ui-hint">{tr('线弹性小变形','Linear elastic, small deformation')}{safety==null?tr(' · 缺少屈服强度',' · yield strength missing'):''}</p>
  <div className="ui-actions"><select className="ui-select sm" aria-label={tr('云图变量','Contour variable')} value={field} onChange={e=>setField(e.target.value)}><option value="stress">{tr('Mises 应力','Mises stress')}</option><option value="displacement">{tr('总位移','Total displacement')}</option></select><Numeric required label={tr('变形倍率','Deformation scale')} className="ui-check" inputClassName="ui-input sm" style={{width:56}} min={0} max={1000} step={10} value={factor} onCommit={v=>{if(v!==undefined)setFactor(Math.max(0,v));}}/></div>
  {error&&<p className="form-error" role="alert">{error}</p>}
  {active&&scale&&<StageCard title={field==='stress'?tr('von Mises 等效应力','von Mises stress'):tr('总位移','Total displacement')} aside={<span className="field-meta">{tr('表面节点','Surface nodes')}</span>}>
    <StageScale low={field==='stress'?'0 MPa':'0 mm'} high={scale.label}/>
  </StageCard>}
  <div className="ui-actions">{s.report_error?<span role="alert" className="form-error">{s.report_error}</span>:<a className="button primary" href={file('static/report.pdf',true)}>{tr('下载报告','Download report')}</a>}<a className="button" href={file('static/analysis.inp',true)}>{tr('求解输入文件','Solver input file')}</a></div>
 </>;
}
