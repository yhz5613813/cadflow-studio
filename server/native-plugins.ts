/** Only external exporters installed in StudioData. Discovery never imports executable code. */
import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { importProvider } from './native-plugin-modules.js';
import { tr } from '../shared/i18n.js';
import { HttpError, jsonRead, jsonWrite, safePath } from './storage.js';
import { plateSpec, historyRecord, modelRecord, validateTree } from './native-export.js';
import type { AssemblyComponent, NativeAssemblySummary, NativeBoundaryVerification, NativeParameterLinks, NativeSamplingTolerance } from '../shared/types.js';
import type { NativeDriverInput } from '../shared/native-history.js';

type NativeField = {name:string;label:string;initial:number;choices?:Array<{value:number;label:string}>};
export type NativeAction = {
  id:string; label:string; detail:string; source:boolean;
  hint?:string; caution?:string;
  fields?: NativeField[];
  groups?: Array<{name:string;label:string;fields:NativeField[];maxRows:number}>;
};
export type NativeComponent = Pick<AssemblyComponent,'part'|'path'|'partId'|'revision'>;
export type { NativeParameterLinks } from '../shared/types.js';
type BoreOperation = {id:string; op:string; label?:string};
type BorePositionTerm = {name:string;unit:'mm';value:number;scale:number};
/** Local sketch coordinate in mm, expressed in independent source inputs. */
export type BorePositionBinding = (BorePositionTerm & {offset_mm?:number;terms?:never})
  | {terms:BorePositionTerm[];offset_mm:number;name?:never;unit?:never;value?:never;scale?:never};
