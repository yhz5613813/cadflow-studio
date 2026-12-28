import { createHash } from 'node:crypto';
import { promises as fs, type Dirent } from 'node:fs';
import path from 'node:path';
import { tr } from '../shared/i18n.js';
import { isNativeBoundaryVerification, isNativeSamplingTolerance, type NativeBoundaryVerification, type NativeSamplingTolerance } from '../shared/types.js';
import { indexHistoryConsumers, indexHistoryDrivers, type NativeDimensionTarget } from '../shared/native-history.js';
import { HttpError, jsonRead, jsonWrite, safePath, type Store } from './storage.js';
import { hasParameterMapping, referenceWeightInputs, verifiedReferenceInputs, type DesignRecord } from '../shared/design-record.js';
import type { NativeBore, NativeHistoryFeature, NativeParameterLinks, NativeReferenceFrame, NativeSurfacePoints, NativeSurfaceUse, NativeWorkplane } from './native-plugins.js';

const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const registry = (store: Store, id: string) =>
  path.relative(store.projectsDir,path.join(store.projectRoot(id),'native-receipts'));
type Proof = {receipt:string; part:string; relative?:string; revision?:string};
const hashPattern = /^[a-f0-9]{64}$/;

/**
 * Reserve the private record before making the export pair visible. A later workspace snapshot cannot establish authorship.
 * @param store Local Studio store.
 * @param id Selected part's project ID.
 * @param relative Exact receipt path within that part.
 * @param json Serialized host receipt.
 * @param part Bytes returned by the provider.
 * @param pending Staged directory containing those two files.
 * @param folder Final export directory.
 * @returns Resolves when the pair is visible.
 */
