import { useEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, Download, LoaderCircle } from 'lucide-react';
import { Popover } from './Popover';
import { isNativeBoundaryVerification, isNativeSamplingTolerance, type Artifact, type NativeAssemblySummary } from '../../shared/types';
import { indexHistoryDrivers, type NativeDimensionTarget } from '../../shared/native-history';
import { api, type NativeBorePreview, type NativeField, type NativeHistoryFeature, type NativeOffer, type NativeParameterLinks, type NativeParameters, type NativeReferenceFrame } from '../api';
import { featureTree } from '../scene/feature-regions';
import { readFaces, type Face } from '../scene/changes';
import type { MeshInfo } from '../scene/renderer';
import type { ViewportHandle } from './Viewport';
import { exportOptions, type ExportId } from './export-state';
import { estimateDuration, recordDuration, timingGroup } from './catpart-timing';
import { tr } from '../../shared/i18n';
import './ExportMenu.css';

type Mode = 'download' | 'save';
const routeKey = 'castudio.catpart.route';
const formatKey = 'castudio.export.format';
type Route = 'local' | 'builtin';
function reachLimits(result:Awaited<ReturnType<typeof api.nativeExport>>, names:string[]) {
  const lines = new Set<string>();
  for (const limit of result.semanticLimits ?? []) {
    for (const name of limit.conditional_reach_parameters ?? []) {
      const range = limit.parameter_intervals?.[name];
      if (!range || (range.lower===null && range.upper===null)) {
        lines.add(name + tr(' · 详见回执',' · See receipt'));
        continue;
      }
      const {lower,upper,lower_inclusive,upper_inclusive,unit} = range;
      const left = lower===null ? '' : `${lower} ${lower_inclusive ? '≤' : '<'} `;
      const right = upper===null ? '' : ` ${upper_inclusive ? '≤' : '<'} ${upper}`;
      lines.add(`${left}${name}${right} ${unit}`);
    }
    if (limit.conditional_reach_parameters?.length && limit.max_stock_height_mm!==undefined)
      lines.add(tr('坯料高度','Stock height')+` ≤ ${limit.max_stock_height_mm} mm`);
    if (limit.kind==='sketch_offset' && limit.parameter && limit.comparison && limit.threshold_mm!==undefined)
      lines.add(tr('草图偏移零点','Sketch offset zero crossing')+` · ${limit.parameter} ${limit.comparison} ${limit.threshold_mm} mm`);
  }
  return lines.size ? [...lines] : names;
}
function partHint(id:string) {
  switch (id) {
    case 'history': return tr('按建模历史重建','Replay model history');
    case 'stock-prism': return tr('基体导入，后续特征可编辑','Imported base, editable later features');
    case 'ruled': return tr('可编辑截面和拉伸长度','Editable section and extrusion length');
    case 'control-net':
    case 'rebuild-net': return tr('改动控制网后需用插件重建','Net edits require a plugin rebuild');
    case 'solid-copy':
    case 'multi-copy': return tr('仅几何，无特征历史','Shape only, no feature history');
    case 'bored-solid': return tr('导入基体，孔可编辑','Imported base, editable holes');
    case 'surface-native': return tr('原生特征，可编辑截面','Native features with editable sections');
    case 'surface-driven': return tr('导入基面，关联尺寸驱动整面','Imported base, linked dimensions drive the whole surface');
    case 'surface-regions': return tr('导入基面，关联尺寸分区驱动','Imported base, linked dimensions drive individual regions');
    case 'surface-edit': return tr('仅导入外形，可逐面缩放','Shape only, scale individual faces');
    case 'arc-travel': return tr('弧形截面固定，仅联动拉伸行程','Fixed arc profile, only travel is linked');
    case 'reference-frames':
    case 'record-frames': return tr('参考骨架不驱动实体','Reference frames do not drive the solid');
  }
}
function surfaceGroup(id:string) {
  switch (id) {
    case 'ruled':
    case 'arc-travel':
    case 'conic-blend':
    case 'surface-native': return tr('原生特征','Native features');
    case 'control-net':
    case 'rebuild-net': return tr('完整控制网与插件重建','Full control net and plugin rebuild');
    case 'surface-driven':
    case 'surface-regions':
    case 'surface-edit': return tr('导入几何','Imported geometry');
  }
}
function methodOptions(parts:NativeOffer[]) {
  const option = (o:NativeOffer)=><option key={o.id} value={o.id}>{o.label.replace(/^CATIA · /,'').replace(/\s*[（(]\.CATPart[）)]$/i,'')}</option>;
  if (parts.filter(o=>surfaceGroup(o.id)).length<2) return parts.map(option);
  // Group adjacent choices only. The provider owns the order and the default.
  const groups:{label?:string;items:NativeOffer[]}[]=[];
  for (const part of parts) {
    const label=surfaceGroup(part.id) ?? (part.id==='reference-frames' || part.id==='record-frames'
      ? tr('辅助参考','Reference geometry') : undefined);
    const last=groups.at(-1);
    if (last && last.label===label) last.items.push(part);
    else groups.push({label,items:[part]});
  }
  return groups.map(({label,items})=>label
    ? <optgroup key={items[0].id} label={label}>{items.map(option)}</optgroup>
    : items.map(option));
}
const mm = (value:number) => Number(value.toPrecision(8)) + ' mm';
type BlindBore = NativeBorePreview & {boreKind:'blind'; floorDepthMm:number; entryOffsetMm:number; through?:NativeBorePreview};
function seatMate(bores:NativeBorePreview[], index:number) {
  const {seatRole,seatMate}=bores[index];
  if (!seatRole || !seatMate) return;
  const mate=bores[seatMate-1];
  if (mate?.seatMate===index+1 && mate.seatRole===(seatRole==='through' ? 'recess' : 'through')) return mate;
}
function positionAxes(bore:NativeBorePreview) {
  const axes=new Map<string,string[]>();
  if (!bore.positionSketch || !bore.positionDriver) return axes;
  for (const axis of ['x','y'] as const) {
    const binding=bore.positionDriver[axis];
    if (!binding) continue;
    for (const {name} of binding.terms ?? [binding]) {
      axes.set(name,[...axes.get(name) ?? [],axis.toUpperCase()]);
    }
  }
  return axes;
}
function boreDrivers(links:NativeParameterLinks, bores:NativeBorePreview[]):ExportDriver[]|undefined {
  if (!links.linked.length) return;
  const targets = new Map(links.linked.map(({name})=>[name,{diameter:[] as string[],depth:[] as string[],paired:false,
    positions:new Map<number,string>(),standalone:[] as string[]}]));
  const referenced=new Set(bores.map(b=>b.seatMate));
  for (const [index,bore] of bores.entries()) {
    const {treeName,diameterDriver,depthDriver,boreKind,localSegment,wallCount,seatRole}=bore;
    const paired=seatMate(bores,index);
    const driver=bore.positionDriver;
    if (driver && paired && 'standalone' in driver) return;
    // Count each reciprocal pair once. The two local sketch frames may differ.
    if (paired && seatRole==='recess' && bore.positionDriver && paired.positionDriver) {
      const throughAxes=positionAxes(paired);
      for (const [name,axes] of positionAxes(bore)) {
        const other=throughAxes.get(name);
        const target=targets.get(name);
        if (!other || !target) continue;
        target.paired=true;
        target.positions.set(bore.seatMate!,`${paired.positionSketch} (${other.join('/')}) ↔ ${bore.positionSketch} (${axes.join('/')})`);
      }
    } else if (driver && !paired) {
      if (!('standalone' in driver) || driver.standalone!==true || seatRole!==undefined || bore.seatMate!==undefined ||
          referenced.has(index+1) || localSegment!==undefined || wallCount!==undefined || (boreKind!=='through' && boreKind!=='blind')) return;
      const source=bore.boreSource;
      if (!source || !driver.featureId || source.cut.id!==driver.featureId || source.toolOrdinal!==driver.toolOrdinal) return;
      for (const [name,axes] of positionAxes(bore)) {
        const target=targets.get(name);
        if (!target) return;
        target.standalone.push(`${treeName} · ${bore.positionSketch} (${axes.join('/')})`);
      }
    }
    if (depthDriver && (!paired || seatRole!=='recess' || boreKind!=='blind' || !Number.isFinite(depthDriver.depth))) return;
    const multiWall = boreKind==='through' && !localSegment && wallCount!==undefined && Number.isSafeInteger(wallCount) && wallCount>=2;
    for (const [kind,driver] of [['diameter',diameterDriver],['depth',depthDriver]] as const) {
      if (!driver) continue;
      const target=targets.get(driver.parameter);
      if (!target || !treeName?.trim() || !driver.featureId?.trim() || !driver.scale
        || ![driver.value,driver.scale,driver.offset].every(Number.isFinite)) return;
      if (paired) target.paired=true;
      if (kind==='depth') target.depth.push(treeName);
      else target.diameter.push(treeName+(multiWall ? tr(`（同一刀具贯穿 ${wallCount} 道壁）`,` (one cutter through ${wallCount} separate walls)`) : ''));
    }
  }
  if ([...targets.values()].some(t=>!t.diameter.length && !t.depth.length && !t.positions.size && !t.standalone.length)) return;
  return links.linked.map(({name,root,label})=>{
    const {diameter,depth,paired,positions,standalone}=targets.get(name)!;
    const uses=[];
    if (diameter.length) uses.push(tr('孔径：','Diameter: ')+diameter.join(tr('、',', ')));
    if (depth.length) uses.push(tr('沉孔深度：','Counterbore depth: ')+depth.join(tr('、',', ')));
    const source=tr(`源码参数：${name}`,`Source parameter: ${name}`);
    if (!paired && !standalone.length) return {name,purpose:root,details:[source],uses:uses.join(' · ')};
    const leaf=root.split('\\').at(-1) || root;
    const purpose=(positions.size || standalone.length) && links.linked.some(link=>link.name!==name && link.root.split('\\').at(-1)===leaf)
      ? root : leaf===root && label ? label : leaf;
    const details=[...uses,...positions.values(),...standalone];
    if (root!==purpose) details.push(root);
    if (label && label!==purpose && label!==name && label!==root) details.push(label);
    if (name!==purpose && name!==root) details.push(source);
    const count=positions.size, singles=standalone.length;
    const scope=[];
    if (count) scope.push(tr(`${count} 对孔`,`${count} ${count===1 ? 'pair' : 'pairs'}`));
    if (singles) scope.push(tr(`${singles} 个独立孔`,`${singles} standalone ${singles===1 ? 'hole' : 'holes'}`));
    return {name,purpose,details,positionSites:scope.length ? {pairs:[...positions.keys()],standaloneCount:singles} : undefined,
      uses:scope.length ? tr('位置 · ','Position · ')+scope.join(' + ') : ''};
  });
}
function surfaceDrivers(patches:NonNullable<Awaited<ReturnType<typeof api.exportNativeAction>>['surfaceUses']>) {
  const groups = new Map<string,{title:string;points:Set<string>;count:number;details:string[]}>();
  for (const {patch,kind,label,drivers} of patches) {
    for (const {name,root,label:driverLabel,targets} of drivers) {
      if (!targets.length) continue;
      let group = groups.get(name);
      if (!group) {
        group = {title:name,points:new Set(),count:0,details:[tr(`源码参数：${name}`,`Source parameter: ${name}`),`f(x) · ${root}`]};
        groups.set(name,group);
      }
      if (driverLabel) group.title = driverLabel;
      const type = tr(kind==='Bezier' ? '贝塞尔' : 'B 样条',kind);
      group.details.push([tr(`曲面片 ${patch}`,`Patch ${patch}`),type,label].filter(Boolean).join(' · '));
      for (const {point,axes,weightScale,slot} of targets) {
        group.points.add(point);
        const fields:string[] = [...axes];
        if (weightScale!==undefined) {
          const weight = slot ? tr('权重槽','Weight slot')+` U${slot[0]} V${slot[1]}` : tr('权重','Weight');
          fields.push(weight+tr(' · 驱动倍率',' · Driver multiplier')+` × ${weightScale}`);
        }
        group.details.push(`${point} · ${fields.join(' / ')}`);
      }
      group.count += targets.length;
    }
  }
  if (!groups.size) return;
  const reference = patches[0].role==='motion-reference';
  const titles = Array.from(groups.values(),group=>group.title);
  return Array.from(groups,([name,{title,points,count,details}])=>({
    name,purpose:title!==name && titles.indexOf(title)!==titles.lastIndexOf(title) ? `${title} · ${name}` : title,details,
    uses:(reference ? tr(`${points.size} 个参考点`,`Distinct reference points: ${points.size}`)
      : tr(`${points.size} 个控制点`,`Distinct points: ${points.size}`))
      + (count===points.size ? '' : tr(` · ${count} 条用途记录`,` · Target entries: ${count}`)),
  }));
}
const targetOwners:Record<NativeDimensionTarget['owner'],[string,string]> = {
  operation:['特征','Feature'], sketch:['草图','Sketch'], support:['支撑','Support'], construction:['构造','Construction'],
};
const targetDimensions:Record<NativeDimensionTarget['dimension'],[string,string]> = {
  depth:['深度','depth'], diameter:['直径','diameter'], radius:['半径','radius'], length:['边长','edge length'],
  angle:['角度','angle'], offset:['偏移量','offset'], distance:['距离','distance'],
  coordinate:['坐标','coordinate'], travel:['行程','travel'], 'start-limit':['起始限制','start limit'],
  'end-limit':['终止限制','end limit'], constraint:['约束','constraint'],
};
type ExportDriver = {name:string;purpose:string;details:string[];uses:string;stepsInDetails?:boolean;positionSites?:{pairs:number[];standaloneCount:number}};
function referenceDrivers(links:NonNullable<Awaited<ReturnType<typeof api.nativeExport>>['referenceLinks']>,points?:string[][]):ExportDriver[] {
  const titles = links.map(({label,name})=>label?.trim() || name);
  return links.map(({name,root,coordinates},i)=>{
    const title = titles[i];
    const purpose = title!==name && titles.indexOf(title)!==titles.lastIndexOf(title) ? `${title} · ${name}` : title;
    const count = new Set(coordinates.map(({u,v})=>`${u},${v}`)).size;
    return {name,purpose,uses:tr(`${count} 个参考控制点`,`Reference poles: ${count}`),
      details:[tr(`源码参数：${name}`,`Source parameter: ${name}`),`f(x) · ${root}`,
        ...coordinates.map(({u,v,axis,scale})=>{
          const factor = Number(scale.toPrecision(6));
          const point = points?.[u-1]?.[v-1] ?? `U${u} V${v}`;
          return `${point} · ${axis} × ${factor===scale ? '' : '≈'}${factor}`;
        })]};
  });
}
function DriverRow({purpose,details,uses,stepsInDetails}:ExportDriver) {
  const [expanded,setExpanded] = useState(false);
  return <details className="export-driver" onToggle={event=>setExpanded(event.currentTarget.open)}>
    <summary><strong>{purpose}</strong>{uses && !(expanded && stepsInDetails) && <small>{uses}</small>}</summary>
    {details.map((line,i)=><div key={i}>{line}</div>)}
  </details>;
}
function exportDrivers(links:NativeParameterLinks, history:NativeHistoryFeature[], compact=false) {
  const index = indexHistoryDrivers(links,history);
  if (!index) return;
  const leaves = links.linked.map(({root})=>root.split('\\').filter(Boolean).at(-1) || root);
  const defaults = links.linked.map(({root},i)=>leaves.indexOf(leaves[i])===leaves.lastIndexOf(leaves[i]) ? leaves[i] : root);
  const labels = links.linked.map(({label})=>typeof label==='string' ? label.trim() : '');
  const unbound = new Set(links.unbound.map(name=>name.trim().toLowerCase()));
  return links.linked.map(({name,root},i)=>{
    const label = labels[i];
    const key = label.toLowerCase();
    const distinct = label && !unbound.has(key) && !links.linked.some((other,j)=>i!==j &&
      [labels[j],defaults[j],other.name,other.root].some(value=>value.trim().toLowerCase()===key));
    const purpose = distinct ? label : defaults[i];
    const details = [tr(`源码参数：${name}`,`Source parameter: ${name}`)];
    if (!compact || purpose!==root) details.unshift(`f(x) · ${root}`);
    const uses = index.get(name)!;
    const hasCut = uses.some(use=>use.cutConsumer);
    const hasTargets = uses.some(use=>use.targets);
    const steps = uses.map(({feature,cutConsumer,targets})=>{
      const {treeNames,treeName,label,step} = feature;
      const title = treeNames?.join(' / ') || treeName || label;
      const driven = title || tr(`步骤 ${step}`,`Step ${step}`);
      const roles = new Set<string>();
      for (const target of targets ?? []) {
        if (!target) continue;
        if (target.owner==='construction' && target.dimension==='offset') {
          roles.add(tr('三点支撑构造偏移量','Three-point support construction offset'));
          continue;
        }
        const [owner,enOwner] = cutConsumer && target.owner==='operation' ? ['刀具','Tool'] : targetOwners[target.owner];
        const [dimension,enDimension] = targetDimensions[target.dimension];
        roles.add(tr(owner+dimension,`${enOwner} ${enDimension}`));
      }
      if (hasTargets && (!targets || targets.includes(null))) roles.add(tr('未确认用途','Unverified dimension'));
      const suffix = roles.size ? ' · '+[...roles].join(tr('、',', ')) : '';
      if (cutConsumer) {
        const {treeName:cut,ordinal,step:cutStep}=cutConsumer;
        const operation=ordinal ? tr(`${cut}（第 ${cutStep} 步切除 · 第 ${ordinal} 刀）`,
          `${cut} (cut step ${cutStep} · tool ${ordinal})`) : cut;
        details.push(tr(`${operation} · 驱动刀具：第 ${step} 步 ${driven}`,
          `${operation} · Driven tool: step ${step} ${driven}`)+suffix);
      } else if (hasCut || roles.size) {
        const heading = roles.size && !title ? driven : tr(`第 ${step} 步 ${driven}`,`Step ${step} ${driven}`);
        details.push(heading+suffix);
      }
      return cutConsumer?.treeName ?? driven;
    });
    return {name,purpose,details,uses:steps.join(tr('、',', ')),stepsInDetails:hasTargets};
  });
}
type Message = {
  historyWarning?:string;
  managedCatpart?:boolean;
  drivers?:ExportDriver[];
  roots?:[string,string][];
  reach?:string[];
  receipt?:string;
  text: string; error?: boolean; href?: string; name?: string; details?:string; projectCopy?:string;
  mapping?: {href:string; name:string; isReceipt:boolean; groups:string[][]; frames?:NativeReferenceFrame[]; missing?:string[]; partial:string[]};
  localBoreGroups?:NativeAssemblySummary['localBoreGroups'];
  blindBores?:BlindBore[];
  seats?:BlindBore[];
  manualSeats?:boolean;
  parameterGroups?:NativeAssemblySummary['parameterGroups'];
};
type Job = { key: string; busy: string; message?: Message; id?: symbol; route?:Route; catiaStartedAt?:number; estimate?:number; actual?:number; timedFormat?:string };