export type NativeBore = {
  bodyName:string; treeName:string; positionSketch:string; startPlane:string; startPlaneGroup?:string;
  diameterMm:number; fixedDepthMm:number; localSegment?:boolean; sketchCenterMm:number[];
  /** Separated walls crossed by one proven through cutter. Omitted for ordinary bores. */
  wallCount?:number;
  /** fixedDepthMm is total CATIA travel. Only verified blind bores report depth and entry offset. */
  boreKind?:'blind'|'through'|'local-through'; floorDepthMm?:number; entryOffsetMm?:number;
  /** Two independent Hole features. seatMate is the other one-based step in reconstructedBores. */
  seatRole?:'through'|'recess'; seatMate?:number;
  /** Export-time positioning formulas. Only an independently verified single hole carries standalone. */
  positionDriver?:{featureId:string;toolOrdinal?:number;standalone?:true;x?:BorePositionBinding;y?:BorePositionBinding};
  sketchInPart:{originMm:number[];x:number[];y:number[]};
  /** GraphSession toolOrdinal is the original one-based operand position, including skipped tools. */
  diameterDriver?:{parameter:string;value:number;scale:number;offset:number;featureId:string;toolOrdinal?:number};
  /** Recess BottomLimit.Dimension at export. scale * value + offset = depth = floorDepthMm + entryOffsetMm. */
  depthDriver?:{featureId:string;toolOrdinal?:number;parameter:string;value:number;scale:number;offset:number;depth:number};
  /** Proven occurrence only. Unlike placements, both lists run innermost first:
   * transform the cutter, perform the cut, then transform the result. */
  boreSource?:{cut:BoreOperation; cutter:BoreOperation; toolOrdinal?:number; toolTransforms:BoreOperation[]; resultTransforms:BoreOperation[]};
};
export type NativeHistoryFeature = {
  step:number; sourceId:string; kind:string; label:string; inputs?:number[];
  /** A solid primitive consumed directly by a built-in Pad or Pocket. No separate tool feature is implied. */
  primitiveId?:string;
  /** Source Boolean groups folded into the solid operation, with no independent tree feature. */
  groupIds?:string[];
  /** Source transforms from the result down to this occurrence. */
  placements:string[]; treeName?:string; treeNames?:string[]; sketchName?:string;
  /** Replay source names and formulas at export. An empty list records a step without drivers. */
  driverInputs?:NativeDriverInput[];
  /** Section geometry grouped by its transforms below the sweep. */
  profileSources?:{sourceIds:string[]; placements:string[]}[];
  /** Repeated section input. Points directly to the first consuming step. */
  profileStep?:number;
};
/** Capture-local identity and the original designer text, independent of CATIA naming. */
export type NativeWorkplane = {workplaneId:string;workplaneLabel:string};
/** Verified construction geometry. Its dimensions never drive the part. */
export type NativeReferenceFrame = {
  prefix:string; groupName:string; referenceOnly:true;
  sourceId?:string; multipleSources?:true;
  /** Another occurrence of this named workplane could not be represented. */
  partialWorkplane?:true;
  /** Outermost first. Merged paths have no representative placement list. */
  placements?:string[]; mergedPlacements?:true;
  dimensions?:{width:string;depth:string;height:string};
  originRoots?:Partial<Record<'X'|'Y'|'Z',{name:string;root:string}[]>>;
} & Partial<NativeWorkplane>;
export type NativeSurfaceUse = {
  /** STEP patch number is one-based. The source path runs from the design root to the surface. */
  patch:number; path:string[]; kind:'Bezier'|'BSpline'; label?:string;
  /** Direct coordinate formulas only. Motion reference points cannot reshape the surface. */
  role:'native-control'|'rebuild-control'|'motion-reference';
  drivers:{name:string;label?:string;root:string;targets:{
    /** Actual CATIA point name. Weight is an input to the plugin rebuild, not a point dimension. */
    point:string; axes:('X'|'Y'|'Z')[]; weightScale?:number;
    /** One-based STEP net slot for a weight. A point may occupy several slots. */
    slot?:[number,number];
  }[]}[];
};
/** Points actually created on each output patch, including those with no source formula. */
export type NativeSurfacePoints = {
  patch:number;points:string[];dependent:string[];
  /** Proven source formula conflicts, once per physical axis on its first STEP patch. */
  seamConflicts?:{point:string;axis:'X'|'Y'|'Z';parameters:string[]}[];
  /** Dependent XYZ = (1-ratio) * left + ratio * right, once on the first containing patch.
   * On rebuild, report only after verifying the saved tangent group, stamp and formulas. */
  tangentPoles?:{point:string;left:string;right:string;ratio:number}[];
  /** Intrinsic smooth joins of a linked native conic grid. Points are in row-major
   * order of the emitted quadratic grid. Each join has one row per section. */
  knotPoles?:{point:string;left:string;right:string;ratio:number}[];
  /** Aligned source occurrence for a tangent side with no direct driver targets. */
  tangentPath?:string[];
};
export type NativeInput = {
  root:string; source:string; archive?:string; revision?:string; bytes:Buffer;
  /** Local identity independent of a reusable slug, including undo of an unpublished workspace. */
  componentIdentity?:{partId:string;restore?:string};
  /** Actual conversion selected by the provider after validating the single part. */
  reportMethod?:(method:string)=>void;
  /** Available only for single CATIA parts. Report once after native verification or omit. */
  reportBoundaryVerification?:(verified:NativeBoundaryVerification)=>void;
  /** Single CATIA part only. Report both actual sampling limits once, or omit when unavailable. */
  reportSamplingTolerance?:(value:NativeSamplingTolerance)=>void;
  /** Single-part export only. Report actual source bindings after native validation. */
  reportLinks?:(links:NativeParameterLinks)=>void;
  reportSurfaceUses?:(uses:NativeSurfaceUse[],points?:NativeSurfacePoints[])=>void;
  reportBores?:(bores:NativeBore[])=>void;
  reportHistory?:(features:NativeHistoryFeature[])=>void;
  reportFrames?:(frames:NativeReferenceFrame[],unrepresentedWorkplanes?:NativeWorkplane[])=>void;
  /** Assembly ZIP only, after archive verification. Omit visibility and hiddenCount when unknown or zero. */
  reportAssembly?:(summary:NativeAssemblySummary)=>void;
  /** Resolve a leaf in its own workspace or pinned publication. */
  resolveComponent?:(component:NativeComponent)=>Promise<NativeInput>;
  /** A pinned part must not borrow a newer workspace's design record. */
  readPublished?:(relative:string)=>Promise<Buffer>;
};
export interface NativeHost {
  tr:typeof tr; HttpError:typeof HttpError;
  /** The workbench can preserve and query independent as well as paired hole positions. */
  standaloneBorePositions?:true;
  /** The workbench validates and queries smooth knots in linked conic and quadratic surfaces. */
  nativeKnotPoles?:true;
  plateSpec:typeof plateSpec; historyRecord:typeof historyRecord;
  modelRecord?:typeof modelRecord;
  validateTree:typeof validateTree;
  python():Promise<string|undefined>;
  readConfig():Promise<unknown>;
  writeConfig(value:unknown):Promise<void>;
}
export type NativeReferenceStructure = {
  bodies:Array<{name:string;features:Array<{name:string;type:string}>}>;
  parameters:Array<{name:string;value:string}>;
  warnings:string[];
};
interface NativeProvider {
  inspectReference?(input:{bytes:Buffer}):Promise<{step:Buffer;structure:NativeReferenceStructure}>;
  settings(action:string, body:unknown):Promise<object>;
  actions(input?:NativeInput):Promise<{offers:NativeAction[];warnings:string[]}>;
  exportModel(action:string, input:NativeInput|undefined, parameters:Record<string,unknown>):Promise<Buffer>;
  saveCopy(file:string):Promise<string|null|undefined>;
}
type Installed = {id:string;version:string;generation:string;format:string;actionFormats:Map<string,string>;enabled:boolean;settings:object;entry:string;config:string};
/** A request crossed an installation change. No provider method was started. */
export class NativePluginConflict extends HttpError {
  constructor() {
    super(409,tr('插件正在更新或已更换，请稍后刷新重试。','The plugin is updating or has changed. Refresh and try again.'));
  }
}
const validId = /^[a-z][a-z0-9-]{0,63}$/;
const missing = () => new HttpError(404,tr('未安装此导出插件。','This export plugin is not installed.'));
const stale = () => new HttpError(409,tr('模型或构建记录已变化，请重新打开导出菜单。','The model or build record changed. Reopen the export menu.'));