export async function publishNativeReceipt(store: Store, id: string, relative: string, json: string, part: Buffer,
  pending: string, folder: string) {
  const {revision} = JSON.parse(json) as Receipt;
  if (!receiptPattern.test(relative) || typeof revision !== 'string' || !revision)
    throw new HttpError(409,'invalid_export_record');
  const directory = registry(store,id);
  await fs.mkdir(await safePath(store.projectsDir,directory,false),{recursive:true});
  const key = path.join(directory,digest(relative));
  const slot = await safePath(store.projectsDir,key,false);
  try {
    await fs.mkdir(slot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new HttpError(409,tr('该导出路径已使用，请重新导出。','Export path already reserved. Retry the export.'));
    throw error;
  }
  try {
    const proof = await safePath(store.projectsDir,path.join(key,'proof.json'),false);
    await jsonWrite(proof,{receipt:digest(json), part:digest(part), relative, revision});
    await fs.rename(pending,folder);
  } catch (error) {
    await fs.rm(slot,{recursive:true,force:true});
    throw error;
  }
}

type WriterEvidence=Awaited<ReturnType<typeof import('./experimental-catpart.js').experimentalCatpart>>;
type Receipt = {
  version: number; provider?: string; action?: string; file: string; revision?: string; source: string; sourceSha256: string;
  writer?:string; catpartKind?:string; catiaVerified?:boolean;
  samplingTolerance?:NativeSamplingTolerance; boundaryVerification?:NativeBoundaryVerification;
  sheetKind?:string; editScope?:string; liveGeometry?:boolean; linkage?:string; referenceSkeleton?:boolean;
  referenceGrid?:WriterEvidence['referenceGrid'];
  referenceLinks?:WriterEvidence['referenceLinks'];
  referenceWeightUses?:WriterEvidence['referenceWeightUses'];
  referenceUnlinked?:string[];
  method?:string;
  historyFeatures?: NativeHistoryFeature[]; reconstructedBores?: NativeBore[]; parameterLinks?: NativeParameterLinks;
  surfaceUses?: NativeSurfaceUse[]; surfacePoints?: NativeSurfacePoints[];
  referenceFrames?:NativeReferenceFrame[];
  unrepresentedWorkplanes?:NativeWorkplane[];
};

function boreWalls({wallCount,boreKind,localSegment,boreSource,diameterDriver}:NativeBore) {
  return boreKind==='through' && !localSegment && boreSource && boreSource.cut.id===diameterDriver?.featureId &&
    wallCount!==undefined && Number.isSafeInteger(wallCount) && wallCount>=2 ? {wallCount} : {};
}

// Only the provider's reciprocal pair identifies the other Hole, even in filtered results.
function seatInfo(bores:NativeBore[], index:number) {
  const {seatRole,seatMate}=bores[index];
  if ((seatRole!=='through' && seatRole!=='recess') || !seatMate || !Number.isSafeInteger(seatMate)) return;
  const mate=bores[seatMate-1];
  if (mate?.seatMate!==index+1 || mate.seatRole!==(seatRole==='through' ? 'recess' : 'through')) return;
  const [through,recess]=seatRole==='through' ? [bores[index],mate] : [mate,bores[index]];
  if (through.boreKind==='blind' || (recess.boreKind!==undefined && recess.boreKind!=='blind')) return;
  return {boreStep:index+1,seatRole,seatMate,seatMateTreeName:mate.treeName,seatMatePositionSketch:mate.positionSketch};
}

type PositionInput = {name:string;root:string;axes:('x'|'y')[];pairCount:number;standaloneCount?:number};
type PositionInfo = {positionDriver?:NativeBore['positionDriver'];positionInputs:PositionInput[]};

// Whole export, before selection or paging. Manual counts describe measured
// dimensions without recorded drivers, never the editability of the saved part.
function seatScope(bores:NativeBore[], seats:ReturnType<typeof seatInfo>[], positions:Map<number,PositionInfo>, manualBores:number) {
  const recesses=seats.flatMap((seat,i)=>seat?.seatRole==='recess' ? [i] : []);
  if (!recesses.length) return;
  function measured(value:number, driver:NativeBore['diameterDriver']) {
    return Number.isFinite(value) && value>0 && (driver===undefined ||
      (typeof driver?.parameter==='string' && driver.parameter.trim() && Number.isFinite(driver.value) &&
       Number.isFinite(driver.scale) && driver.scale!==0 && Number.isFinite(driver.offset) &&
       Math.abs(driver.value*driver.scale+driver.offset-value)<=1e-6));
  }
  const measuredDiameters=bores.every(b=>measured(b.diameterMm,b.diameterDriver));
  const measuredDepths=recesses.every(i=>{
    const {floorDepthMm,entryOffsetMm,fixedDepthMm,depthDriver}=bores[i];
    return typeof floorDepthMm==='number' && floorDepthMm>0 && typeof entryOffsetMm==='number' && entryOffsetMm>=0 &&
      measured(fixedDepthMm,depthDriver) && Math.abs(floorDepthMm+entryOffsetMm-fixedDepthMm)<=1e-6 &&
      (depthDriver===undefined || Math.abs(depthDriver.depth-fixedDepthMm)<=1e-6);
  });
  return {
    ...(measuredDiameters && {manualDiameterCount:manualBores}),
    ...(measuredDepths && {manualRecessDepthCount:recesses.filter(i=>bores[i].depthDriver===undefined).length}),
    pairedSitesWithPositionInputs:recesses.filter(i=>positions.has(i) && positions.has(seats[i]!.seatMate-1)).length,
    pairedSiteCount:recesses.length,
  };
}

// Compare part-space motion within each seat only. Other sites may use
// different projections and scales of the same source parameter.
function borePositions(bores:NativeBore[], seats:ReturnType<typeof seatInfo>[], links:NativeParameterLinks|undefined,
  parameters?:DesignRecord['parameters']) {
  const rows=new Map<number,PositionInfo>();
  const rejected=new Set<string>();
  if (!links || !bores.some(b=>b.positionDriver)) return {rows,rejected};
  const counts=new Map<string,{pairCount:number;standaloneCount:number}>();
  const declared=new Map(parameters?.map(p=>[p.name,p]));
  const lengths=new Map([['mm',1],['cm',10],['m',1000],['in',25.4],['ft',304.8]]);
  const values=new Map<string,number>();
  const occurrences=new Map<string,number>();
  const claimed=new Set(bores.map(b=>b.seatMate));
  for (const {boreSource} of bores) {
    if (!boreSource?.cut) continue;
    const key=JSON.stringify([boreSource.cut.id,boreSource.toolOrdinal]);
    occurrences.set(key,(occurrences.get(key) ?? 0)+1);
  }
  const roots=new Map<string,string>();
  const owners=new Map<string,string>();
  for (const {name,root} of links.linked) {
    if (typeof root!=='string' || !root.trim() || roots.has(name) || links.unbound.includes(name)) rejected.add(name);
    const owner=owners.get(root);
    if (owner!==undefined) {
      rejected.add(owner);
      rejected.add(name);
    }
    owners.set(root,name);
    roots.set(name,root);
  }
  function member(b:NativeBore,index:number) {
    const {positionDriver:driver,boreSource:source,sketchInPart:frame,sketchCenterMm:center}=b;
    if (!driver || typeof driver!=='object' || !source?.cut || typeof source.cutter?.id!=='string' || !source.cutter.id.trim() ||
        Object.keys(driver).some(key=>!['featureId','toolOrdinal','standalone','x','y'].includes(key)) ||
        typeof driver.featureId!=='string' || !driver.featureId.trim() || driver.featureId!==source.cut.id ||
        driver.toolOrdinal!==source.toolOrdinal || (driver.toolOrdinal!==undefined &&
          (!Number.isSafeInteger(driver.toolOrdinal) || driver.toolOrdinal<1)) ||
        [b.diameterDriver,b.depthDriver].some(d=>d && (d.featureId!==driver.featureId || d.toolOrdinal!==driver.toolOrdinal)) ||
        !Array.isArray(frame?.originMm) || frame.originMm.length!==3 || !frame.originMm.every(Number.isFinite) ||
        !Array.isArray(center) || center.length!==2 || !center.every(n=>Number.isFinite(n) && n>0)) return;
    if (occurrences.get(JSON.stringify([driver.featureId,driver.toolOrdinal]))!==1) return;
    if (seats[index]) {
      if ('standalone' in driver) return;
    } else {
      if (driver.standalone!==true || b.seatRole!==undefined || b.seatMate!==undefined ||
          claimed.has(index+1) || b.localSegment!==undefined || b.wallCount!==undefined ||
          (b.boreKind!=='through' && b.boreKind!=='blind') || !b.treeName?.trim() || !b.positionSketch?.trim()) return;
      const {floorDepthMm,entryOffsetMm,fixedDepthMm}=b;
      if (b.boreKind==='blind' && !(typeof floorDepthMm==='number' && floorDepthMm>0 &&
          typeof entryOffsetMm==='number' && entryOffsetMm>=0 && Number.isFinite(fixedDepthMm) &&
          Math.abs(floorDepthMm+entryOffsetMm-fixedDepthMm)<=1e-6)) return;
    }
    const motions=new Map<string,{input:PositionInput;vector:number[]}>();
    for (const [i,axis] of (['x','y'] as const).entries()) {
      const basis=frame[axis], binding=driver[axis];
      if (!Array.isArray(basis) || basis.length!==3 || !basis.every(Number.isFinite) ||
          Math.abs(Math.hypot(...basis)-1)>1e-8) return;
      if (binding===undefined) continue;
      if (!binding || typeof binding!=='object' || (binding.terms===undefined &&
          Object.keys(binding).some(k=>!['name','unit','value','scale','offset_mm'].includes(k)))) return;
      const terms=binding.terms===undefined ? [binding] : binding.terms;
      let coordinate=binding.offset_mm===undefined ? 0 : binding.offset_mm;
      if (!Number.isFinite(coordinate) || !Array.isArray(terms) ||
          (binding.terms!==undefined && (terms.length<2 || binding.offset_mm===undefined || Object.keys(binding).length!==2))) return;
      for (const term of terms) {
        if (!term || typeof term.name!=='string' || !term.name.trim() || term.unit!=='mm' ||
            !Number.isFinite(term.value) || !Number.isFinite(term.scale) || !term.scale ||
            (binding.terms && Object.keys(term).length!==4)) return;
        const {name,value,scale}=term, root=roots.get(name), p=declared.get(name);
        if (!root || (values.has(name) && values.get(name)!==value) || (parameters && (!p ||
            lengths.get(p.unit ?? 'mm')!==(p.unit_scale ?? 1) || Math.abs(p.value*(p.unit_scale ?? 1)-value)>1e-6))) return;
        values.set(name,value);
        const motion=motions.get(name) ?? {input:{name,root,axes:[],pairCount:0},vector:[0,0,0]};
        if (motion.input.axes.includes(axis)) return;
        motion.input.axes.push(axis);
        for (let j=0;j<3;j++) motion.vector[j]+=basis[j]*scale;
        motions.set(name,motion);
        coordinate+=value*scale;
      }
      if (!(Math.abs(coordinate-center[i])<=1e-6)) return;
    }
    if (!motions.size || Math.abs(frame.x.reduce((dot,x,j)=>dot+x*frame.y[j],0))>1e-8) return;
    for (const {vector} of motions.values()) {
      const magnitude=Math.hypot(...vector);
      if (!Number.isFinite(magnitude) || !magnitude) return;
    }
    return {motions,info:{positionDriver:driver,positionInputs:Array.from(motions.values(),m=>m.input)}};
  }
  const members=bores.map(member);
  for (const [i,b] of bores.entries()) {
    if (!b.positionDriver) continue;
    const current=members[i], seat=seats[i], mate=seat && members[seat.seatMate-1];
    if (!current || (seat && (!mate || current.motions.size!==mate.motions.size ||
        !Array.from(current.motions).every(([name,{vector}])=>{
          const other=mate.motions.get(name);
          const magnitude=Math.hypot(...vector);
          return other &&
            vector.every((v,j)=>Math.abs(v-other.vector[j])<=1e-10*magnitude);
        })))) {
      for (const binding of [b.positionDriver.x,b.positionDriver.y]) {
        if (!binding) continue;
        if (binding.name) rejected.add(binding.name);
        if (Array.isArray(binding.terms)) for (const term of binding.terms) if (term?.name) rejected.add(term.name);
      }
      continue;
    }
    rows.set(i,current.info);
  }
  for (const [i,row] of rows) {
    const positionInputs=row.positionInputs.filter(input=>!rejected.has(input.name));
    if (!positionInputs.length) {
      rows.delete(i);
      continue;
    }
    // Keep independently witnessed axes, never present a truncated formula.
    if (positionInputs.length!==row.positionInputs.length) rows.set(i,{positionInputs});
    if (seats[i]?.seatRole==='recess') continue;
    for (const {name} of positionInputs) {
      const count=counts.get(name) ?? {pairCount:0,standaloneCount:0};
      if (seats[i]) count.pairCount++;
      else count.standaloneCount++;
      counts.set(name,count);
    }
  }
  for (const {positionInputs} of rows.values()) for (const input of positionInputs) {
    const {pairCount,standaloneCount}=counts.get(input.name)!;
    input.pairCount=pairCount;
    if (standaloneCount) input.standaloneCount=standaloneCount;
  }
  return {rows,rejected};
}

function surfaceMode(method?:string) {
  switch (method) {
    case 'control-net': case 'rebuild-net': return {role:'rebuild-control',update:'plugin_rebuild_required'};
    case 'surface-native': return {role:'native-control',update:'native_surface_at_export'};
    case 'surface-driven': return {role:'motion-reference',update:'imported_surface_transform_at_export'};
    case 'surface-regions': return {role:'motion-reference',update:'imported_region_transforms_at_export'};
  }
}

/** The plugin proves the geometry. Its navigation data must match this export's
 * source graph and reported roots, including every occurrence of a reused face. */
export function checkSurfaceUses(uses:NativeSurfaceUse[], method:string, links:NativeParameterLinks|undefined,
  design?:DesignRecord, inventory?:NativeSurfacePoints[], action?:string) {
  function requireMatch(ok:unknown): asserts ok {
    if (!ok) throw new HttpError(502,tr('控制点与导出记录不一致。','Control points do not match the export record.'));
  }
  const mode=surfaceMode(method);
  requireMatch(mode && Array.isArray(uses));
  const pointsByPatch=new Map<number,Set<string>>();
  const dependent=new Set<string>();
  type RootCounts=Map<string,number>;
  const conflicts=new Map<string,Map<string,RootCounts>>();
  const participants=new Map<string,number>();
  let conflictCount=0;
  const validName=(id:string)=>typeof id==='string' && !!id.trim() && id.length<=256;
  let hasTangents=false;
  if (inventory!==undefined) {
    requireMatch(Array.isArray(inventory) && inventory.length>0);
    for (const [index,p] of inventory.entries()) {
      requireMatch(p?.patch===index+1 && Array.isArray(p.points) && p.points.length && p.points.every(validName)
        && Array.isArray(p.dependent) && (!p.dependent.length || mode.role!=='motion-reference'));
      const ids=new Set(p.points);
      requireMatch(ids.size===p.points.length);
      pointsByPatch.set(p.patch,ids);
      if (p.knotPoles!==undefined) {
        requireMatch(method==='surface-native' && inventory.length===1 && uses.length===1 &&
          Array.isArray(p.knotPoles) && p.knotPoles.length && p.tangentPoles===undefined &&
          p.tangentPath===undefined && p.seamConflicts===undefined);
      }
      if (p.seamConflicts!==undefined) {
        requireMatch(mode.role==='rebuild-control' && uses.length && Array.isArray(p.seamConflicts) && p.seamConflicts.length);
      }
      if (p.tangentPoles!==undefined) {
        requireMatch(mode.role!=='motion-reference' && uses.length && Array.isArray(p.tangentPoles) && p.tangentPoles.length);
        hasTangents=true;
      }
      for (const id of p.dependent) {
        requireMatch(ids.has(id));
        dependent.add(id);
      }
    }
  }
  if (mode.role==='rebuild-control' && dependent.size) requireMatch(hasTangents);
  if (!hasTangents) requireMatch(!inventory?.some(p=>p.tangentPath!==undefined));
  if (!uses.length) {
    requireMatch(inventory && !links?.linked.length);
    return;
  }
  requireMatch(design && links);
  const nodes=new Map(design.nodes.map(n=>[n.id,n]));
  // Reused surfaces count once per path, including instanced placements.
  const occurrences=new Map<string,number>();
  for (const n of design.nodes) {
    const leaf=['bezier_surface','make_bezier_surface_rface','make_bspline_surface_rface'].includes(n.op);
    occurrences.set(n.id,leaf ? 1 : n.inputs.reduce((sum,id)=>sum+occurrences.get(id)!,0));
  }
  const patchCount=occurrences.get(design.root)!;
  requireMatch(!inventory || inventory.length===patchCount);
  const names=new Set(design.parameters.map(p=>p.name));
  if (inventory?.some(p=>p.seamConflicts)) {
    requireMatch(!hasTangents);
    // Only the provider can prove incompatible formulas. Check their scope against
    // the entire inventory, including patches with no surviving formula targets.
    const unbound=new Set(links.unbound);
    requireMatch(links.linked.length && links.linked.every(d=>d.root.startsWith('Net_') && !unbound.has(d.name))
      && !design.nodes.some(n=>Object.keys(n.parameter_refs).some(key=>key.startsWith('weights.'))));
    const first=new Map<string,number>();
    for (const {patch,points} of inventory) for (const point of points) {
      if (!first.has(point)) first.set(point,patch);
      participants.set(point,(participants.get(point) ?? 0)+1);
    }
    for (const {patch,seamConflicts} of inventory) for (const row of seamConflicts ?? []) {
      requireMatch(row && Object.keys(row).length===3 && first.get(row.point)===patch && (participants.get(row.point) ?? 0)>=2
        && (row.axis==='X'||row.axis==='Y'||row.axis==='Z')
        && Array.isArray(row.parameters) && row.parameters.length && new Set(row.parameters).size===row.parameters.length
        && row.parameters.every(name=>names.has(name) && unbound.has(name)));
      const axes=conflicts.get(row.point) ?? new Map<string,RootCounts>();
      requireMatch(!axes.has(row.axis));
      axes.set(row.axis,new Map());
      conflicts.set(row.point,axes);
      conflictCount++;
    }
  }
  const roots=new Map(links.linked.map(d=>[d.root,d.name]));
  const missing=new Set(roots.keys());
  // All parent-child edges are verified below. Two paths can diverge only
  // at a branch, so shared placements need not be rescanned for every pole.
  const patchPaths=new Map<number,{child:string;sew:boolean}[]>();
  const paths=new Set<string>();
  const registerPath=(patch:number,path:string[])=>{
    requireMatch(!patchPaths.has(patch) && Array.isArray(path) && path[0]===design.root);
    const pathKey=JSON.stringify(path);
    requireMatch(!paths.has(pathKey));
    paths.add(pathKey);
    const branches:{child:string;sew:boolean}[]=[];
    patchPaths.set(patch,branches);
    let node=nodes.get(design.root)!;
    for (const id of path.slice(1)) {
      requireMatch(node.inputs.includes(id));
      if (node.inputs.length>1) branches.push({child:id,sew:node.op==='sew' || node.op==='sew_faces_rshell'});
      node=nodes.get(id)!;
    }
    if (node.op==='make_bspline_surface_rface') return 'BSpline';
    requireMatch(node.op==='bezier_surface' || node.op==='make_bezier_surface_rface');
    return 'Bezier';
  };
  requireMatch(roots.size===links.linked.length);
  for (const use of uses) {
    requireMatch(use?.role===mode.role && Number.isSafeInteger(use.patch) && use.patch>0 && use.patch<=patchCount
      && Array.isArray(use.drivers) && use.drivers.length);
    requireMatch(registerPath(use.patch,use.path)===use.kind);
    const seen=new Set<string>();
    const slots=new Set<string>();
    for (const driver of use.drivers) {
      requireMatch(driver && names.has(driver.name) && roots.get(driver.root)===driver.name && !seen.has(driver.root)
        && Array.isArray(driver.targets) && driver.targets.length);
      seen.add(driver.root);
      missing.delete(driver.root);
      const points=new Set<string>();
      for (const target of driver.targets) {
        requireMatch(validName(target?.point) && Array.isArray(target.axes)
          && (!inventory || pointsByPatch.get(use.patch)?.has(target.point)));
        if (target.axes.length) {
          requireMatch(driver.root.startsWith('Net_') && target.weightScale===undefined && target.slot===undefined
            && !dependent.has(target.point) && !points.has(target.point) && target.axes.every(axis=>axis==='X'||axis==='Y'||axis==='Z')
            && new Set(target.axes).size===target.axes.length);
          const axes=conflicts.get(target.point);
          if (axes) for (const axis of target.axes) {
            const counts=axes.get(axis);
            if (counts) counts.set(driver.root,(counts.get(driver.root) ?? 0)+1);
          }
          points.add(target.point);
        } else {
          const {weightScale,slot}=target;
          requireMatch(!hasTangents && use.role==='rebuild-control' && driver.root.startsWith('Weight_') && typeof weightScale==='number' && Number.isFinite(weightScale)
            && weightScale>0 && Array.isArray(slot) && slot.length===2 && slot.every(i=>Number.isSafeInteger(i) && i>0)
            && !slots.has(slot.join(',')));
          slots.add(slot.join(','));
        }
      }
    }
  }
  requireMatch(missing.size===0);
  const owner=inventory?.[0];
  if (owner?.knotPoles) {
    const use=uses[0], linked=new Set(roots.values()), referenced=new Set<string>();
    requireMatch(use.kind==='BSpline' && linked.size===roots.size && links.unbound.every(name=>!linked.has(name)));
    for (const id of use.path) {
      const node=nodes.get(id)!;
      requireMatch(!node.untraced_parameters?.length && (id===use.path.at(-1) ||
        (node.inputs.length===1 && ['make_translate_rshape','make_rotate_rshape','make_mirror_rshape','sew_faces_rshell'].includes(node.op))));
      for (const [key,refs] of Object.entries(node.parameter_refs)) {
        requireMatch(!key.startsWith('weights.') && hasParameterMapping(node,key) && refs.length && refs.every(name=>linked.has(name)));
        for (const name of refs) referenced.add(name);
      }
    }
    requireMatch(referenced.size===linked.size);
    const p=nodes.get(use.path.at(-1)!)!.params;
    const axis=p.u_degree===1 ? 'v' : 'u', ruling=axis==='u' ? 'v' : 'u';
    const degree=p[axis+'_degree'], mults=p[axis+'_mults'], linear=p[ruling+'_knots'];
    const quadratic=degree===2;
    requireMatch(p.uv_outer==null && p.uv_holes==null && typeof degree==='number' && degree>=2 &&
      p[ruling+'_degree']===1 && Array.isArray(linear) && (quadratic ? linear.length>=2 : linear.length===2) &&
      Array.isArray(mults) && (action===undefined || action===(quadratic ? 'surface-native' : 'conic-blend')));
    const breaks=mults.slice(1,-1);
    requireMatch(breaks.every(m=>m===degree || m===degree-1));
    const width=2*(mults.length-1)+1, sections=linear.length;
    const count=sections*breaks.filter(m=>m===degree-1).length;
    requireMatch(owner.points.length===sections*width && owner.dependent.length===count && dependent.size===count &&
      owner.knotPoles.length===count);
    const rows=new Map<string,typeof owner.knotPoles[number]>();
    for (const row of owner.knotPoles) {
      requireMatch(row && Object.keys(row).length===4 && dependent.has(row.point) && !rows.has(row.point) &&
        Number.isFinite(row.ratio) && row.ratio>0 && row.ratio<1);
      rows.set(row.point,row);
    }
    // A polynomial profile uses the same knot fraction across all sections.
    // Rational fractions depend on the emitted weights verified by the provider.
    const polynomial=p.weights==null || (Array.isArray(p.weights) && new Set(p.weights.flat()).size===1);
    // STEP can swap or reverse the authored axes. One orientation must explain
    // the entire grid.
    const matches=(stride:number,reverse:boolean)=>breaks.every((m,i)=>{
      if (m===degree) return true;
      const slot=2*(reverse ? breaks.length-i : i+1)*stride;
      let forward:number|undefined, backward:number|undefined;
      for (let section=0;section<sections;section++) {
        const index=slot+section*(stride===1 ? width : 1);
        const row=rows.get(owner.points[index]);
        if (!row) return false;
        const before=owner.points[index-stride], after=owner.points[index+stride];
        if (row.left===before && row.right===after) {
          forward ??= row.ratio;
          if (polynomial && row.ratio!==forward) return false;
        } else if (quadratic && row.left===after && row.right===before) {
          backward ??= row.ratio;
          if (polynomial && row.ratio!==backward) return false;
        } else return false;
      }
      // The quadratic writer can swap individual support pairs. Complement
      // only in the writer's direction, since 1-(1-t) need not equal t.
      return !polynomial || forward===undefined || backward===undefined || backward===1-forward;
    });
    requireMatch([1,sections].some(stride=>matches(stride,false) || matches(stride,true)));
  }
  if (inventory && hasTangents) {
    const unbound=new Set(links.unbound);
    const linked=new Set(roots.values());
    requireMatch(linked.size===links.linked.length && links.linked.every(d=>!unbound.has(d.name)));
    for (const n of design.nodes) {
      requireMatch(!n.untraced_parameters?.length);
      for (const [key,refs] of Object.entries(n.parameter_refs))
        requireMatch(!key.startsWith('weights.') && refs.every(name=>linked.has(name)));
    }
    const unusedPaths=new Set<number>();
    const containing=new Map<string,NativeSurfacePoints[]>();
    for (const p of inventory) {
      requireMatch(new Set(p.dependent).size===p.dependent.length);
      if (p.tangentPath!==undefined) {
        registerPath(p.patch,p.tangentPath);
        unusedPaths.add(p.patch);
      }
      for (const id of p.points) {
        const list=containing.get(id) ?? [];
        list.push(p);
        containing.set(id,list);
      }
    }
    const reported=new Set<string>();
    for (const owner of inventory) for (const row of owner.tangentPoles ?? []) {
      requireMatch(row && Object.keys(row).length===4 && Number.isFinite(row.ratio) && row.ratio>0 && row.ratio<1);
      const {point,left,right}=row;
      const sides=containing.get(point);
      requireMatch(sides && sides[0]===owner && !reported.has(point) && left!==right &&
        !dependent.has(left) && !dependent.has(right) && sides.every(p=>p.dependent.includes(point)));
      reported.add(point);
      // A transverse face can share both the endpoint and one support.
      // Only registered occurrences on opposite branches of a sew form a pair.
      const candidates=(source:string,other:string)=>sides.filter(({patch})=>{
        const ids=pointsByPatch.get(patch)!;
        return patchPaths.has(patch) && ids.has(source) && !ids.has(other);
      });
      const leftSides=candidates(left,right), rightSides=candidates(right,left);
      let paired=false;
      for (const a of leftSides) for (const b of rightSides) {
        const path=patchPaths.get(a.patch)!, opposite=patchPaths.get(b.patch)!;
        const split=path.findIndex(({child},i)=>child!==opposite[i]?.child);
        if (split<0 || !opposite[split] || !path[split].sew || !opposite[split].sew) continue;
        paired=true;
        unusedPaths.delete(a.patch);
        unusedPaths.delete(b.patch);
      }
      requireMatch(paired);
    }
    requireMatch(!unusedPaths.size);
    // Native panels may also have knot joins or translated copies. A rebuild
    // net has no other dependent poles, so its formula inventory must be complete.
    if (mode.role==='rebuild-control') requireMatch(reported.size===dependent.size);
  }
  // Patch, root, point and axis are each unique within their parent above.
  // Every surviving term must therefore occur once on every containing patch.
  for (const [point,axes] of conflicts) for (const counts of axes.values())
    for (const count of counts.values()) requireMatch(count===participants.get(point));
  return conflictCount || undefined;
}

async function compareFile(root: string, relative: string, expected: string) {
  try {
    const file = await safePath(root,relative);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 128*1024*1024) return {state:'changed'} as const;
    const bytes = await fs.readFile(file);
    return digest(bytes) === expected ? {state:'as_exported',bytes} as const : {state:'changed'} as const;
  } catch (error) {
    if (['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return {state:'missing'} as const;
    throw error;
  }
}

type PublicationPin = {source:string; revision:string; modelHash:string};
const receiptPattern = /^exports\/CATPart\/[0-9]+\/[^/\\:\x00-\x1f]+\.CATPart\.json$/;

async function readProof(store:Store, id:string, slot:string) {
  const file = await safePath(store.projectsDir,path.join(registry(store,id),slot,'proof.json'),false);
  const proof = await jsonRead<Proof|null>(file,null);
  if (!proof) throw new HttpError(409,'no_export_record');
  if (typeof proof.receipt !== 'string' || typeof proof.part !== 'string'
    || !hashPattern.test(proof.receipt) || !hashPattern.test(proof.part))
    throw new HttpError(409,'invalid_export_record');
  if (proof.relative !== undefined || proof.revision !== undefined) {
    if (typeof proof.relative !== 'string' || !receiptPattern.test(proof.relative) || digest(proof.relative)!==slot
      || typeof proof.revision !== 'string' || !proof.revision)
      throw new HttpError(409,'invalid_export_record');
  }
  return proof;
}

// Only a registered writer grid supplies names. Neither STEP positions nor a
// parameter name can establish which reference dimensions were actually written.
function referenceNet(receipt:Receipt) {
  const {referenceGrid:grid,referenceLinks:links}=receipt;
  const named=(s:string)=>typeof s==='string' && !!s.trim();
  if (receipt.catpartKind!=='surface' || receipt.sheetKind!=='experimental_spline' ||
      receipt.referenceSkeleton!==true || receipt.editScope!=='reference-poles-only' ||
      receipt.liveGeometry!==false || receipt.linkage!=='none' || receipt.historyFeatures || receipt.parameterLinks ||
      receipt.reconstructedBores || receipt.surfaceUses || receipt.surfacePoints || receipt.referenceFrames ||
      !grid || (grid.kind!=='Bezier' && grid.kind!=='BSpline') || !Array.isArray(grid.path) ||
      !grid.path.length || !grid.path.every(named) || new Set(grid.path).size!==grid.path.length ||
      !Array.isArray(grid.points) || !grid.points.length) return;
  if ('inventoryOnly' in grid
    ? grid.inventoryOnly!==true || links!==undefined
    : !Array.isArray(links) || !links.length) return;
  const points=new Map<string,[number,number]>(), names=new Set<string>(), roots=new Set<string>();
  for (const [u,row] of grid.points.entries()) {
    if (!Array.isArray(row) || !row.length || row.length!==grid.points[0].length) return;
    for (const [v,point] of row.entries()) {
      if (!named(point) || points.has(point)) return;
      points.set(point,[u+1,v+1]);
    }
  }
  const drivers=[];
  for (const link of links ?? []) {
    if (!link || !named(link.name) || !named(link.root) || names.has(link.name) || roots.has(link.root) ||
        !Array.isArray(link.coordinates) || !link.coordinates.length) return;
    names.add(link.name);
    roots.add(link.root);
    type Axis='X'|'Y'|'Z';
    const targets=new Map<string,{point:string;slot:[number,number];axes:Axis[];scales:Partial<Record<Axis,number>>}>();
    for (const coordinate of link.coordinates) {
      if (!coordinate) return;
      const {u,v,axis,scale}:{u:number;v:number;axis:Axis;scale:number}=coordinate;
      if (!Number.isSafeInteger(u) || !Number.isSafeInteger(v) || !Number.isFinite(scale) || !scale ||
          (axis!=='X' && axis!=='Y' && axis!=='Z')) return;
      const point=grid.points[u-1]?.[v-1];
      if (!point) return;
      if (!targets.has(point)) targets.set(point,{point,slot:[u,v],axes:[],scales:{}});
      const target=targets.get(point)!;
      if (target.scales[axis]!==undefined) return;
      target.axes.push(axis);
      target.scales[axis]=scale;
    }
    drivers.push({name:link.name,root:link.root,parameterLabel:link.label,targets:[...targets.values()]});
  }
  const unlinked=receipt.referenceUnlinked;
  if (unlinked!==undefined && (!Array.isArray(unlinked) || !unlinked.every(name=>named(name) && !names.has(name)))) return;
  const weights=receipt.referenceWeightUses;
  if (weights!==undefined) {
    if (!Array.isArray(weights) || !weights.length) return;
    const slot=(s:unknown):s is [number,number]=>Array.isArray(s) && s.length===2 && s.every(i=>Number.isSafeInteger(i) && i>0);
    const sources=new Set<string>(), carriers=new Set<string>();
    for (const row of weights) {
      if (!row || !named(row.name) || !slot(row.sourceSlot) || !Number.isFinite(row.weight) || row.weight<=0 ||
          Object.keys(row).some(k=>!['name','sourceSlot','weight','carrierSlot'].includes(k))) return;
      const source=row.sourceSlot.join(',');
      if (sources.has(source)) return;
      sources.add(source);
      if (row.carrierSlot!==undefined) {
        if (!slot(row.carrierSlot) || !grid.points[row.carrierSlot[0]-1]?.[row.carrierSlot[1]-1]) return;
        const carrier=row.carrierSlot.join(',');
        if (carriers.has(carrier)) return;
        carriers.add(carrier);
      }
    }
    if (carriers.size && carriers.size!==sources.size) return;
  }
  return {grid,points,drivers,unlinked,weights};
}

function sourceWeightEvidence(reference:NonNullable<ReturnType<typeof referenceNet>>, record:DesignRecord,
  observed:readonly string[], parameter?:string, controlPoint?:string) {
  const {grid,weights}=reference;
  const nodes=record.nodes;
  if (grid.path[0]!==record.root || grid.path.length!==nodes.length || grid.path.some((id,i)=>id!==nodes[nodes.length-1-i].id ||
      (i>0 && (nodes[nodes.length-i].inputs.length!==1 || nodes[nodes.length-i].inputs[0]!==id))))
    throw new HttpError(409,'invalid_export_record');
  const surface=nodes[0];
  if (grid.kind==='BSpline' ? surface.op!=='make_bspline_surface_rface'
    : surface.op!=='bezier_surface' && surface.op!=='make_bezier_surface_rface') throw new HttpError(409,'invalid_export_record');
  const values=surface.params.weights;
  if (!Array.isArray(values) || !weights) throw new HttpError(409,'invalid_export_record');
  const expected=referenceWeightInputs(surface,verifiedReferenceInputs(record,observed));
  // Receipt slots are unique. Equal cardinality and exact membership prove completeness.
  if (weights.length!==expected.size) throw new HttpError(409,'invalid_export_record');
  const rows=[];
  for (const {name,sourceSlot,weight,carrierSlot} of weights) {
    const [u,v]=sourceSlot;
    const key=`weights.${u-1}.${v-1}`, line=values[u-1];
    if (expected.get(key)!==name || !Array.isArray(line) || line[v-1]!==weight)
      throw new HttpError(409,'invalid_export_record');
    if (carrierSlot && !(values.length===grid.points.length && line.length===grid.points[0].length) &&
        !(values.length===grid.points[0].length && line.length===grid.points.length)) throw new HttpError(409,'invalid_export_record');
    const point=carrierSlot && grid.points[carrierSlot[0]-1][carrierSlot[1]-1];
    if (parameter ? name===parameter : controlPoint && point===controlPoint)
      rows.push({name,sourceSlot,weight,...(carrierSlot && {carrierSlot,point})});
  }
  if (controlPoint && reference.points.has(controlPoint) && !weights[0].carrierSlot)
    return {sourceWeightMapping:'source_only' as const,sourceWeightUpdate:'source_rebuild_required' as const};
  if (rows.length) return {sourceWeightUses:rows};
}

async function registeredReceipt(store:Store, id:string, relative:string, knownProof?:Proof) {
  if (!receiptPattern.test(relative))
    throw new HttpError(400, tr('请选择精确的 CATPart 导出回执相对路径。','Select an exact relative CATPart export receipt path.'));
  const proof = knownProof ?? await readProof(store,id,digest(relative));
  const root = store.workspace(id);
  const json = await compareFile(root,relative,proof.receipt);
  if (json.state !== 'as_exported') throw new HttpError(409,'receipt_'+json.state);
  const receipt: Receipt = JSON.parse(json.bytes.toString('utf8'));
  const model = relative.slice(0,-5);
  const writer = receipt.writer==='experimental-catpart' && receipt.provider===undefined && receipt.catiaVerified===false;
  const reference = writer && proof.revision ? referenceNet(receipt) : undefined;
  const builtin = writer && (reference!==undefined || (receipt.catpartKind==='solid' && !!receipt.historyFeatures?.length));
  if (receipt.version !== 1 || (!builtin && receipt.provider !== 'coserve-catia') || receipt.file !== path.posix.basename(model)
    || receipt.historyFeatures?.some(row=>row.kind==='stock' && row.driverInputs!==undefined
      && (!Array.isArray(row.driverInputs) || row.driverInputs.length!==0))
    || (receipt.boundaryVerification!==undefined && (builtin || !isNativeBoundaryVerification(receipt.boundaryVerification)))
    || (receipt.samplingTolerance!==undefined && (builtin || !isNativeSamplingTolerance(receipt.samplingTolerance,receipt.boundaryVerification)))
    || (proof.revision !== undefined && proof.revision !== receipt.revision))
    throw new HttpError(409,'invalid_export_record');
  return {root,model,proof,receipt,builtin,reference};
}

// Old proofs contain only digests. Recover their paths once per lookup, never from a selector.
async function legacyPaths(root:string) {
  const paths = new Map<string,string>();
  const base = 'exports/CATPart';
  for (const folder of await fs.readdir(await safePath(root,base),{withFileTypes:true})) {
    if (!/^\d+$/.test(folder.name) || !folder.isDirectory()) continue;
    const prefix = base+'/'+folder.name;
    for (const name of await fs.readdir(await safePath(root,prefix))) {
      const relative = prefix+'/'+name;
      if (receiptPattern.test(relative)) paths.set(digest(relative),relative);
    }
  }
  return paths;
}

/** Resolve one registered export before applying a selector. On ambiguity check
 * every pair, including those outside the bounded list sent to the Agent. */
export async function currentReceiptPath(store:Store, id:string, pin:PublicationPin):Promise<string> {
  let total=0;
  const choices:{receiptPath:string; method?:string; action?:string}[]=[];
  let firstPart:string|undefined;
  try {
    const root = await safePath(store.projectsDir,path.relative(store.projectsDir,store.workspace(id)));
    let legacy: Map<string,string> | undefined;
    let folders: Dirent[];
    try {
      const directory = await safePath(store.projectsDir,registry(store,id));
      folders = await fs.readdir(directory,{withFileTypes:true});
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      folders = [];
    }
    for (const folder of folders.sort((a,b)=>a.name.localeCompare(b.name))) {
      if (!hashPattern.test(folder.name)) continue;
      if (!folder.isDirectory()) throw new HttpError(409,'invalid_export_record');
      const proof = await readProof(store,id,folder.name);
      if (proof.revision !== undefined && proof.revision !== pin.revision) continue;
      const relative = proof.relative ?? (legacy ??= await legacyPaths(root)).get(folder.name);
      if (!relative) throw new HttpError(409,'invalid_export_record');
      const {receipt,builtin,reference} = await registeredReceipt(store,id,relative,proof);
      if (typeof receipt.revision !== 'string' || !receipt.revision) throw new HttpError(409,'invalid_export_record');
      if (receipt.revision !== pin.revision) continue;
      if (receipt.source !== pin.source || receipt.sourceSha256 !== pin.modelHash)
        throw new HttpError(409,'stale_step');
      // A unique result is checked by nativePointer. Once a second export
      // exists no candidate may bypass the same saved-copy verification.
      if (!total) firstPart=proof.part;
      else {
        if (total===1 && (await compareFile(root,choices[0].receiptPath.slice(0,-5),firstPart!)).state!=='as_exported')
          throw new HttpError(409,'current_export_unavailable');
        if ((await compareFile(root,relative.slice(0,-5),proof.part)).state!=='as_exported')
          throw new HttpError(409,'current_export_unavailable');
      }
      total++;
      if (choices.length<12) {
        const method=reference ? 'built-in-reference-net' : builtin ? 'built-in-solid' : receipt.method;
        const action=builtin ? receipt.writer : receipt.action;
        if ([method,action].some(v=>v!==undefined && (typeof v!=='string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(v))))
          throw new HttpError(409,'invalid_export_record');
        choices.push({receiptPath:relative,method,action});
      }
    }
    if (total===1) await safePath(root,choices[0].receiptPath.slice(0,-5),false);
    if (total>1 && (await compareFile(root,pin.source,pin.modelHash)).state!=='as_exported')
      throw new HttpError(409,'stale_step');
  } catch {
    throw new HttpError(409,'current_export_unavailable');
  }
  if (!total) throw new HttpError(409,'no_current_export');
  if (total===1) return choices[0].receiptPath;
  // The existing 409 middleware transports choices as models: string[].
  // Keep paths and provenance together without parsing delimiters in file names.
  const error='ambiguous_current_export';
  const models=choices.map(row=>JSON.stringify({targetId:id,revision:pin.revision,total,...row}));
  while (models.length && Buffer.byteLength(JSON.stringify({error,models}))>16*1024) models.pop();
  throw Object.assign(new HttpError(409,error),{models});
}

/**
 * @param store Local Studio store.
 * @param id Project ID of the session's bound part.
 * @param relative User-selected export receipt, relative to that part.
 * @param pin Verified publication and STEP.
 * @param selector One resolved feature ID, parameter name, control point or exact exported tree name.
 * @param planes Verified direct membership and possible placement sources in the frozen capture.
 * @returns Export-time pointers, any registered sampling limits and native edge evidence, and the
 * state of the saved project copy. An omitted limit is unknown, including on older edge reports.
 */
export async function nativePointer(store: Store, id: string, relative: string,
  pin: PublicationPin & {parameters?:DesignRecord['parameters'];weightSource?:()=>Promise<{record:DesignRecord;observed:string[]}|undefined>},
  selector: {feature?:string; parameter?:string; controlPoint?:string; controlOffset?:number; treeName?:string},
  planes?: {direct?:string; possible:ReadonlySet<string>}) {
  const workplaneId = planes?.direct;
  const {root,model,proof,receipt,builtin,reference} = await registeredReceipt(store,id,relative);
  if (receipt.revision !== pin.revision) throw new HttpError(409,'stale_revision');
  if (receipt.source !== pin.source || receipt.sourceSha256 !== pin.modelHash ||
      (await compareFile(root,pin.source,pin.modelHash)).state !== 'as_exported') throw new HttpError(409,'stale_step');
  // CATIA may have saved edits. The receipt describes only the original export.
  const projectCopyState = (await compareFile(root,model,proof.part)).state;
  let warning = projectCopyState==='as_exported'
    ? tr('仅核对了项目中的副本，内容与导出时一致。无法确认外部另存的副本或 CATIA 中尚未保存的修改。',
      'Only the project copy was checked. It matches the export. External Save As copies and unsaved CATIA edits are unknown.')
    : tr('仅为导出时的历史记录。项目副本已更改或缺失，无法确认当前树名和关联、外部另存的副本或 CATIA 中尚未保存的修改。',
      'Historical export only. The project copy changed or is missing. Current names and links, external Save As copies and unsaved CATIA edits are unknown.');

  const {feature,parameter,controlPoint,controlOffset=0,treeName} = selector;
  const history = receipt.historyFeatures ?? [], bores = receipt.reconstructedBores ?? [];
  if (!builtin) {
    const limits=receipt.samplingTolerance;
    warning+=' '+(limits ? tr(
      `导出时报告的采样容差为边界 ${limits.boundaryMm} mm、面内 ${limits.interiorMm} mm。`,
      `Reported sampling tolerances at export were ${limits.boundaryMm} mm on boundaries and ${limits.interiorMm} mm in the interior.`)
      : tr('回执未报告采样容差，不得代入默认值。','Sampling tolerances were not reported. Do not assume defaults.'));
    if (receipt.boundaryVerification) warning+=' '+tr('原始 STEP 复核失败，原生交线复核另计。',
      'Raw STEP verification failed. Native intersections were checked separately.');
  }
  const seats=bores.map((_,i)=>seatInfo(bores,i));
  const {rows:positions,rejected}=borePositions(bores,seats,receipt.parameterLinks,pin.parameters);
  function boreRoot(parameter:string) {
    if (rejected.has(parameter)) return;
    const links=receipt.parameterLinks?.linked.filter(link=>link.name===parameter);
    return links?.length===1 && links[0].root.trim() ? links[0].root : undefined;
  }
  const method = reference ? 'built-in-reference-net' : builtin ? 'built-in-solid' : receipt.method ?? receipt.action;
  const mode = reference ? {role:'reference-only',update:'source_rebuild_required'} : !builtin ? surfaceMode(method) : undefined;
  const uses = mode ? receipt.surfaceUses : undefined;
  const evidence = {receiptPath:relative, file:receipt.file, action:builtin ? receipt.writer : receipt.action,
    ...(receipt.samplingTolerance && {samplingTolerance:receipt.samplingTolerance}),
    ...(receipt.boundaryVerification && {boundaryVerification:receipt.boundaryVerification}),
    ...(builtin ? {method,catiaVerified:false} : {method:receipt.method}), ...selector,
    provenance:'at_export', projectCopyState, liveLinkVerified:false, warning,
    ...(history.some(row=>row.kind==='stock') ? {editScope:tr(
      '导入基体不可直接改参。基体树名仅用于定位，后续操作的驱动不属于基体。',
      'Imported stock is not parametrically editable. Its tree name only locates the body. Later drivers belong to their own operations.')}
    : positions.size && !seats.some(Boolean) ? {editScope:tr(
      '基体为导入实体。仅 positionInputs 所列的定位草图局部轴有已核实的位置联动。',
      'The base is imported. Only local sketch axes listed in positionInputs have verified position links.')}
    : seats.some(Boolean) && {editScope:positions.size ? tr(
      '基体为导入实体。仅 positionInputs 所列草图轴有位置公式，两个孔没有永久同轴约束。沉孔底深为 floorDepthMm，CATIA 总行程包含固定的 entryOffsetMm。',
      'The base is imported. Only axes listed in positionInputs have position formulas. The holes have no permanent concentric constraint. Recess floorDepthMm excludes the fixed entryOffsetMm included in CATIA travel.') : tr(
      '基体为导入实体。每组沉孔由两个独立定位的孔组成，移动时需保持同轴。沉孔底深为 floorDepthMm，CATIA 总行程包含固定的 entryOffsetMm。',
      'The base is imported. Each counterbore has two separately positioned holes. Keep them concentric when moving them. Recess floorDepthMm excludes the fixed entryOffsetMm included in CATIA travel.')}),
    kind:history.length?'history':bores.length?'reconstructed-bores':uses || reference?'surface-controls'
      :receipt.referenceFrames?.length?'reference-frames':'parameters-only'};
  const consumers = indexHistoryConsumers(history);
  const driverIndex = indexHistoryDrivers(receipt.parameterLinks,history,consumers);
  type Driver = {name:string;root:string;step:number;formulas:string[];targets?:(NativeDimensionTarget|null)[];drivenStepCount:number;ordinal?:number};
  const driversByStep = new Map<number,Driver[]>();
  if ((feature || treeName) && driverIndex) for (const {name,root} of receipt.parameterLinks!.linked) {
    const uses = driverIndex.get(name)!;
    for (const {feature:target,formulas,targets,cutConsumer} of uses) {
      const direct = {name,root,step:target.step,formulas,...(targets && {targets}),drivenStepCount:uses.length};
      // One Cut may consume several tools. Retain the actual formula owner for each.
      for (const step of cutConsumer ? [target.step,cutConsumer.step] : [target.step]) {
        const list = driversByStep.get(step) ?? [];
        list.push(step===target.step ? direct : {...direct,ordinal:cutConsumer?.ordinal});
        driversByStep.set(step,list);
      }
    }
  }
  if (treeName!==undefined) {
    type TreeMatch = Partial<PositionInfo> & Partial<NonNullable<ReturnType<typeof seatInfo>>> & Partial<Pick<NativeBore,
      'boreKind'|'localSegment'|'wallCount'|'diameterMm'|'fixedDepthMm'|'floorDepthMm'|'entryOffsetMm'|'boreSource'>> & {
      match:'treeName'|'treeNames'|'sketchName'|'positionSketch'; kind:string;
      step?:number; sourceId?:string; ordinal?:number; placements?:string[]; drivenBy?:Driver[];
      treeName?:string; positionSketch?:string;
      driverScope?:'owning-operation'|'owning-bore-diameter'|'cut-tool'|'operation'|'bore-diameter';
      diameterDriver?:NativeBore['diameterDriver']; diameterRoot?:string; sharedBoreCount?:number;
      depthDriver?:NativeBore['depthDriver']; depthRoot?:string; sharedDepthCount?:number;
      depthDriverScope?:'bore-depth'|'owning-bore-depth';
    };
    const treeMatches:TreeMatch[] = [];
    let recorded=false, treeMatchCount=0;
    function record(name:string|undefined, row:TreeMatch) {
      if (!name?.trim()) return;
      recorded=true;
      if (name!==treeName) return;
      treeMatchCount++;
      if (treeMatchCount<=12) treeMatches.push(row);
    }
    for (const {step,kind,sourceId,placements,treeName:name,treeNames,sketchName} of history) {
      const owner={step,kind,sourceId,...(placements.length && {placements})};
      record(name,{...owner,match:'treeName'});
      treeNames?.forEach((entry,i)=>record(entry,{...owner,match:'treeNames',ordinal:i+1}));
      record(sketchName,{...owner,match:'sketchName'});
    }
    let diameterDriver:NativeBore['diameterDriver'];
    let depthDriver:NativeBore['depthDriver'];
    for (const [i,bore] of bores.entries()) {
      const depth=seats[i]?.seatRole==='recess' ? bore.depthDriver : undefined;
      const driver=bore.diameterDriver ?? depth;
      const sourceId=bore.boreSource?.cut?.id ?? driver?.featureId;
      // Fixed tool travel may include air on both sides of a local wall.
      // Preserve the measured floor and entry distances only when recorded.
      const {boreKind,localSegment,diameterMm,fixedDepthMm,floorDepthMm,entryOffsetMm}=bore;
      const owner={kind:'bore',sourceId,ordinal:bore.boreSource?.toolOrdinal ?? driver?.toolOrdinal,...seats[i],
        ...(seats[i] && {boreSource:bore.boreSource}),
        ...(!seats[i] && positions.has(i) && {boreStep:i+1,boreSource:bore.boreSource,
          treeName:bore.treeName,positionSketch:bore.positionSketch}),
        boreKind,localSegment,...boreWalls(bore),diameterMm,fixedDepthMm,floorDepthMm,entryOffsetMm};
      record(bore.treeName,{...owner,match:'treeName'});
      record(bore.positionSketch,{...owner,match:'positionSketch'});
      if (bore.treeName===treeName || bore.positionSketch===treeName) {
        diameterDriver=bore.diameterDriver;
        depthDriver=depth;
      }
    }
    const treeState=treeMatchCount>1 ? 'ambiguous' : treeMatchCount===1 ? 'matched' : recorded ? 'unknown' : 'not_recorded';
    if (treeState==='matched') {
      const row=treeMatches[0];
      if (row.boreStep!==undefined) Object.assign(row,positions.get(row.boreStep-1));
      if (row.step!==undefined) {
        // Only a validated tool-to-Remove mapping can attribute a cut. The
        // operation alone cannot distinguish siblings or establish a tool.
        const drivers=driversByStep.get(row.step)?.filter(driver=>row.kind==='cut'
          ? row.match!=='sketchName' && driver.step!==row.step && driver.ordinal===row.ordinal
          : driver.step===row.step);
        if (drivers?.length) {
          row.drivenBy=drivers;
          row.driverScope=row.match==='sketchName' ? 'owning-operation' : row.kind==='cut' ? 'cut-tool' : 'operation';
        }
      } else if (diameterDriver) {
        row.diameterDriver=diameterDriver;
        row.diameterRoot=boreRoot(diameterDriver.parameter);
        row.driverScope=row.match==='positionSketch' ? 'owning-bore-diameter' : 'bore-diameter';
        row.sharedBoreCount=bores.filter(b=>b.diameterDriver?.parameter===diameterDriver.parameter).length;
      }
      if (depthDriver) {
        row.depthDriver=depthDriver;
        row.depthRoot=boreRoot(depthDriver.parameter);
        row.depthDriverScope=row.match==='positionSketch' ? 'owning-bore-depth' : 'bore-depth';
        row.sharedDepthCount=bores.filter((b,i)=>seats[i]?.seatRole==='recess' && b.depthDriver?.parameter===depthDriver.parameter).length;
      }
    }
    return {...evidence,
      status:treeState==='matched' ? 'native_pointer_at_export' : treeState==='ambiguous' ? 'ambiguous' : 'no-recorded-link',
      ...(history.length && {consumerMapping:driverIndex ? 'recorded' : 'not_recorded'}),
      treeState,treeMatchCount,treeMatches};
  }
  const featureOccurrences = feature ? history.flatMap(f=>{
    const groups = f.profileStep ? history[f.profileStep-1]?.profileSources : f.profileSources;
    const paths = groups?.filter(g=>g.sourceIds.includes(feature) || g.placements.includes(feature));
    const match = f.sourceId===feature ? 'operation' : builtin && f.primitiveId===feature ? 'primitive'
      : builtin && f.groupIds?.includes(feature) ? 'tool_group'
      : f.placements.includes(feature) ? 'placement'
      : paths?.some(g=>g.sourceIds.includes(feature)) ? 'profile' : paths?.length ? 'profile_placement' : undefined;
    if (!match) return [];
    const section = match==='profile' || match==='profile_placement';
    const names = {treeName:f.treeName,sketchName:f.sketchName,...(f.treeNames?.length ? {treeNames:f.treeNames} : {})};
    const named = !!(f.treeName || f.treeNames?.length || f.sketchName);
    const drivenBy = match==='operation' || match==='primitive' ? driversByStep.get(f.step) : undefined;
    // Folded sources locate the whole consuming operation. Its drivers may
    // control e.g. pad length, without driving the profile or its placement.
    const consumerDrivers = section || match==='placement' || match==='tool_group' ? driversByStep.get(f.step) : undefined;
    return [{step:f.step,kind:f.kind,sourceId:f.sourceId,match,
      ...(drivenBy && {drivenBy,...(f.kind==='cut' && drivenBy.every(d=>d.step!==f.step) && {driverScope:'cut-tool'})}),
      ...(builtin && f.primitiveId && {primitiveId:f.primitiveId}),
      pointer:match==='operation' && named ? 'native_name' : 'history_only',
      ...(match==='operation' ? names : {consumer:named || consumerDrivers
        ? {...names,...(consumerDrivers && {driverScope:'owning-operation',drivenBy:consumerDrivers})} : undefined}),
      ...(section ? {profilePlacements:paths!.map(g=>g.placements)} : {}),
      inputs:f.inputs,placements:f.placements,
      ...(consumers?.get(f.step) ?? {usedBy:[]})}];
  }) : [];
  const holes = bores.flatMap((b,i)=>{
    const {diameterDriver,boreSource} = b;
    const depthDriver=seats[i]?.seatRole==='recess' ? b.depthDriver : undefined;
    const position=positions.get(i);
    const direct = feature ? boreSource?.cut?.id===feature || boreSource?.cutter?.id===feature
      : parameter && (diameterDriver?.parameter===parameter || depthDriver?.parameter===parameter ||
        position?.positionInputs.some(input=>input.name===parameter));
    const folded = feature && !direct && boreSource &&
      [...boreSource.toolTransforms,...boreSource.resultTransforms].some(op=>op.id===feature);
    if (!direct && !folded && !(feature && (diameterDriver?.featureId===feature || depthDriver?.featureId===feature))) return [];
    const names = {treeName:b.treeName,bodyName:b.bodyName,
      positionSketch:b.positionSketch,startPlane:b.startPlane,startPlaneGroup:b.startPlaneGroup};
    return [{...(folded ? {match:'placement',pointer:'history_only',consumer:names} : names),
      ...seats[i],...(position && {boreStep:i+1,...position}),...(depthDriver && {depthDriver,depthRoot:boreRoot(depthDriver.parameter)}),
      localSegment:!!b.localSegment,...boreWalls(b),diameterMm:b.diameterMm,fixedDepthMm:b.fixedDepthMm,
      boreKind:b.boreKind,floorDepthMm:b.floorDepthMm,entryOffsetMm:b.entryOffsetMm,diameterDriver,boreSource}];
  });
  const roots = receipt.parameterLinks?.linked.filter(l=>l.name===parameter && !rejected.has(l.name)).map(l=>l.root) ?? [];
  const drivers = parameter ? driverIndex?.get(parameter) : undefined;
  // A complete index can establish that a particular feature has no direct drivers.
  const consumerMapping = (feature ? driverIndex : drivers) ? 'recorded' : 'not_recorded';
  const occurrences = parameter ? drivers?.map(({feature:f,formulas,targets,cutConsumer,usedBy})=>{
    const {step,kind,sourceId,placements,label,treeName,sketchName,treeNames} = f;
    return {step,kind,sourceId,placements,label,treeName,sketchName,...(treeNames?.length ? {treeNames} : {}),
      ...(builtin && f.primitiveId && {primitiveId:f.primitiveId}),
      match:'parameter',pointer:'history_only',formulas,...(targets && {targets}),usedBy,
      ...(cutConsumer && {cutConsumer})};
  }) ?? [] : featureOccurrences;
  // A sewn edge may place one physical point in two patches. Preserve both
  // uses (including their own weight scales), but count the point only once.
  const controls = reference ? reference.drivers.flatMap(({name,root,parameterLabel,targets})=>{
    const {path,kind}=reference.grid;
    if ((feature && !path.includes(feature)) || (parameter && parameter!==name)) return [];
    const sourceId=path.at(-1)!;
    return targets.filter(t=>!controlPoint || t.point===controlPoint).map(target=>({
      patch:1,sourceId,kind,role:'reference-only',referenceOnly:true,name,root,parameterLabel,...target,
      ...(feature && {match:feature===sourceId ? 'surface' : 'ancestor'}),
    }));
  }) : (uses ?? []).flatMap(({patch,path,kind,label,drivers,role})=>{
    if (feature && !path.includes(feature)) return [];
    const sourceId = path.at(-1)!;
    return drivers.flatMap(({name,root,label:parameterLabel,targets})=>{
      if (parameter && name!==parameter) return [];
      return targets.filter(t=>!controlPoint || t.point===controlPoint).map(target=>({
        patch,sourceId,kind,label,role,name,root,parameterLabel,...target,
        ...(role==='motion-reference' && {referenceOnly:true}),
        ...(feature && {match:feature===sourceId ? 'surface' : 'ancestor'}),
      }));
    });
  });
  if (controlOffset && controlOffset>=controls.length)
    throw new HttpError(422,tr('控制点偏移量超出用途列表。','Control offset is outside the matching targets.'));
  const referenceSlot=controlPoint ? reference?.points.get(controlPoint) : undefined;
  const source=reference?.weights ? await pin.weightSource?.() : undefined;
  const weightEvidence=source && reference && sourceWeightEvidence(reference,source.record,source.observed,parameter,controlPoint);
  const pointPatches:Pick<NativeSurfacePoints,'patch'|'dependent'|'seamConflicts'|'tangentPoles'|'knotPoles'>[]|undefined=
    controlPoint && reference ? (referenceSlot ? [{patch:1,dependent:[]}] : [])
    : controlPoint && mode && receipt.surfacePoints
    ? receipt.surfacePoints.filter(p=>p.points.includes(controlPoint)) : undefined;
  const seamConflicts=mode?.role==='rebuild-control'
    ? pointPatches?.[0]?.seamConflicts?.filter(row=>row.point===controlPoint) : undefined;
  const tangentPole=(mode?.role==='native-control' || mode?.role==='rebuild-control') && receipt.action===method && proof.revision
    ? pointPatches?.[0]?.tangentPoles?.find(row=>row.point===controlPoint) : undefined;
  const knotPole=(receipt.action==='conic-blend' || receipt.action==='surface-native') && method==='surface-native' && proof.revision
    ? pointPatches?.[0]?.knotPoles?.find(row=>row.point===controlPoint) : undefined;
  const axes=['X','Y','Z'] as const;
  const drivenAxes=axes.filter(axis=>controls.some(t=>t.axes.includes(axis)));
  const pointState=!pointPatches ? undefined : !pointPatches.length ? 'unknown'
    : reference || mode?.role==='motion-reference' ? 'reference' : pointPatches.some(p=>p.dependent.includes(controlPoint!))
    ? 'dependent' : drivenAxes.length ? 'driven' : 'free';
  const patchTargets=new Map<number,number>();
  for (const {patch} of controls) patchTargets.set(patch,(patchTargets.get(patch) ?? 0)+1);
  const surfaceUpdate = pointPatches?.length || controls.length || (!builtin && roots.some(root=>/^(Net|Weight)_/.test(root)))
    ? mode?.update ?? 'not_verified' : undefined;
  const unrepresentedWorkplanes = workplaneId
    ? receipt.unrepresentedWorkplanes?.filter(p=>p.workplaneId===workplaneId) : undefined;
  // Origin formulas locate reference geometry. They never establish solid drivers.
  let unattributedFrameCount = 0;
  let ambiguousFrame = false;
  const referenceFrames = (receipt.referenceFrames ?? []).flatMap(frame=>{
    if (frame.referenceOnly!==true) return [];
    if (parameter) {
      const axes = (['X','Y','Z'] as const).filter(axis=>frame.originRoots?.[axis]?.some(term=>term.name===parameter));
      return axes.length ? [{...frame,match:'origin_parameter',axes}] : [];
    }
    if (!feature) return [];
    // A retained sibling on a partially exported plane cannot identify the skipped occurrence.
    const match = !frame.multipleSources && frame.sourceId===feature ? 'operation'
      : !frame.mergedPlacements && frame.placements?.includes(feature) ? 'placement'
      : !frame.partialWorkplane && workplaneId && frame.workplaneId===workplaneId ? 'workplane' : undefined;
    if (!match && (frame.partialWorkplane || frame.multipleSources || frame.mergedPlacements)) {
      if (frame.workplaneId && planes) {
        if (!planes.possible.has(frame.workplaneId)) return [];
        ambiguousFrame = true;
      } else {
        if (frame.partialWorkplane) return [];
        // With verified plane evidence anonymous merges are only a global count.
        if (!planes) ambiguousFrame = true;
      }
      unattributedFrameCount++;
    }
    return match ? [{...frame,match}] : [];
  });
  const frameMapping = unrepresentedWorkplanes?.length ? 'unrepresented' : !receipt.referenceFrames?.length ? 'not-reported'
    : referenceFrames.length ? 'reference-only' : ambiguousFrame ? 'ambiguous' : feature ? 'no-recorded-link' : 'select-feature';
  const manualBores=bores.filter(b=>!b.diameterDriver).length;
  const result = {...evidence,
    status:reference ? (surfaceUpdate ? 'reference_only' : parameter && reference.unlinked?.includes(parameter) ? 'unbound' : 'no-recorded-link')
      : controlPoint && pointState==='reference' ? 'reference_only'
      : surfaceUpdate && surfaceUpdate!=='not_verified' ? 'surface_control_at_export'
      : roots.length ? 'parameter_link_at_export'
      : holes.some(row=>'treeName' in row) || occurrences.some(row=>row.pointer==='native_name') ? 'native_pointer_at_export'
      : occurrences.length || holes.length ? 'history_only'
      : referenceFrames.length ? 'reference_only'
      : frameMapping==='ambiguous' ? 'ambiguous'
      : parameter && receipt.parameterLinks?.unbound.includes(parameter) ? 'unbound' : 'no-recorded-link',
    surfaceUpdate,
    ...(reference && {liveGeometry:receipt.liveGeometry,linkage:receipt.linkage}),
    ...(referenceSlot && {referenceSlot}),
    ...weightEvidence,
    ...(seamConflicts?.length && {seamConflicts}),
    ...(tangentPole && {tangentPole}),
    ...(knotPole && {knotPole}),
    ...(pointState && {pointState,pointPatches:pointPatches!.map(p=>p.patch),
      ...((pointState==='free' || pointState==='driven') && {drivenAxes,freeAxes:axes.filter(a=>!drivenAxes.includes(a))})}),
    ...((mode || controlPoint || selector.controlOffset!==undefined) && {
      surfaceMapping:uses || reference ? 'recorded' : 'not_recorded',controlOffset,
      ...((uses || reference) && {surfaceControls:controls.slice(controlOffset,controlOffset+32),surfaceTargetCount:controls.length,
        surfacePointCount:controlPoint && pointPatches?.length ? 1 : new Set(controls.map(row=>row.point)).size,
        surfacePatches:Array.from(patchTargets,([patch,targetCount])=>({patch,targetCount}))}),
    }),
    ...(history.length && (feature || parameter) ? {consumerMapping} : {}),
    occurrences, holes, roots, manualBores,
    ...((feature || parameter) && seatScope(bores,seats,positions,manualBores)),
    referenceFrames,unrepresentedWorkplanes,unattributedFrameCount,frameMapping};
  const pole=tangentPole ?? knotPole;
  if (!pole) return result;

  // Keep the two direct paths separate. Even a shared root can cancel at the pole.
  function support(point:string) {
    const patches=receipt.surfacePoints!.filter(p=>p.points.includes(point)).map(p=>p.patch);
    const controls=uses!.flatMap(({patch,role,drivers})=>drivers.flatMap(({root,name,label,targets})=>
      targets.filter(t=>t.point===point && t.axes.length).map(t=>({
        patch,role,root,name,parameterLabel:label,axes:t.axes,
      }))));
    const drivenAxes=axes.filter(axis=>controls.some(t=>t.axes.includes(axis)));
    return {point,lookupRequired:false,patches,state:drivenAxes.length?'driven':'free',
      drivenAxes,freeAxes:axes.filter(axis=>!drivenAxes.includes(axis)),controls};
  }
  return {...result,tangentSupports:{left:support(pole.left),right:support(pole.right)}};
}