// Preview meshes do not identify the definitions and occurrences in the exported assembly.
function extraTiming(offer:NativeOffer, source?:string) {
  if (offer.provider!=='coserve-catia') return;
  if (offer.source && source==='assembly.json' && offer.format?.toLowerCase()==='zip' &&
    ['assembly','assembly-geometry','assembly-net','assembly-rebuild-net'].includes(offer.id)) return 'zip';
  if (!offer.source && (offer.format ?? 'CATPart').toLowerCase()==='catpart' &&
    (offer.id==='skeleton' || offer.id==='layout')) return 'catpart';
}

function duration(ms:number) {
  if (ms<1000) return tr('不到 1 秒','<1s');
  const seconds = Math.round(ms/1000);
  return Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
}

function estimateLabel(ms:number) {
  return tr(`预计总耗时约 ${duration(ms)}`,`Est. total ~${duration(ms)}`);
}

// Only the export response and the subsequent save-copy request identify stages.
function CatiaProgress({startedAt, route, estimate}:{startedAt:number; route?:Route; estimate?:number}) {
  const elapsed = () => Math.floor((performance.now()-startedAt)/1000);
  const [seconds,setSeconds] = useState(elapsed);
  useEffect(()=>{
    const timer = window.setInterval(()=>setSeconds(elapsed()),1000);
    return ()=>window.clearInterval(timer);
  },[startedAt]);
  const time = Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
  return <small>
    <span role="timer">{tr(`已用 ${time}`,`Elapsed ${time}`)}</span>
    {estimate!==undefined && <span> · {seconds*1000>=estimate ? tr('已超过预计时间','Taking longer than estimated') : estimateLabel(estimate)}</span>}
    {route!=='builtin' && seconds>=30 && <small role="status">{tr(
      'CATIA 可能仍在更新模型。请查看是否有对话框等待确认，无需重复导出。',
      'CATIA may still be updating the model. Check for a dialog awaiting confirmation. No need to export again.'
    )}</small>}
  </small>;
}
type FieldDraft = Record<string,string>;
type ActionDraft = {fields:FieldDraft; groups:Record<string,Array<{id:number;fields:FieldDraft}>>};
type Props = { projectId: string; asset: Artifact | null; files: Artifact[]; url?: string; viewport: RefObject<ViewportHandle | null>; meshes: MeshInfo[] };
const stemOf = (name: string) => name.replace(/\.[^.]+$/, '');
function frameRoute(method?:string) {
  switch (method) {
    case 'history':
      return tr('已重放建模历史，可编辑重建的特征。','Model history replayed. Edit the rebuilt features. ');
    case 'solid-copy':
    case 'multi-copy':
      return tr('已导入实体，未保留原始特征历史。','Solid geometry imported without the original feature history. ');
    case 'bored-solid':
      return tr('已在导入的基体上重建原生孔，可修改孔径。','Native holes rebuilt on an imported base. Edit the hole diameters. ');
    case 'plate':
    case 'round':
    case 'drilled':
    case 'extrude':
    case 'revolve':
    case 'multibody':
      return tr('已从 STEP 重建特征，可编辑生成的草图。','Features rebuilt from STEP. Edit the generated sketches. ');
    case 'surface-native':
      return tr('已用原生截面重建曲面，请修改源控制参数或截面参数。','Surface rebuilt from native sections. Edit the source controls or section parameters. ');
    case 'ruled':
      return tr('已重建拉伸曲面，可编辑截面和拉伸长度。','Extruded surface rebuilt. Edit the section and extrusion length. ');
    case 'surface-edit':
      return tr('已导入曲面，可逐面调整缩放比例。','Surfaces imported. Adjust the scale of each face. ');
    case 'surface-driven':
      return tr('已导入基面，可用关联尺寸调整整张曲面。','Base surface imported. Linked dimensions adjust the entire surface. ');
    case 'surface-regions':
      return tr('已导入基面，可用关联尺寸分区调整曲面。','Base surface imported. Linked dimensions adjust individual regions. ');
    default:
      return '';
  }
}
function download(href: string, name: string) {
  const link = document.createElement('a'); link.href = href; link.download = name; document.body.append(link);
  try { link.click(); } finally { link.remove(); }
}
export function downloadBlob(blob: Blob, name: string) {
  const href = URL.createObjectURL(blob); download(href, name); setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

export function ExportMenu(props: Props) {
  const { projectId, asset, files, meshes } = props;
  const visibleMeshes = meshes.filter(m => m.visible).length;
  const { step, options } = exportOptions({ asset, files, visibleMeshes });
  const key = JSON.stringify([projectId,asset?.path,asset?.modified,step?.path,step?.modified]);
  const [drafts,setDrafts] = useState<Record<string,ActionDraft>>({});
  const [actionId,setActionId] = useState('');
  const [job, setJob] = useState<Job>({key, busy:''});
  if (job.key !== key) {
    setJob({key, busy:''});
    setActionId('');
  }

  // Closing the menu keeps an export in flight. Changing the source retires it, even on A → B → A.
  function begin(busy: string, route?:Route, group?:string, extra?:'zip'|'catpart') {
    const id = Symbol();
    const estimate = estimateDuration(group);
    const timedFormat = route ? 'CATPart' : extra ? busy.slice(0,busy.lastIndexOf(':')) : undefined;
    const catiaStartedAt = timedFormat ? performance.now() : undefined;
    setJob({ key, busy, id, route, catiaStartedAt, estimate, timedFormat });
    return {
      written: (result:{path:string; name:string}) => {
        if (catiaStartedAt===undefined || typeof result.name!=='string' || typeof result.path!=='string' ||
          !result.name.toLowerCase().endsWith('.'+(extra ?? 'catpart')) || result.path.split(/[\\/]/).pop()!==result.name) return;
        const actual = performance.now()-catiaStartedAt;
        if (group) recordDuration(group,actual);
        setJob(current => current.id===id ? {...current,actual} : current);
      },
      setMessage: (message: Message) => setJob(current => current.id === id ? {...current, message} : current),
      finish: () => setJob(current => current.id === id ? {...current, busy:''} : current),
    };
  }
  return <Popover label={asset ? tr(`导出 ${asset.name}`, `Export ${asset.name}`) : tr('导出', 'Export')} icon={<Download size={14}/>} text={tr('导出', 'Export')} kind="dialog" width={288} className="tool-button export-trigger">
    <ExportBody key={key} {...props} step={step} options={options} drafts={drafts} setDrafts={setDrafts}
      actionId={actionId} setActionId={setActionId} job={job} begin={begin}/>
  </Popover>;
}

type BodyProps = Props & ReturnType<typeof exportOptions> & {
  drafts: Record<string,ActionDraft>;
  setDrafts: (drafts: Record<string,ActionDraft>) => void;
  actionId: string;
  setActionId: (id:string) => void;
  job: Job;
  begin: (busy: string, route?:Route, group?:string, extra?:'zip'|'catpart') => {
    written:(result:{path:string; name:string})=>void; setMessage: (message: Message) => void; finish: () => void;
  };
};

function ExportBody({ projectId, asset, url, viewport, meshes, step, options, drafts, setDrafts, actionId, setActionId, job, begin }: BodyProps) {
  const { busy, message } = job;
  function exportAssemblyTree() {
    const groups = new Map<string, { mesh: number; face: number; surface: Face['surface'] | undefined }[]>();
    const model = viewport.current?.engine()?.faceMeshes();
    const surfaces = new Map(model && readFaces(model).map(f => [f.mesh + ':' + f.face, f.surface]));
    meshes.forEach((m, mesh) => {
      const name = (m.group ?? m.name) + ' · ' + (m.componentId ?? mesh);
      if (!groups.has(name)) groups.set(name, []);
      for (let face = 0; face < (m.faceCount ?? 0); face++) groups.get(name)!.push({ mesh, face, surface: surfaces.get(mesh + ':' + face) });
    });
    const data = { version: 1, path: asset?.path, revision: null, meshes: meshes.map(({ name, componentId, group, stepHash }) => ({ name, componentId, group, stepHash })), rows: featureTree([], groups) };
    downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'assembly.json.features.json');
  }
  const [native, setNative] = useState<Awaited<ReturnType<typeof api.nativeStatus>> | Error | null>(null);
  const [plugins,setPlugins] = useState<Awaited<ReturnType<typeof api.nativeActions>> | null>(null);
  const [preferred,setPreferred] = useState(()=>localStorage.getItem(routeKey));
  const [pinned,setPinned] = useState<Route|undefined>(busy ? job.route : undefined);
  const [skeletonChoice,setSkeletonChoice] = useState<boolean>();
  const linked = step && asset && (asset.path===step.path || asset.path.replace(/\.(scadpkg|stl|glb)$/i,'')===step.path.replace(/\.st(?:e)?p$/i,''));
  const pluginSource = asset?.path==='assembly.json' ? asset.path : linked ? step?.path : undefined;
  const stepPath = linked ? step?.path : undefined;
  // Each opening and source revision mounts a fresh body with its own probe results.
  useEffect(() => {
    if (stepPath) void api.nativeStatus(projectId,stepPath).then(setNative,(error:Error)=>setNative(error));
    void api.nativeActions(projectId,pluginSource).then(setPlugins,
      error=>setPlugins({offers:[],warnings:[error.message]}));
  }, [projectId, stepPath, pluginSource]);

  const submittingAction = useRef(false);
  async function runAction(offer:NativeOffer, mode:Mode, values:NativeParameters) {
    // Two submissions can arrive before React commits the disabled button.
    if (submittingAction.current) return;
    submittingAction.current = true;
    const prefix = offer.provider+':'+offer.id;
    const { setMessage, finish, written } = begin(prefix+':'+mode,isPart(offer) ? 'local' : undefined,groupKey,extraTiming(offer,pluginSource));
    try {
      if (offer.source && (!pluginSource || !offer.token))
        throw new Error(tr('无法确认模型版本，请重新打开导出菜单。','Could not verify the model version. Reopen the export menu.'));
      const result = await api.exportNativeAction(projectId,offer.provider,offer.id,offer.source ? pluginSource : undefined,values,offer.token);
      written(result);
      const links = result.parameterLinks;
      const catia = offer.provider==='coserve-catia';
      const frameAction = catia && (offer.id==='record-frames' || offer.id==='reference-frames');
      const method = result.method ?? offer.id;
      const net = catia && (method==='control-net' || method==='rebuild-net');
      const surface = catia && pluginSource!=='assembly.json' && /\.CATPart$/i.test(result.name) && result.surfaceUses?.length
        ? surfaceDrivers(result.surfaceUses) : undefined;
      const drivers:ExportDriver[]|undefined = surface ?? (catia && !net && pluginSource!=='assembly.json' && /\.CATPart$/i.test(result.name) && links
        ? method==='bored-solid' ? boreDrivers(links,result.reconstructedBores ?? [])
          : result.historyFeatures ? exportDrivers(links,result.historyFeatures) : undefined
        : undefined);
      const linked = links?.linked.map(({name,root})=>`${name} → ${root}`).join(tr('、',', '));
      const unbound = links?.unbound.join(tr('、',', '));
      let note = frameAction && /\.CATPart$/i.test(result.name) ? frameRoute(result.method) : '';
      let details = '';
      const role = surface && result.surfaceUses?.[0].role;
      const count = offer.id===method && (method==='rebuild-net' || values.seamMode===1)
        ? result.tangentPoleCount ?? 0 : 0;
      const follow = count>0 ? tr(`${count} 个共边控制点随两侧移动。`,`${count} seam ${count===1 ? 'pole follows' : 'poles follow'} both sides. `) : '';
      const conflicts = net && (offer.id==='control-net' || offer.id==='rebuild-net') && role==='rebuild-control'
        ? result.seamConflictCount ?? 0 : 0;
      if (role==='native-control') {
        note = method==='surface-native' && follow
          ? follow + tr('单独调整圆锥曲线控制点可能破坏原有形状。','Editing individual conic poles may distort the shape. ')
          : tr('参数通过公式直接驱动原生控制点坐标。','Parameter formulas directly drive native control point coordinates. ');
      } else if (role==='motion-reference') {
        note = tr('点仅供参考，只有关联尺寸能变换导入的曲面。','Points are for reference only. Only linked dimensions transform the imported surface. ');
      } else if (role==='rebuild-control' || net) {
        note = conflicts>0 ? tr(
          `源模型对共享控制点的位移要求有 ${conflicts} 处冲突（按点和轴计），相关尺寸未联动。修改其他控制点后，需用插件重建曲面。`,
          `Source motions conflict on ${conflicts} shared point–axis ${conflicts===1 ? 'pair' : 'pairs'}. Affected dimensions remain unlinked. After editing other controls, rebuild the surface with the plugin. `)
          : surface ? tr('修改控制网后，需用插件重建曲面。','After editing the control net, rebuild the surface with the plugin. ') : linked
          ? tr('控制点已联动，曲面需用插件重建。','Control points are linked. Rebuild the surface with the plugin. ')
          : tr('修改控制点后，需用插件重建曲面。','After editing control points, rebuild the surface with the plugin. ');
        if (net && role==='rebuild-control' && follow) note = follow + note;
        if (linked && !surface) details = tr(`联动参数：${linked}。`,`Linked parameters: ${linked}. `);
      } else if (linked && !drivers) {
        details = frameAction && method!=='history' && method!=='surface-native' && method!=='ruled'
          ? tr(`参数映射：${linked}。`,`Parameter map: ${linked}. `)
          : tr(`已联动：${linked}。`,`Linked: ${linked}. `);
      }
      const showUnboundNames=unbound && drivers?.some(d=>d.positionSites);
      if (showUnboundNames) note += tr(`未联动：${unbound}。`,`Unlinked: ${unbound}. `);
      else if (unbound && !conflicts) note += tr(`${links!.unbound.length} 个参数未联动。`,`${links!.unbound.length} unlinked. `);
      if (unbound && !showUnboundNames) details += drivers ? tr(
        `未联动：${unbound}。请在源模型中修改后重新导出。`,
        `Unlinked: ${unbound}. Edit in the source model and re-export.`) : tr(
        `未联动：${unbound}。请在源模型中修改这些参数后重新导出。导出后能否单独编辑，取决于具体特征。`,
        `Unlinked: ${unbound}. Change these parameters in the source model and re-export. Individual feature edits are available only where supported. `);
      const assembly = catia && pluginSource==='assembly.json' && /\.zip$/i.test(result.name);
      const summary = assembly ? result.assemblySummary : undefined;
      const blindBores = catia && /\.CATPart$/i.test(result.name) ? result.reconstructedBores?.flatMap<BlindBore>(
        (bore,index,bores)=>bore.boreKind==='blind' && bore.floorDepthMm!=null && bore.entryOffsetMm!=null
          ? [{...bore,boreKind:'blind',floorDepthMm:bore.floorDepthMm,entryOffsetMm:bore.entryOffsetMm,
              through:bore.seatRole==='recess' ? seatMate(bores,index) : undefined}] : []
      ) : undefined;
      const seats=blindBores?.filter(b=>b.through);
      const manualSeats=!!seats?.length && !links?.linked.length && !result.reconstructedBores?.some(b=>b.diameterDriver || b.depthDriver || b.positionDriver);
      if (manualSeats) {
        note += tr('孔径和沉深可逐孔手动调整，CATIA 孔限位 = 沉深 + 起始偏移。','Edit each diameter and depth manually (CATIA hole limit = counterbore depth + entry offset). ');
      } else if (seats?.length) {
        if (blindBores?.some(b=>!b.depthDriver)) note += tr('未联动的盲孔深度可手动调整。','Unlinked blind depths can be edited manually. ');
      } else if (blindBores?.length) note += tr('可在 CATIA 中逐孔手动调整盲孔深度。','Adjust each blind hole depth manually in CATIA. ');
      if (summary?.localSegments || result.reconstructedBores?.some(bore=>bore.boreKind ? bore.boreKind==='local-through' : bore.localSegment)) note += tr(
        '局部孔段的切削行程固定。修改后请检查目标壁是否贯通、另一侧壁是否被误切。',
        'Local bore segments have fixed travel. After editing, check that the cut passes through the intended wall and leaves the opposite wall intact. ');
      if (summary) {
        const {localSegments:n,localSegmentOccurrences:m,manualBoreOccurrences:b,reportedUnboundParameters:u} = summary;
        const counts = [];
        const {hiddenCount,visibility}=summary;
        if (hiddenCount && Number.isSafeInteger(hiddenCount) && hiddenCount>0) {
          const instances=hiddenCount===1 ? 'hidden instance' : 'hidden instances';
          if (visibility==='keep-hidden') counts.push(tr(`已保留 ${hiddenCount} 个隐藏实例`,`Kept ${hiddenCount} ${instances}`));
          if (visibility==='visible-only') counts.push(tr(`已略过 ${hiddenCount} 个隐藏实例`,`Skipped ${hiddenCount} ${instances}`));
        }
        if (n) counts.push(tr(`局部孔段 ${n} 处，涉及 ${m} 个实例`,`Local segments: ${n} (instances: ${m})`));
        if (b) counts.push(tr(`可手调孔径的导入基体实例 ${b} 个`,`Imported-base instances with manually editable bore diameters: ${b}`));
        if (u) counts.push(tr(`报告列出未联动参数 ${u} 个`,`Reported unlinked parameters: ${u}`));
        if (counts.length) note += counts.join(tr('；',' · ')) + tr('。','. ');
      }
      if (assembly) {
        const missingBores = summary?.localSegments && !summary.localBoreGroups;
        if (summary?.parameterGroupsOmitted) {
          note += missingBores
            ? tr('装配编辑范围和局部孔段位置未在此处显示。','Previews of assembly edit scope and local bore locations are unavailable. ')
            : tr('装配编辑范围未在此处显示。','The assembly edit scope preview is unavailable. ');
          note += tr('请查看 ZIP 内 assembly-report.json 的 editIndex。修改同一零件会影响 occurrencePaths 中的所有引用实例。',
            'See editIndex in assembly-report.json in the ZIP. Editing a part affects all its instances listed under occurrencePaths. ');
        }
        else if (missingBores) note += tr('完整的局部孔段位置见 ZIP 内的 assembly-report.json 的 editIndex。','See the complete list of local bore locations in assembly-report.json under editIndex in the ZIP. ');
        else if (summary?.manualBoreOccurrences || summary?.reportedUnboundParameters)
          note += tr('零件和实例路径见 ZIP 内 assembly-report.json 的 editIndex。','See editIndex in assembly-report.json in the ZIP for parts and instance paths. ');
        else note += tr('装配报告见 ZIP 内的 assembly-report.json。','See assembly-report.json in the ZIP. ');
        if (summary?.reportedUnboundParameters) note += tr('未联动参数需在源模型中修改后重新导出。','Change unlinked parameters in the source model and re-export. ');
      }
      let mapping:Message['mapping'];
      const frames = result.referenceFrames?.filter(frame=>frame.referenceOnly);
      const singlePart = isPart(offer) && pluginSource!=='assembly.json' && /\.CATPart$/i.test(result.name);
      const importedStock = singlePart && result.historyFeatures?.[0]?.kind==='stock';
      if (importedStock || (singlePart && method==='stock-prism'))
        note += tr('导入基体无原始建模历史，不可编辑。后续特征可编辑。','The imported base has no original history and is fixed. Later features are editable. ');
      const limits = singlePart && isNativeSamplingTolerance(result.samplingTolerance,result.boundaryVerification) ? result.samplingTolerance : undefined;
      const reviewed = singlePart && isNativeBoundaryVerification(result.boundaryVerification) && (result.samplingTolerance===undefined || !!limits);
      if (limits && (limits.boundaryMm!==0.0001 || limits.interiorMm!==0.0001))
        note += tr(`采样容差为边界 ${limits.boundaryMm} mm、面内 ${limits.interiorMm} mm。`,
          `Sampling tolerances were ${limits.boundaryMm} mm at boundaries and ${limits.interiorMm} mm on face interiors. `);
      if (reviewed) note += limits
        ? tr('原生边已通过 0.0001 mm 复核。CATIA 回导 STEP 仍超差。','Native edges passed the 0.0001 mm check. STEP re-exported from CATIA still exceeds tolerance. ')
        : tr('原生边复核通过。CATIA 回导 STEP 仍超差。','Native edges passed verification. STEP re-exported from CATIA still exceeds tolerance. ');
      const isReceipt = importedStock || reviewed || !!limits || !!surface || !!frames?.length || (method==='bored-solid' && !!result.reconstructedBores?.length);
      if (catia && /\.CATPart$/i.test(result.name) && (result.historyFeatures?.length || isReceipt)) {
        const bySource = new Map<string,{occurrences:number;names:string[]}>();
        for (const {sourceId,kind,treeName,treeNames} of result.historyFeatures ?? []) {
          const targets = treeNames ?? (treeName ? [treeName] : []);
          if (!targets.length) continue;
          const group = bySource.get(sourceId) ?? {occurrences:0,names:[]};
          // One cut can emit several Removes. Legacy lists can represent separate placements.
          group.occurrences += kind==='cut' ? 1 : targets.length;
          group.names.push(...targets);
          bySource.set(sourceId,group);
        }
        const partial = new Map<string,string>();
        for (const {partialWorkplane,workplaneId,workplaneLabel} of frames ?? []) {
          if (partialWorkplane && workplaneId && workplaneLabel) partial.set(workplaneId,workplaneLabel);
        }
        mapping = {href:api.fileUrl(projectId,result.path+'.json'),name:result.name+'.json',isReceipt,partial:[...partial.values()],
          groups:[...bySource.values()].filter(group=>group.occurrences>1).map(group=>group.names),frames,
          missing:result.unrepresentedWorkplanes?.map(plane=>plane.workplaneLabel)};
      }
      const saved = note + tr('已保存到项目：','Saved to project: ') + result.path;
      const localBoreGroups = summary?.localBoreGroups;
      const parameterGroups = summary?.parameterGroups;
      const previews = {historyWarning:result.historyWarning,mapping,blindBores:blindBores?.filter(b=>!b.through),seats,manualSeats,localBoreGroups,parameterGroups,details,drivers};
      const file = {href:api.fileUrl(projectId,result.path),name:result.name,...previews};
      setMessage({text:saved,...file});
      if (mode === 'download') {
        try {
          const copy = await api.saveNativeCopy(projectId,offer.provider,result.path);
          if (copy.path) setMessage({text:note + tr('已另存为：','Saved as: ') + copy.path,...previews});
        } catch (error) {
          setMessage({text:saved+tr('。','. ')+(error as Error).message,error:true,...file});
        }
      }
    } catch (error) { setMessage({text:(error as Error).message,error:true}); }
    finally { submittingAction.current = false; finish(); }
  }

  async function run(id: ExportId | 'FCStd' | 'experimental-catpart', mode: Mode) {
    if (!asset) return;
    const { setMessage, finish, written } = begin(`${id}:${mode}`,id==='experimental-catpart' ? 'builtin' : undefined,groupKey);
    try {
      if (id === 'original') { download(url ?? api.fileUrl(projectId, asset.path), asset.name); setMessage({ text: tr(`已下载 ${asset.name}`, `Downloaded ${asset.name}`) }); }
      else if (id === 'FCStd' || id === 'experimental-catpart') {
        const result = id==='experimental-catpart'
          ? await api.nativeExport(projectId,step!.path,id,ready?.experimentalCatpart,skeleton)
          : await api.nativeExport(projectId,step!.path,id);
        written(result);
        const href = api.fileUrl(projectId,result.path);
        const conditional = result.conditionalReachParameters ?? [];
        const requested = id==='experimental-catpart' && skeleton && result.catpartKind==='surface' && result.referenceSkeleton;
        const issue = requested ? result.referenceIssue : undefined;
        const poles = requested && !issue && result.editScope==='reference-poles-only' && result.liveGeometry===false
          && result.linkage==='none' && result.referenceLinks?.length ? referenceDrivers(result.referenceLinks,result.referenceGrid?.points) : undefined;
        const missingGeometry = poles || issue ? [] : Object.entries(result.unavailable ?? {});
        const count = missingGeometry.length;
        const note = poles ? '' : issue==='unverified' ? tr('未能验证参数来源，参考骨架未联动。','Reference skeleton unlinked. Parameter sources could not be verified. ')
          : issue==='unsupported' ? tr('此模型不支持参考骨架联动。','Reference skeleton links are unavailable for this model. ')
          : result.linkage === 'partial' && (!conditional.length || count) ? tr('仅部分参数联动。','Only some parameter links were retained. ')
          : result.linkage === 'none' ? tr('没有命名参数联动。','No named parameter links. ') : '';
        const scope = poles ? tr('参数仅驱动参考控制点。曲面固定，改形需从源模型重建。','Parameters drive only reference poles. The surface is fixed. Rebuild from source to reshape it. ')
          : result.catpartKind==='surface' || (id==='experimental-catpart' && !result.catpartKind && ready?.catpartKind==='surface')
          ? tr('曲面仅保留导出时的形状。','Surface geometry is fixed at export. ')
          : result.referenceSkeleton
          ? tr('修改参考骨架不会驱动实体。','Editing the reference skeleton does not drive the solid. ') : '';
        const missing = missingGeometry.map(([name,reason])=>`${name} (${reason})`).join(tr('、',', '));
        const unavailable = poles && result.referenceUnlinked?.length
          ? tr('参考控制点未联动的参数：','Unlinked reference pole inputs: ')+result.referenceUnlinked.join(tr('、',', '))
          : missing ? tr(`未联动参数：${missing}。`, `Unlinked parameters: ${missing}. `) : '';
        const links = count ? tr(`${count} 个参数未联动。`,`${count} unlinked. `) : '';
        const reach = conditional.length ? reachLimits(result,conditional) : undefined;
        const warning = reach ? tr('改参后请复核切削行程。','Recheck cutter reach after edits. ') : '';
        const {parameterLinks,historyFeatures,sourceParameters} = result;
        const solid = id==='experimental-catpart' && result.catpartKind==='solid';
        const receipt = poles || issue || reach || (solid && historyFeatures?.length) ? api.fileUrl(projectId,result.path+'.json') : undefined;
        const drivers = poles ?? (solid && parameterLinks && result.linkage!=='none'
          && historyFeatures?.every(row=>row.kind==='pad' || row.kind==='hole' || row.kind==='pocket')
          && (!sourceParameters || (parameterLinks.linked.length===Object.keys(sourceParameters).length
            && parameterLinks.linked.every(({name,root})=>sourceParameters[name]===root)))
          ? exportDrivers(parameterLinks,historyFeatures,true) : undefined);
        const roots = drivers ? undefined : Object.entries(sourceParameters ?? {});
        const saved = tr(`已保存到项目：${result.path}`, `Saved to project: ${result.path}`);
        const managedCatpart = id==='experimental-catpart' && ready?.catpartBundled===true;
        const verification = managedCatpart ? tr('未在 CATIA 中复核。','Not rechecked in CATIA. ') : '';
        const report = { historyWarning:result.historyWarning, managedCatpart, details:unavailable, drivers, roots, reach, receipt, name:result.name };
        const summary = scope + note + links + warning + verification;
        if (mode==='save') setMessage({ ...report, text:summary + saved, href });
        else {
          try { download(href,result.name); }
          catch (error) {
            if (id!=='experimental-catpart') throw error;
            setMessage({ ...report, text:summary + tr('下载未启动。','Download did not start. ') + saved, href, error:true });
            return;
          }
          setMessage({ ...report, text:summary + tr(`已发起下载 ${result.name}`, `Download started for ${result.name}`),
            ...(id==='experimental-catpart' && {href,projectCopy:result.path}) });
        }
      } else if (id === 'step' || id === 'glb' || id === 'stl' || id === 'obj') {
        const name = `${stemOf(id === 'step' && step ? step.name : asset.name)}.${id}`;
        const blob = id === 'step' ? await fetch(`api/projects/${projectId}/export-step?path=${encodeURIComponent(step?.path ?? asset.path)}`).then(async r => {
          if (!r.ok) throw new Error((await r.json()).error || tr('STEP 导出失败', 'STEP export failed'));
          return r.blob();
        }) : await viewport.current!.exportModel(id);
        if (mode === 'download') { downloadBlob(blob, name); setMessage({ text: tr(`已下载 ${name}`, `Downloaded ${name}`) }); }
        else { const saved = await api.saveExport(projectId, id, stemOf(name), blob); setMessage({ text: tr(`已保存到项目：${saved.path}`, `Saved to project: ${saved.path}`) }); }
      }
    } catch (e) {
      const recovery = id==='experimental-catpart' ? tr('可改用 STEP。','Try STEP.') : '';
      setMessage({ text: [(e as Error).message,recovery].join(' ').trim(), error: true });
    }
    finally { finish(); }
  }

  const ready = native instanceof Error ? null : native;
  const skeleton = skeletonChoice ?? ready?.referenceSkeleton;
  const isPart = (offer:NativeOffer) => !!stepPath && offer.provider==='coserve-catia' && offer.source && (offer.format ?? 'CATPart').toLowerCase()==='catpart';
  const parts = plugins?.offers.filter(offer=>isPart(offer) && offer.token) ?? [];
  const defaultPart = parts[0]?.id==='stock-prism' ? parts.find(o=>o.id==='history') : parts[0];
  const selected = actionId ? parts.find(offer=>offer.id===actionId) : defaultPart;
  const builtin = !!ready?.experimentalCatpart;
  const choice = pinned ?? preferred;
  const route = busy && job.route ? job.route : parts.length && (choice!=='builtin' || !builtin) ? 'local' : builtin ? 'builtin' : null;
  const pinRoute = () => { if (route) setPinned(route); };
  const routeName = (value:Route) => value==='local' ? tr('本机 CATIA','Local CATIA') : tr('内置写入','Built-in');
  const jobLabel = job.route==='local' && !parts.length ? tr('插件','Plugin') : job.route && routeName(job.route);
  const chooseRoute = (value:Route) => {
    setPinned(value);
    setPreferred(value);
    localStorage.setItem(routeKey,value);
  };
  const assembly = asset?.path === 'assembly.json';
  const extras = plugins?.offers.filter(o=>!isPart(o)) ?? [];
  const offerKey = (o:NativeOffer) => o.provider+':'+o.id;
  const actionable = (o:NativeOffer) => !o.source || !!(pluginSource && o.token);
  const [savedFormat] = useState(()=>localStorage.getItem(formatKey));
  const [activeFormat,setActiveFormat] = useState(()=>busy ? job.route ? 'CATPart' : busy.slice(0,busy.lastIndexOf(':')) : undefined);
  const restore = savedFormat==='CATPart' ? !!stepPath && !!route
    : savedFormat==='FCStd' ? ready?.freecad
    : savedFormat==='json' ? assembly && !!meshes.length
    : options.some(o=>o.id===savedFormat && o.enabled) || extras.some(o=>offerKey(o)===savedFormat && actionable(o));
  const fallback = options.find(o=>o.id==='step' && o.enabled) ?? options.find(o=>o.enabled && o.save);
  const format = activeFormat ?? (restore && savedFormat ? savedFormat : fallback?.id ?? 'original');
  const [more,setMore] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  useEffect(()=>{ if (more) saveButton.current?.focus(); },[more]);
  const part = format==='CATPart';
  const actual = job.timedFormat===format ? job.actual : undefined;
  const standard = options.find(o=>o.id===format);
  const offer = part ? (route==='local' ? selected : undefined) : extras.find(o=>offerKey(o)===format);
  const sheetCount = ready?.sheetCount ?? 0;
  const groupKey = part && step && route ? route==='local'
    ? timingGroup(step.size,selected?.id ?? '')
    : timingGroup(step.size,ready?.catpartKind ?? '',{bundled:ready?.catpartBundled,skeleton,multiple:sheetCount>1}) : undefined;
  const draftKey = offer ? offerKey(offer)+(offer.source ? ':'+offer.token : '') : '';
  const draft:ActionDraft = drafts[draftKey] ?? {fields:{},groups:{}};
  const update = (next:ActionDraft) => setDrafts({...drafts,[draftKey]:next});
  const groups = (offer?.groups ?? []).map(group=>({
    ...group, rows:draft.groups[group.name]?.slice(0,group.maxRows) ?? [{id:0,fields:{}}],
  }));
  const enabled = standard ? standard.enabled : format==='json' ? assembly && !!meshes.length
    : format==='FCStd' ? ready?.freecad : part && route==='builtin' ? builtin : !!offer && actionable(offer);
  const canSave = standard ? standard.save : format!=='json';
  const estimate = part && enabled && !busy ? estimateDuration(groupKey) : undefined;
  // Keep the displayed target stable from the first gesture through submission, even if probes finish mid-click.
  const pinTarget = () => {
    setActiveFormat(format);
    if (part) pinRoute();
  };
  const submit = (mode:Mode) => {
    if (!enabled || busy || submittingAction.current) return;
    pinTarget();
    if (part && route && builtin && parts.length) chooseRoute(route);
    setMore(false);
    if (standard) void run(standard.id,mode);
    else if (format==='json') exportAssemblyTree();
    else if (format==='FCStd') void run('FCStd',mode);
    else if (part && route==='builtin') {
      submittingAction.current = true;
      void run('experimental-catpart',mode).finally(()=>{ submittingAction.current=false; });
    }
    else if (offer) {
      const numbers = (fields:NativeField[], values:FieldDraft) =>
        Object.fromEntries(fields.map(field=>[field.name,Number(values[field.name] ?? field.initial)]));
      const values:NativeParameters = numbers(offer.fields ?? [],draft.fields);
      for (const group of groups) values[group.name] = group.rows.map(row=>numbers(group.fields,row.fields));
      void runAction(offer,mode,values);
    }
  };
  const inputs = (fields:NativeField[], values:FieldDraft, change:(next:FieldDraft)=>void) =>
    <div className="native-fields">{fields.map(field=>{
      const value = values[field.name] ?? field.initial;
      const updateValue = (next:string) => change({...values,[field.name]:next});
      return <label key={field.name}>{field.label}
        {field.choices ? <select required disabled={!!busy}
          value={field.choices.some(choice=>String(choice.value)===String(value)) ? value : ''}
          onChange={event=>updateValue(event.currentTarget.value)}>
          <option value="" disabled hidden>{tr('请选择','Select an option')}</option>
          {field.choices.map(choice=><option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select> : <input type="number" step="any" required value={value} disabled={!!busy}
          onInvalid={event=>event.currentTarget.setCustomValidity(tr('请输入有效数字','Enter a valid number'))}
          onInput={event=>event.currentTarget.setCustomValidity('')}
          onChange={event=>updateValue(event.currentTarget.value)}/>}
      </label>;
    })}</div>;
  const unavailable = native instanceof Error ? tr('内置写入检查失败','Built-in check failed')+' · '+native.message
    : ready?.catpartRefusal?.message || (
      ready?.unsupportedProfile ? tr('内置写入暂不支持这组轮廓拉伸','This profile extrusion is unsupported by the built-in writer')
      : ready?.catpartConfigured ? tr('内置写入不支持此模型','Model unsupported by built-in writer') : tr('内置写入未配置','Built-in writer not configured'));
  const reselect = actionId ? tr('请重新选择建模方式','Choose a modeling mode again') : tr('请选择建模方式','Choose a modeling mode');
  const showMethods = parts.some(o=>o.id==='stock-prism');
  const methods = part && route==='local' && parts.length>0 && <div className="export-local">
    <select aria-label={tr('建模方式','Modeling mode')} disabled={!!busy} value={selected?.id ?? ''} onChange={event=>setActionId(event.currentTarget.value)}>
      {!selected && <option value="" disabled>{reselect}</option>}
      {methodOptions(parts)}
    </select>
  </div>;
  const visibility = assembly && offer?.provider==='coserve-catia' && offer.fields?.find(field=>field.name==='includeHidden' && field.choices);
  const advancedFields = offer?.fields?.filter(field=>field!==visibility);
  const changeFields = (fields:FieldDraft)=>update({...draft,fields});
  const hint = offer?.hint?.trim() || (offer?.provider==='coserve-catia' ? partHint(offer.id) : undefined);
  const caution = offer?.caution?.trim();
  const scope = !part ? hint : route==='local' ? selected ? hint : parts.length && !showMethods ? reselect : undefined
    : route==='builtin' ? ready?.catpartKind==='surface'
      ? sheetCount>1 ? tr(`${sheetCount} 张独立曲面 · 静态`,`${sheetCount} separate sheets · static`)
        : tr('曲面仅保留导出时的形状','Static surface geometry')
      : ready?.catpartKind==='solid' && ready.catpartLinksWithheld
        ? tr('仅保留当前尺寸。要联动参数，请构建并发布。','Current dimensions only. Build and publish to link parameters.')
        : ready?.catpartBundled ? tr('基础实体','Basic solids') : tr('实验性 · 基础实体','Experimental · Basic solids')
    : plugins && native ? unavailable : tr('正在检查…','Checking…');
  const failure = part && native && !route ? plugins?.actionFailures?.find(f=>f.provider==='coserve-catia') : undefined;
  const reason = failure && plugins?.warnings[failure.warningIndex];
  const warnings = (plugins?.warnings ?? []).filter(warning=>warning!==reason && (!caution || warning.trim()!==caution));
  const fallbackNotice = part && preferred==='local' && route==='builtin' && plugins && !parts.length;
  const showBuiltinIssue = part && native && !builtin && route && (preferred==='builtin' || native instanceof Error);
  const showSkeleton = part && route==='builtin' && skeleton!==undefined;
  const builtinDetail = part && route==='builtin' && ready && (ready.catpartKind!=='surface'
    ? tr('支持竖直圆孔','Supports vertical round holes') : !ready.catpartBundled && tr('实验性写入','Experimental writer'));
  const settings = showSkeleton || builtinDetail || showBuiltinIssue || (part && native instanceof Error) || (!showMethods && methods)
    || offer?.detail || advancedFields?.length || groups.length || ((part || offer) && warnings.length);
  const labels = extras.map(o=>{
    const name = o.label.replace(/^CATIA · /,'').trim();
    return o.format?.toLowerCase()==='catproduct' && !/CATProduct/i.test(name) ? 'CATProduct · '+name : name;
  });
  const positionRoots=message?.drivers?.filter(d=>d.positionSites?.pairs.length);
  const hasPositions=message?.drivers?.some(d=>d.positionSites);
  return <div className="export-body" onKeyDown={event=>{
    if (more && event.key==='Escape') {
      event.stopPropagation();
      setMore(false);
      toggle.current?.focus();
    }
  }}>
    <form tabIndex={-1} onPointerDownCapture={pinTarget} onKeyDownCapture={pinTarget} onSubmit={event=>{
      event.preventDefault();
      // Keep Escape inside the popover when the focused control is disabled or removed.
      const form = event.currentTarget;
      if (format!=='original' && format!=='json' && form.contains(document.activeElement)) form.focus({preventScroll:true});
      submit((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value')==='save' ? 'save' : 'download');
    }} onInvalidCapture={()=>setMore(false)}>
      <label className="export-format">{tr('格式','Format')}
        <select value={format} disabled={!!busy} onChange={event=>{
          const value = event.currentTarget.value;
          setActiveFormat(value);
          localStorage.setItem(formatKey,value);
          setMore(false);
        }}>
          {options.map(o=><option key={o.id} value={o.id} disabled={!o.enabled}>{o.label}</option>)}
          {ready?.freecad && <option value="FCStd">FCStd</option>}
          {stepPath && <option value="CATPart">CATPart</option>}
          {assembly && <option value="json" disabled={!meshes.length}>{tr('组件与面 · JSON','Components and faces · JSON')}</option>}
          {extras.map((o,index)=>{
            const label = labels[index];
            const duplicate = labels.indexOf(label)!==labels.lastIndexOf(label) || options.some(option=>option.label===label) || label==='CATPart' || label==='FCStd';
            return <option key={offerKey(o)} value={offerKey(o)} disabled={!actionable(o)}>{label}{duplicate && ' · '+offerKey(o)}</option>;
          })}
        </select>
      </label>
      {standard?.reason && <small>{standard.reason}</small>}
      <div className="export-options" onFocusCapture={part ? pinRoute : undefined}
        onClickCapture={part ? pinRoute : undefined} onChangeCapture={part ? pinRoute : undefined}>
        {part && parts.length>0 &&
          <label className="export-routes">{tr('方式','Route')}
            <select disabled={!!busy} value={route ?? ''} onChange={event=>chooseRoute(event.currentTarget.value as Route)}>
              <option value="local">{routeName('local')}</option>
              <option value="builtin" disabled={!builtin}>{routeName('builtin')}{!native && '…'}</option>
            </select>
          </label>
        }
        {fallbackNotice &&
          <div className="export-notice">{tr('上次的方式暂不可用，当前为内置写入','Previous route unavailable. Using the built-in writer.')}</div>}
        {showMethods && methods}
        {visibility && inputs([visibility],draft.fields,changeFields)}
        {scope && <div className="export-scope">{part && route==='builtin' && !parts.length && !fallbackNotice && routeName('builtin')+' · '}{scope}</div>}
        {reason && reason!==scope && <small>{reason}</small>}
        {!!settings && <details className="export-settings" key={format} onInvalidCapture={event=>{event.currentTarget.open=true;}}>
          <summary>{warnings.length || showBuiltinIssue ? tr('选项与提示','Options and notices') : tr('选项','Options')}</summary>
          {!showMethods && methods}
          {showSkeleton && <label className="export-skeleton">
            <input type="checkbox" checked={skeleton} disabled={!!busy} onChange={event=>setSkeletonChoice(event.currentTarget.checked)}/>
            {tr('参考骨架（不驱动几何）','Reference skeleton (non-driving)')}</label>}
          {offer && <div className="native-action" key={draftKey}>
            {!!advancedFields?.length && inputs(advancedFields,draft.fields,changeFields)}
            {groups.map(({name,label,fields,maxRows,rows})=>{
              const setRows = (next:typeof rows) => update({...draft,groups:{...draft.groups,[name]:next}});
              return <div className="native-group" role="group" aria-label={label} key={name}>
                <div className="native-group-heading">
                  <strong>{label} ({rows.length}/{maxRows})</strong>
                  <button type="button" className="text-button" disabled={!!busy || rows.length>=maxRows}
                    aria-label={tr(`为${label}添加一行`,`Add row to ${label}`)}
                    onClick={()=>setRows([...rows,{id:rows[rows.length-1].id+1,fields:{}}])}>{tr('添加一行','Add row')}</button>
                </div>
                {rows.map((row,index)=><div key={row.id} className="native-group-row" role="group"
                  aria-label={tr(`${label}第 ${index+1} 行`,`${label} row ${index+1}`)}>
                  {inputs(fields,row.fields,next=>setRows(rows.map(r=>r===row ? {...r,fields:next} : r)))}
                  <button type="button" className="text-button" disabled={!!busy || rows.length===1}
                    aria-label={tr(`删除${label}第 ${index+1} 行`,`Remove ${label} row ${index+1}`)}
                    onClick={()=>setRows(rows.filter(r=>r!==row))}>{tr('删除','Remove')}</button>
                </div>)}
              </div>;
            })}
            {offer.detail && <p>{offer.detail}</p>}
          </div>}
          {showBuiltinIssue && <small>{unavailable}</small>}
          {builtinDetail && <small>{builtinDetail}</small>}
          {part && native instanceof Error && <div className="export-message error" role="alert">{tr('无法检查本机导出服务，请重新打开菜单。','Could not check local export services. Reopen the menu.')}</div>}
          {warnings.map((warning,index)=><small key={index}>{warning}</small>)}
        </details>}
        {!stepPath && !settings && !plugins?.offers.some(o=>o.source) && warnings.length>0 && <details className="export-info">
          <summary>{tr('插件不可用','Plugin unavailable')}</summary>
          {warnings.map((warning,index)=><small key={index}>{warning}</small>)}
        </details>}
        {caution && <div className="export-notice">{caution}</div>}
        {estimate!==undefined && <div className="export-estimate">{estimateLabel(estimate)}</div>}
        {busy && job.catiaStartedAt!==undefined && (message ? <small>{tr('正在另存副本','Saving a copy')}</small>
          : <CatiaProgress startedAt={job.catiaStartedAt} route={job.route} estimate={job.estimate}/> )}
      </div>
      <div className="export-actions" onBlur={event=>{if (!event.currentTarget.contains(event.relatedTarget)) setMore(false);}}
        onFocusCapture={part ? pinRoute : undefined}>
        <button type="submit" className="export-submit" disabled={!enabled || !!busy} onFocus={()=>setMore(false)}>
          {busy ? <span className="export-progress" role="status"><LoaderCircle className="spin" size={13}/>{jobLabel && jobLabel+' · '}{tr('正在导出…','Exporting…')}</span> : tr('导出到本地','Export locally')}
        </button>
        {canSave && <button ref={toggle} type="button" className="export-more" disabled={!enabled || !!busy} onFocus={pinTarget}
          aria-label={tr('更多导出操作','More export actions')} aria-expanded={more} onClick={()=>{pinTarget();setMore(!more);}}>
          <ChevronDown size={15}/>
        </button>}
        {more && canSave && <button ref={saveButton} type="submit" value="save" className="ui-menu-item export-save">{tr('保存到项目','Save to project')}</button>}
      </div>
    </form>
      {message && <div className={`export-message ${message.error ? 'error' : ''}`} role="status" tabIndex={0}>
        <div>{((part && jobLabel) || actual!==undefined) && <strong>{message.error && jobLabel ? tr('上次导出','Last export')+' · ' : ''}{jobLabel}
          {actual!==undefined && <>{jobLabel && ' · '}{tr(`写出用时 ${duration(actual)}`,`Export took ${duration(actual)}`)}</>}<br/></strong>}{message.text}</div>
        {message.historyWarning && <div>{message.historyWarning}</div>}
        {message.href && <a href={message.href} download={message.name} title={message.projectCopy}>
          {message.projectCopy ? tr('重新下载','Download again') : tr('下载', 'Download')}
        </a>}
        {(message.details || message.drivers || !!message.roots?.length || message.receipt) && <details className="export-mapping export-links">
          <summary>{[message.drivers ? tr('导出时用途','Parameter use at export') : message.roots?.length ? tr('参数位置','Parameter locations') : message.details ? tr('参数联动详情','Parameter links') : '',
            message.reach && tr('切削行程限制','Cutter reach limits')].filter(Boolean).join(' · ') || tr('导出回执','Export receipt')}</summary>
          {message.receipt && message.drivers && !message.managedCatpart && <small>{tr('未经 CATIA 实测','Not verified in CATIA')}</small>}
          {hasPositions && <small>{tr('仅所列位置参数联动。X/Y 表示位移在草图局部轴上的投影。','Only listed position inputs are linked. X/Y show motion projected onto local sketch axes.')}</small>}
          {message.roots?.map(([source,root])=><div key={source}>{source} → <strong>{root}</strong></div>)}
          {message.drivers?.map(driver=><DriverRow key={driver.name} {...driver}/>)}
          {message.details && <div>{message.details}</div>}
          {message.reach && <>
            <div>{tr('每次只改一个参数。CATIA 不会强制执行这些限制。','Change one parameter at a time. CATIA does not enforce these limits.')}</div>
            {message.reach.map(line=><div key={line}>{line}</div>)}
          </>}
          {message.receipt && <a href={message.receipt} download={message.name+'.json'}>{tr('完整回执 · JSON','Full receipt · JSON')}</a>}
        </details>}
        {!!message.seats?.length && <div className="export-mapping export-links"><details>
          <summary>{tr('沉孔配对','Counterbore pairs')} ({message.seats.length})</summary>
          {positionRoots?.length ? <small>{tr('用所列位置参数调整，移动后请检查同心度。','Use the listed position inputs. Check concentricity after moving.')}</small>
            : !message.manualSeats && <small>{tr('导入基体，两孔位置独立。移动后请检查同心度。','Imported base. Positions are independent. Check concentricity after moving either hole.')}</small>}
          {message.seats.map(({treeName,through,seatMate,floorDepthMm,entryOffsetMm,fixedDepthMm,depthDriver})=>
            <details key={treeName}>
              <summary>{through!.treeName} ↔ {treeName} · {tr('深','Depth ')}{mm(floorDepthMm)}</summary>
              {!!positionRoots?.length && <div>{tr('位置：','Position: ')}{positionRoots.filter(d=>d.positionSites?.pairs.includes(seatMate!)).map(d=>d.purpose).join(tr('、',', ')) || tr('未联动','Unlinked')}</div>}
              {depthDriver && <div>{tr('深度输入','Depth input')} {message.drivers?.find(d=>d.name===depthDriver.parameter)?.purpose ?? depthDriver.parameter} = {mm(depthDriver.value)}</div>}
              <div>{tr('起始偏移','Entry offset')} {mm(entryOffsetMm)} · {message.manualSeats ? tr('CATIA 孔限位','CATIA hole limit') : tr('CATIA 总行程','CATIA travel')} {mm(fixedDepthMm)}</div>
            </details>)}
        </details></div>}
        {!!message.blindBores?.length && <div className="export-mapping"><details>
          <summary>{tr('定位盲孔','Locate blind holes')} ({message.blindBores.length})</summary>
          <div>{tr('CATIA 切削行程 = 目标孔深 + 起始偏移。','CATIA cutting travel = target hole depth + entry offset.')}</div>
          <div>{tr('若孔口位置改变，请先重新测量起始偏移，再输入行程。','If the hole entry moves, remeasure the entry offset before entering the travel.')}</div>
          <div>{tr('以下为导出时的尺寸，修改后不会同步更新。','Dimensions at export only. Later edits are not reflected here.')}</div>
          <ul style={{maxHeight:'min(30vh, 14em)',overflowY:'auto'}}>
            {message.blindBores.map(({treeName,floorDepthMm,entryOffsetMm,fixedDepthMm})=><li key={treeName}>
              <strong>{treeName}</strong>
              <div>{tr('实际孔深','Physical depth')} {mm(floorDepthMm)} · {tr('起始偏移','Entry offset')} {mm(entryOffsetMm)}</div>
              <div>{tr('CATIA 总行程','CATIA travel')} {mm(fixedDepthMm)}</div>
            </li>)}
          </ul>
        </details></div>}
        {message.localBoreGroups && <div className="export-mapping"><details>
          <summary>{tr('定位局部孔段','Locate local bore segments')}</summary>
          {message.localBoreGroups.map(({file,paths,holes})=><div key={file}>
            <strong>{file}</strong>
            <div>{tr('孔特征：','Holes: ')}{holes.join(tr('、',', '))}</div>
            <ul>{paths.map(path=><li key={path}>{path}</li>)}</ul>
          </div>)}
        </details></div>}
        {message.parameterGroups && <div className="export-mapping"><details>
          <summary>{message.parameterGroups.some(g=>g.blindHoles)
            ? tr('定位装配编辑项','Locate assembly edits') : tr('定位装配参数','Locate assembly parameters')}</summary>
          {message.parameterGroups.filter(g=>g.parameters.length).length>1 && <p>{tr('不同 CATPart 中的同名参数相互独立。','Parameters with the same name in different CATParts are independent.')}</p>}
          {message.parameterGroups.some(g=>g.parameters.length>0) && <p>{tr('设计参数 → CATIA 参数','Design parameter → CATIA parameter')}</p>}
          {message.parameterGroups.map(({file,paths,method,parameters,surfaceEdit,unboundParameters,blindHoles})=>{
            const rebuild = surfaceEdit==='plugin-rebuild' || method==='control-net' || method==='rebuild-net';
            const scope = rebuild ? tr('修改控制网后，需用插件重建曲面。','After editing the control net, rebuild the surface with the plugin.') : frameRoute(method);
            return <div key={file}>
            <strong>{file}</strong>
            {scope && <div>{scope}</div>}
            {blindHoles && <div>{tr('可手调孔深的盲孔：','Blind holes with manually editable depth: ')}{blindHoles.join(tr('、',', '))}</div>}
            {parameters.length>0 && <ul>{parameters.map(({name,root})=><li key={root}>{name} → {root}</li>)}</ul>}
            {unboundParameters && <div>{tr('未联动：','Unlinked: ')}{unboundParameters.join(tr('、',', '))}</div>}
            <div>{paths.length > 1
              ? rebuild || (!parameters.length && !blindHoles)
                ? tr(`这 ${paths.length} 个实例引用同一个零件定义。`,`These ${paths.length} instances reference the same part definition.`)
                : tr(`这 ${paths.length} 个实例共用该零件，修改零件会同时影响它们。`,`These ${paths.length} instances share this part. Editing the part affects all of them.`)
              : tr('零件实例','Part instances')}</div>
            <ul>{paths.map(path=><li key={path}>{path}</li>)}</ul>
          </div>})}
        </details></div>}
        {message.mapping && <div className="export-mapping">
          {!message.href && <div>{message.mapping.isReceipt
            ? tr('导出回执保留在项目中。','The export receipt stays in the project.')
            : tr('特征映射保留在项目中。','The feature map stays in the project.')}</div>}
          <a href={message.mapping.href} download={message.mapping.name}>{message.mapping.isReceipt
            ? tr('下载导出回执（JSON）','Download export receipt (JSON)')
            : tr('下载特征映射（JSON）','Download feature map (JSON)')}</a>
          {!!message.mapping.missing?.length && <div className="export-frame-warning">
            {tr('以下工作平面未生成参考骨架：','Workplanes without reference frames: ')}{message.mapping.missing.join(tr('、',', '))}
          </div>}
          {!!message.mapping.partial.length && <div className="export-frame-warning">
            {tr('以下工作平面的部分实例未生成参考骨架：','Some placements lack reference frames: ')}{message.mapping.partial.join(tr('、',', '))}
          </div>}
          {!!message.mapping.frames?.length && <details className="export-frames">
            <summary>{tr('定位参考骨架','Locate reference frames')}</summary>
            <div>{tr('骨架仅供参考，修改骨架不会驱动实体。','For reference only. Editing a frame does not drive the solid.')}</div>
            {message.mapping.frames.map(({prefix,groupName,dimensions,originRoots})=>{
              const roots = new Map(Object.values(originRoots ?? {}).flat().map(({root,name})=>[root,name]));
              return <div key={prefix} className="export-frame">
                <strong>{groupName}</strong>
                {dimensions && <div>{[dimensions.width,dimensions.depth,dimensions.height].join(' · ')}</div>}
                {!!roots.size && <div>{tr('原点参数：','Origin parameters: ')}
                  {[...roots].map(([root,name])=>name===root ? root : `${name} → ${root}`).join(tr('、',', '))}
                </div>}
              </div>;
            })}
          </details>}
          {!!message.mapping.groups.length && <details>
            <summary>{tr('重复特征的 CATIA 树名称','Repeated features in the CATIA tree')}</summary>
            {message.mapping.groups.map(names=><ul key={names[0]}>{names.map(name=><li key={name}>{name}</li>)}</ul>)}
          </details>}
        </div>}
      </div>}
    </div>;
}