// A fresh input owns its STEP buffer. Probe and conversion must see the same
// record as the token calculation, even if a workspace manifest is replaced.
const records = new WeakMap<Buffer,{root:string;source:string;archive?:string;readPublished?:NativeInput['readPublished'];record:ReturnType<typeof modelRecord>;plate?:ReturnType<typeof plateSpec>}>();
export const selectedRecord:typeof modelRecord = (root,source,bytes,archive,readPublished) => {
  const cached = records.get(bytes);
  if (cached && cached.root===root && cached.source===source && cached.archive===archive && cached.readPublished===readPublished) return cached.record;
  const record = modelRecord(root,source,bytes,archive,readPublished,true);
  records.set(bytes,{root,source,archive,readPublished,record});
  return record;
};

const selectedPlate:typeof plateSpec = (root,source,bytes,archive)=>{
  const cached=records.get(bytes);
  if (!cached || cached.root!==root || cached.source!==source || cached.archive!==archive)
    return plateSpec(root,source,bytes,archive);
  return cached.plate ??= plateSpec(root,source,bytes,archive);
};

async function stepToken({root,source,bytes,archive,revision,readPublished,componentIdentity}:NativeInput) {
  const record = await selectedRecord(root,source,bytes,archive,readPublished);
  // A live assembly plate can have a separate workspace sidecar. Freeze its
  // interpreted dimensions with this buffer before releasing the component lock.
  const plate=componentIdentity && !readPublished ? await selectedPlate(root,source,bytes,archive) : undefined;
  // The manifest covers the graph, tree and stock bytes. A private publication pin
  // can expire independently, changing which observations the provider may use.
  const {manifest,manifestInfo:_info,design:_design,tree:_tree,observedStock,observedPrismStock,...evidence}=record ?? {};
  const selection=[root,source,archive,revision,componentIdentity,bytes.length,evidence,observedStock?.node,observedPrismStock?.node,plate];
  return createHash('sha256').update(JSON.stringify(selection)).update(bytes).update(manifest ?? '').digest('hex');
}

/** Request-local component proofs. Never retain the full set of STEP buffers. */
export type AssemblyReads = {
  includeHidden:boolean;
  hiddenCount:number;
  acquire:(component:NativeComponent)=>Promise<{id:string;partId:string;release?:()=>void}>;
  used:Map<string,{id:string;component:NativeComponent;token:string}>;
};

async function selectionToken(input:NativeInput, reads?:AssemblyReads, deferHidden=!!reads) {
  const resolve = input.resolveComponent;
  if (!resolve) return stepToken(input);
  // Pinned leaves already identify immutable snapshots in the assembly bytes.
  // Keep only digests for live definitions, never all their STEP buffers.
  const live = new Map<string,string>();
  const allowed = new Set<string>();
  const key = (c:NativeComponent)=>JSON.stringify([c.part,c.path,c.partId,c.revision]);
  const invalid = new HttpError(422,tr('装配文件无效，请检查组件列表。','Invalid assembly file. Check the component list.'));
  let doc;
  try { doc = JSON.parse(input.bytes.toString('utf8')); } catch { throw invalid; }
  if (!Array.isArray(doc?.components)) throw invalid;
  const pending = doc.components;
  let count = 0;
  while (pending.length) {
    if (count+pending.length>200) throw invalid;
    count++;
    const component = pending.pop();
    if (!component || typeof component!=='object') throw invalid;
    if (Array.isArray(component.children)) {
      if (component.children.length>200) throw invalid;
      pending.push(...component.children);
    }
    else {
      const definition=key(component);
      const deferred=deferHidden && component.visible===false;
      if (deferred && reads) reads.hiddenCount++;
      if (!deferred || reads?.includeHidden) allowed.add(definition);
      // The visibility choice is made after the menu opens. An omitted reference
      // may be unavailable and must never be read just to produce a menu token.
      if (!deferred && component.revision===undefined && !live.has(definition))
        live.set(definition,await stepToken(await resolve(component)));
    }
  }
  input.resolveComponent = async ({part,path,partId,revision})=>{
    const component={part,path,partId,revision}, definition=key(component);
    if (!allowed.has(definition)) throw stale();
    const lock=await reads?.acquire(component);
    try {
      const leaf=await resolve(component);
      if (lock && leaf.componentIdentity?.partId!==lock.partId) throw stale();
      const previous=reads?.used.get(definition);
      const expected=previous?.token ?? live.get(definition);
      if (reads || expected!==undefined) {
        const token=await stepToken(leaf);
        if (expected!==undefined && token!==expected) throw stale();
        if (reads && lock && !previous) reads.used.set(definition,{id:lock.id,component,token});
      }
      return leaf;
    } finally { lock?.release?.(); }
  };
  return createHash('sha256').update(JSON.stringify([input.root,input.source,...live])).update(input.bytes).digest('hex');
}

export async function checkSelection(read:()=>Promise<NativeInput|undefined>,expected?:string,reads?:AssemblyReads) {
  try {
    const input = await read();
    if (!input) throw stale();
    const token = await selectionToken(input,reads);
    if (expected!==token) throw stale();
    return {input,token};
  } catch (error) {
    if (expected!==undefined && ((error as NodeJS.ErrnoException).code==='ENOENT' || error instanceof HttpError && [404,422].includes(error.status))) throw stale();
    throw error;
  }
}

let activeCalls=0;
let draining:Promise<void>|undefined;
let finishDrain:(()=>void)|undefined;

/** Stop admission across all workspaces and wait through the last reader's marker cleanup. */
export function drainNativePlugins():Promise<void> {
  return draining ??= new Promise<void>(resolve=>{
    if (activeCalls===0) resolve();
    else finishDrain=resolve;
  });
}

async function releaseReader(marker:string) {
  for (let attempt=0;;attempt++) {
    try { await fs.unlink(marker); return; }
    catch (error) {
      const code=(error as NodeJS.ErrnoException).code;
      if (code==='ENOENT') return;
      if (attempt>=4 || !code || !['EBUSY','EPERM','EACCES'].includes(code)) {
        console.error('CAStudio: could not release native plugin reader',path.basename(marker),code);
        return;
      }
      await delay(25 * 2**attempt);
    }
  }
}

export class NativePlugins {
  private readonly providers = new Map<string,{generation:string;instance:Promise<NativeProvider>}>();
  constructor(private root:string) {}

  private async installed(id:string):Promise<Installed|undefined> {
    if (!validId.test(id)) return;
    const prefix='native-plugins/'+id+'/';
    try {
      const manifest=await jsonRead<Record<string,unknown>|null>(await safePath(this.root,prefix+'provider.json'),null);
      if (!manifest || manifest.apiVersion!==1 || manifest.id!==id || typeof manifest.version!=='string'
        || manifest.entry!=='provider.ts' || manifest.settings!=='client/settings.json'
        || typeof manifest.format!=='string' || !/^[A-Za-z][A-Za-z0-9]{0,15}$/.test(manifest.format)
        || !Array.isArray(manifest.resources)) return;
      const actionFormats = new Map<string,string>();
      if (manifest.actionFormats !== undefined) {
        if (!manifest.actionFormats || typeof manifest.actionFormats!=='object' || Array.isArray(manifest.actionFormats)) return;
        for (const [action,format] of Object.entries(manifest.actionFormats)) {
          if (!validId.test(action) || typeof format!=='string' || !/^[A-Za-z][A-Za-z0-9]{0,15}$/.test(format)) return;
          actionFormats.set(action,format);
        }
      }
      const entry=await safePath(this.root,prefix+'provider.ts');
      const stat=await fs.stat(entry,{bigint:true});
      if (!stat.isFile()) return;
      const generation=[manifest.version,stat.dev,stat.ino,stat.birthtimeNs,stat.mtimeNs,stat.ctimeNs].join(':');
      for (const file of manifest.resources) {
        if (typeof file!=='string' || !/^[\w-]+\.[\w]+$/.test(file)) return;
        if (!(await fs.stat(await safePath(this.root,prefix+'resources/'+file))).isFile()) return;
      }
      const settings=await jsonRead<object|null>(await safePath(this.root,prefix+'client/settings.json'),null);
      if (!settings || typeof settings!=='object' || Array.isArray(settings)) return;
      const config=await safePath(this.root,prefix+'config.json',false);
      const enabled=(await jsonRead(config,null))!==null;
      return {id,version:manifest.version,generation,format:manifest.format,actionFormats,settings,enabled,entry,config};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code==='ENOENT' || error instanceof SyntaxError || error instanceof HttpError) return;
      throw error;
    }
  }

  private async providerIds():Promise<string[]> {
    const directory=await safePath(this.root,'native-plugins',false).catch(error=>{
      if (error instanceof HttpError || error.code==='ENOENT') return;
      throw error;
    });
    if (!directory) return [];
    const folders=await fs.readdir(directory,{withFileTypes:true}).catch(error=>{
      if (error.code==='ENOENT') return [];
      throw error;
    });
    return folders.filter(folder=>folder.isDirectory()).map(folder=>folder.name);
  }

  async list() {
    const ids=await this.providerIds();
    const installed=await Promise.all(ids.map(id=>this.installed(id)));
    return installed.filter((item):item is Installed=>!!item).map(({id,version,enabled,settings})=>({id,version,enabled,settings}));
  }

  async describe(id:string) {
    const item=await this.installed(id);
    return item ? {installed:true,id,version:item.version,enabled:item.enabled,settings:item.settings}
      : {installed:false,enabled:false,state:'not-installed'};
  }

  private async use<T>(id:string,requireEnabled:boolean,generation:string|undefined,run:(item:Installed)=>Promise<T>) {
    if (draining) throw new HttpError(503,tr('工作台正在关闭，请重新启动后重试。','Studio is shutting down. Restart it and try again.'));
    activeCalls++;
    try { return await this.withReader(id,requireEnabled,generation,run); }
    finally { if (--activeCalls===0) finishDrain?.(); }
  }

  // The installer creates its gate before scanning readers. Publish first so
  // at least one side sees the other, even during an atomic directory swap.
  private async withReader<T>(id:string,requireEnabled:boolean,generation:string|undefined,run:(item:Installed)=>Promise<T>) {
    if (!validId.test(id)) throw missing();
    const directory=await safePath(this.root,'native-plugins').catch(error=>{
      if (error.code==='ENOENT' || error instanceof HttpError) throw missing();
      throw error;
    });
    const marker=path.join(directory,`.running-${id}.${process.pid}.${randomUUID()}`);
    const reader=await fs.open(marker,'wx',0o600);
    try {
      await reader.close();
      if (await fs.lstat(path.join(directory,'.updating-'+id)).catch(error=>{
        // An open Windows delete-on-close gate may deny even a metadata query.
        if (['EPERM','EACCES','EBUSY'].includes(error.code)) throw new NativePluginConflict();
        if (error.code!=='ENOENT') throw error;
      })) throw new NativePluginConflict();
      const item=await this.installed(id);
      if (generation!==undefined && generation!==item?.generation) throw new NativePluginConflict();
      if (!item) { this.providers.delete(id); throw missing(); }
      if (requireEnabled && !item.enabled) throw new HttpError(409,tr('请先启用导出插件。','Enable the export plugin first.'));
      return await run(item);
    } finally {
      await releaseReader(marker);
    }
  }

  /** A loaded handle may outlive export preparation. Reacquire on each call before touching provider code. */
  async load(id:string, requireEnabled=true) {
    return this.use(id,requireEnabled,undefined,async item=>{
      let cached=this.providers.get(id);
      if (cached?.generation!==item.generation) {
        cached={generation:item.generation,instance:this.create(item)};
        this.providers.set(id,cached);
      }
      return {provider:await cached.instance,format:item.format,actionFormats:item.actionFormats};
    });
  }

  private async create(item:Installed):Promise<NativeProvider> {
    const host:NativeHost={
      tr, HttpError, plateSpec:selectedPlate, historyRecord, modelRecord:selectedRecord, validateTree, standaloneBorePositions:true,
      nativeKnotPoles:true,
      readConfig:()=>jsonRead(item.config,null),
      writeConfig:value=>jsonWrite(item.config,value),
      python:async()=>{
        const runtime=await jsonRead<{python?:string}>(path.join(this.root,'parametric-runtime.json'),{});
        if (runtime.python) return runtime.python;
        const cadflow=await jsonRead<{executable?:string}>(path.join(this.root,'runtime.json'),{});
        return cadflow.executable ?? process.env.STUDIO_PYTHON;
      },
    };
    const module=await importProvider(item.entry,item.version,item.generation);
    const provider:NativeProvider=await module.createProvider(host);
    const call=<T>(run:()=>Promise<T>,enabled=true)=>this.use(item.id,enabled,item.generation,run);
    return {
      settings:(action,body)=>call(()=>provider.settings(action,body),action==='locate'),
      actions:input=>call(()=>provider.actions(input)),
      exportModel:(action,input,parameters)=>call(()=>provider.exportModel(action,input,parameters)),
      saveCopy:file=>call(()=>provider.saveCopy(file)),
      ...(provider.inspectReference && {inspectReference:input=>call(()=>provider.inspectReference!(input))}),
    };
  }

  async menu(readInput:()=>Promise<NativeInput|undefined>) {
    let input:Promise<NativeInput|undefined>|undefined;
    let token:Promise<string>|undefined;
    let visibleToken:Promise<string>|undefined;
    const offers:Array<NativeAction & {provider:string;format:string;token?:string}>=[];
    const warnings:string[]=[];
    const actionFailures:{provider:string;warningIndex:number}[]=[];
    for (const item of await this.list()) {
      if (!item.enabled) continue;
      let checkingActions=false;
      try {
        const {provider,format,actionFormats}=await this.load(item.id);
        input ??= readInput();
        const selected = await input;
        checkingActions=true;
        const menu=await provider.actions(selected);
        checkingActions=false;
        let notice:string|undefined;
        if (selected && !selected.resolveComponent && /\.st(?:e)?p$/i.test(selected.source) && menu.offers.some(o=>o.source)) {
          const {root,source,bytes,archive,readPublished}=selected;
          const record=await selectedRecord(root,source,bytes,archive,readPublished);
          if (record?.legacyCapture && record.design?.parameters.length)
            notice=tr('仅保留当前尺寸。要联动，请发布本次构建，旧模型需先重建。','Dimensions are fixed. Publish this build to enable links. Rebuild older models first.');
          else if (record?.withheldSurfaceGrid)
            notice=tr('部分曲面坐标公式未核实。请用配套引擎重新构建并发布。','Some surface formulas are unverified. Rebuild with the matching engine and republish.');
        }
        for (const action of menu.offers) {
          if (action.source && !selected) throw stale();
          const caution=action.source && notice
            ? [...new Set([action.caution,notice].filter(Boolean))].join(' ') : action.caution;
          const output=actionFormats.get(action.id) ?? format;
          const deferred=selected?.resolveComponent && item.id==='coserve-catia' && output==='zip';
          offers.push({...action,provider:item.id,format:output,
            ...(caution && {caution}),
            token:!action.source ? undefined : deferred
              ? await (visibleToken ??= selectionToken({...selected!},undefined,true))
              : await (token ??= selectionToken({...selected!}))});
        }
        // The UI deduplicates only exact cautions. Keep shared safety text visible once after combining it.
        warnings.push(...menu.warnings.filter(w=>!notice || !menu.offers.every(o=>o.caution===w)));
      } catch (error) {
        if (checkingActions && error instanceof HttpError)
          actionFailures.push({provider:item.id,warningIndex:warnings.length});
        warnings.push(error instanceof HttpError ? error.message : tr('导出插件检查失败。','Export plugin check failed.'));
      }
    }
    return {offers,warnings,...(actionFailures.length && {actionFailures})};
  }
}
