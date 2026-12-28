/**
 * Saves client-generated exports (mesh files from the viewer, copies of STEP files) into the current part.
 *
 * POST /api/projects/:id/exports?format=glb|stl|obj|step&name=<base name>   body: application/octet-stream
 *   -> 201 { path: 'exports/<format>/<timestamp>/<name>.<format>', name, size }
 * Native providers publish project files through the same history and event flow.
 * A source-backed CATIA part can report samplingTolerance and boundaryVerification independently.
 * The JSON receipt and response retain only reported evidence. Sampling limits do not measure error.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Express, NextFunction, Request, Response } from 'express';
import express from 'express';
import type { Events } from './events.js';
import { tr } from '../shared/i18n.js';
import { knownDimensionTarget } from '../shared/native-history.js';
import { isNativeBoundaryVerification, isNativeSamplingTolerance, type NativeAssemblySummary, type NativeBoundaryVerification, type NativeSamplingTolerance } from '../shared/types.js';
import type { History } from './history.js';
import { frozenPublication } from './design-context.js';
import { checkSurfaceUses, publishNativeReceipt } from './native-receipt.js';
import { ASSEMBLY_FILE, foreignTopLevel, HttpError, rootOf, safePath, type Store } from './storage.js';
import { publication } from './assembly.js';
import { checkSelection, selectedRecord, NativePlugins, type AssemblyReads, type NativeBore, type NativeComponent, type NativeHistoryFeature, type NativeInput,
  type NativeParameterLinks, type NativeReferenceFrame, type NativeSurfacePoints, type NativeSurfaceUse, type NativeWorkplane } from './native-plugins.js';
import { manifestReader, nativeExport, nativeStatus } from './native-export.js';
import { referenceFileRoute } from './reference-file.js';
import { catpartSource, experimentalCatpart, labConfig, profileRefusal } from './experimental-catpart.js';

export const exportFormats = ['glb', 'stl', 'obj', 'step'] as const;
export const maxExportBytes = 128 * 1024 * 1024;
const signatures: Record<string, (bytes: Buffer) => boolean> = {
  glb: bytes => bytes.subarray(0, 4).toString('latin1') === 'glTF',
  step: bytes => bytes.subarray(0, 512).includes('ISO-10303-21'),
};

type Modify = <T>(id: string, action: () => Promise<T>) => Promise<T>;
export function exportRoutes(app: Express, store: Store, history: History, modify: Modify, events: Events, options: { maxBytes?: number; settingsToken?: string } = {}) {
  const limit = options.maxBytes ?? maxExportBytes;
  const plugins = new NativePlugins(store.root);
  referenceFileRoute(app, store, plugins, limit);
  const lab = labConfig();
  // One writer configuration and projects root per route registration.
  const pendingProfiles = new Map<string,Promise<string>>();
  let pendingStatus:ReturnType<typeof nativeStatus>|undefined;
  app.get('/api/native-plugins', async (_req,res) => { res.json(await plugins.list()); });
  app.get('/api/native-plugins/:id', async (req,res) => { res.json(await plugins.describe(req.params.id)); });
  app.post('/api/native-plugins/:id/:action', async (req,res) => {
    const {id,action} = req.params;
    const desktop = !!options.settingsToken && req.get('x-studio-settings') === options.settingsToken;
    if (action==='show-paths' && !desktop) throw new HttpError(403,tr('请使用桌面端。','Use the desktop app.'));
    if (!req.is('application/json') || !['status','detect','test','enable','disable','browse','locate','show-paths'].includes(action)
        || (action==='show-paths' && (!req.body || typeof req.body!=='object' || Array.isArray(req.body) || Object.keys(req.body).length)))
      throw new HttpError(400, tr('无效的插件操作', 'Invalid plugin action'));
    const {provider} = await plugins.load(id,action==='locate');
    const result = await provider.settings(action,req.body);
    if (!desktop && action==='detect' && 'showPathsLabel' in result) {
      const {showPathsLabel, ...publicStatus} = result;
      res.json(publicStatus);
      return;
    }
    res.json(result);
  });
  app.post('/api/projects/:id/native-export/save-copy', async (req,res) => {
    const {path:source,provider:id} = req.body ?? {};
    if (typeof id !== 'string' || typeof source !== 'string' || !/^exports\/\w+\/\d+\/[^/\\:]+$/.test(source))
      throw new HttpError(400,tr('请选择已导出的文件。','Choose an exported file.'));
    await store.project(req.params.id);
    const {provider,format,actionFormats} = await plugins.load(id);
    if (![format,...actionFormats.values()].some(ext=>source.startsWith('exports/'+ext+'/') && source.endsWith('.'+ext)))
      throw new HttpError(400,tr('导出文件格式错误。','Incorrect export format.'));
    const file = await safePath(store.workspace(req.params.id),source);
    res.json({path:await provider.saveCopy(file)});
  });
  async function currentPublication(id: string, source: string) {
    const releases = await history.publications(id);
    return releases[0]?.formats.includes(source) ? releases : undefined;
  }
  async function publishedInput(id:string, source:string) {
    const releases = await currentPublication(id,source);
    if (!releases) return {};
    const frozen = await frozenPublication(history,id,releases[0],releases);
    return {archive:frozen.release.archive,revision:frozen.release.id,readPublished:manifestReader(frozen,store.workspace(id),source)};
  }
  async function catpartMenu(input:NativeInput|undefined) {
    const candidate = input ? await catpartSource(input,store.projectsDir) : undefined;
    const catpartRefusal = candidate && lab ? await profileRefusal(lab,candidate,pendingProfiles).catch((error:unknown)=>{
      if (!(error instanceof HttpError) || error.status!==503) throw error;
      // profileRefusal replaces interpreter diagnostics with a localized message.
      return {code:'preflight-unavailable',message:error.message,alternatives:['STEP']};
    }) : undefined;
    return {part:catpartRefusal ? undefined : candidate,catpartRefusal};
  }
  app.get('/api/projects/:id/native-export', async (req,res) => {
    const {id} = req.params;
    await store.project(id);
    const source = String(req.query.path || '');
    if (!/\.(step|stp)$/i.test(source)) throw new HttpError(400,tr('请选择 STEP 源文件', 'Choose a STEP source file'));
    // stepInput already checks the path. Without a writer we still require a safe selection.
    const input = lab ? await stepInput(id,source) : undefined;
    if (!input) await safePath(store.workspace(id),source);
    pendingStatus ??= nativeStatus().finally(()=>{pendingStatus=undefined;});
    const [status,{part,catpartRefusal}] = await Promise.all([pendingStatus,catpartMenu(input)]);
    res.json({...status,experimentalCatpart:part?.token,catpartKind:part?.kind,catpartRefusal,
      sheetCount:part?.sheetPaths?.length,
      unsupportedProfile:catpartRefusal && catpartRefusal.code!=='preflight-unavailable' ? true : undefined,
      catpartLinksWithheld:part?.kind==='solid' && part.legacyCapture && part.parameters.length ? true : undefined,
      catpartBundled:lab?.bundled===true || undefined,
      catpartConfigured:lab ? true : undefined,referenceSkeleton:part && !part.fixedHistory ? lab?.skeleton : undefined});
  });
  async function stepInput(id:string, source:unknown, liveComponent=false):Promise<NativeInput> {
    if (typeof source !== 'string' || !/\.(step|stp)$/i.test(source))
      throw new HttpError(400,tr('请选择 STEP 源文件','Choose a STEP source file'));
    const root = store.workspace(id);
    const file = await safePath(root,source);
    if ((await fs.stat(file)).size > maxExportBytes) throw new HttpError(413,tr('STEP 文件超过 128 MB','STEP file exceeds 128 MB'));
    // A component without a revision pin explicitly follows the workspace, including draft edits.
    const bytes = await fs.readFile(file);
    if (!liveComponent) return {root,source,bytes,...await publishedInput(id,source)};
    const current = (await currentPublication(id,source))?.[0];
    return {root,source,bytes,archive:current?.archive,revision:current?.id};
  }
  // Published selections pin a revision. For unpublished documents undo can
  // restore the same bytes, so also bind the last history transition.
  const lastRestore = async (project:string) => (await history.list(project)).find(r=>r.kind==='before-restore')?.id;
  async function inputFor(id:string, source:unknown):Promise<NativeInput|undefined> {
    if (source === undefined) return;
    if (source !== ASSEMBLY_FILE) return stepInput(id,source);
    const root = store.workspace(id), file = await safePath(root,source);
    if ((await fs.stat(file)).size > 1024*1024) throw new HttpError(413,tr('装配文件超过 1 MB','Assembly file exceeds 1 MB'));
    const resolveComponent = async (component:NativeComponent):Promise<NativeInput> => {
      const {part:slug,path:relative,partId,revision}=component;
      if (typeof relative!=='string' || !/\.(step|stp)$/i.test(relative) || (partId===undefined)!==(revision===undefined))
        throw new HttpError(422,tr('子件需要 STEP 文件和完整的修订引用','A component needs a STEP file and a complete revision reference'));
      if (revision!==undefined) {
        const {part,release}=await publication(history,rootOf(id),slug,partId!,revision);
        if (!release.formats.includes(relative)) throw new HttpError(409,tr('此修订未发布指定模型','Model missing from the pinned publication'));
        const frozen=await frozenPublication(history,part.id,release,release.restoredFrom ? await history.publications(part.id) : [release]);
        const bytes=await frozen.selected.file(relative);
        if (bytes.length>maxExportBytes) throw new HttpError(413,tr('子件超过 128 MB','Component exceeds 128 MB'));
        const readPublished=manifestReader(frozen,store.workspace(part.id),relative);
        return {root:store.workspace(part.id),source:relative,archive:release.archive,revision:release.id,componentIdentity:{partId:partId!},bytes,readPublished};
      }
      const part=(await store.parts(rootOf(id))).find(p=>p.slug===slug);
      if (!part) throw new HttpError(404,tr('找不到装配引用的零件','Assembly component not found'));
      if (!part.partId || foreignTopLevel(part.id).has(relative.split(/[\\/]/)[0].toLowerCase()))
        throw new HttpError(409,tr('请直接引用对应零件的模型。','Reference the model in its own part.'));
      const input=await stepInput(part.id,relative,true);
      input.componentIdentity={partId:part.partId,restore:input.revision ? undefined : await lastRestore(part.id)};
      return input;
    };
    return {root,source,bytes:await fs.readFile(file),resolveComponent};
  }
  app.get('/api/projects/:id/native-export/actions', async (req,res) => {
    const {id} = req.params;
    await store.project(id);
    res.json(await plugins.menu(()=>inputFor(id,req.query.path)));
  });
  app.post('/api/projects/:id/native-export', async (req,res) => {
    const {id} = req.params;
    const {path:source,provider,action,parameters={},format:requested,token,referenceSkeleton} = req.body ?? {};
    const experimental = provider === undefined && requested === 'experimental-catpart';
    if (referenceSkeleton !== undefined && (!experimental || typeof referenceSkeleton !== 'boolean'))
      throw new HttpError(400,tr('无效的参考骨架选项。','Invalid reference skeleton option.'));
    if (provider === undefined
      ? (experimental ? !lab || typeof token !== 'string' : requested !== 'FCStd') || typeof source !== 'string' || !/\.(step|stp)$/i.test(source)
      : typeof provider !== 'string' || typeof action !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(action)
        || (source !== undefined && typeof source !== 'string') || !parameters || typeof parameters !== 'object' || Array.isArray(parameters))
      throw new HttpError(400,tr('无效的导出请求','Invalid export request'));
    const {partId} = await store.project(id);
    const plugin = provider === undefined ? undefined : await plugins.load(provider);
    const format = plugin ? plugin.actionFormats.get(action) ?? plugin.format : experimental ? 'CATPart' : 'FCStd';
    const name = (source ? path.parse(source).name : action)+(experimental && lab?.bundled!==true ? '.experimental.' : '.')+format;
    const relative = 'exports/'+format+'/'+Date.now()+'/'+name;
    let evidence:Omit<Awaited<ReturnType<typeof experimentalCatpart>>,'bytes'>|undefined;
    let method:string|undefined;
    let boundaryVerification:NativeBoundaryVerification|undefined;
    let samplingTolerance:NativeSamplingTolerance|undefined;
    let invalidTolerance=false;
    let invalidBoundary=false;
    let invalidMethod=false;
    let parameterLinks:NativeParameterLinks|undefined;
    let reconstructedBores:NativeBore[]|undefined;
    let historyFeatures:NativeHistoryFeature[]|undefined;
    let surfaceUses:NativeSurfaceUse[]|undefined;
    let surfacePoints:NativeSurfacePoints[]|undefined;
    let seamConflictCount:number|undefined;
    let tangentPoleCount:number|undefined;
    const catia=provider==='coserve-catia';
    const canChooseSeam=catia && format==='CATPart' && source && source!==ASSEMBLY_FILE &&
      (action==='surface-native' || action==='control-net');
    if (catia && parameters.seamMode!==undefined && (!canChooseSeam || (parameters.seamMode!==0 && parameters.seamMode!==1)))
      throw new HttpError(400,tr('无效的相切共边选项。','Invalid tangent seam option.'));
    const tangentRequested=canChooseSeam && parameters.seamMode===1;
    let referenceFrames:NativeReferenceFrame[]|undefined;
    let unrepresentedWorkplanes:NativeWorkplane[]|undefined;
    let assemblySummary:NativeAssemblySummary|undefined;
    let historyWarning:string|undefined;
    let savedHistory=false;
    const root = store.workspace(id);
    const changed = () => new HttpError(409,tr('零件已更换或恢复，请重新打开导出菜单。','The part was replaced or restored. Reopen the export menu.'));
    // The callback acquires synchronously before its first await. Never replay
    // business errors, and never wait for one writer while holding another.
    async function whenIdle<T>(ids:ReadonlySet<string>, start:()=>T):Promise<T> {
      let busy=store.busyWriter(ids);
      if (busy && !res.destroyed) {
        const disconnect=new AbortController();
        const onClose=()=>disconnect.abort();
        res.once('close',onClose);
        const signal=AbortSignal.any([disconnect.signal,AbortSignal.timeout(30_000)]);
        try {
          while (busy && !signal.aborted) {
            await store.waitForWriter(busy,signal);
            busy=store.busyWriter(ids);
          }
        } finally { res.off('close',onClose); }
        if (signal.aborted || busy) throw new HttpError(409,tr('项目写入等待已结束，未保存导出文件。',
          'The wait for project access ended. The export was not saved.'));
      }
      if (res.destroyed) throw new HttpError(409,tr('导出连接已断开。','Export connection closed.'));
      return start();
    }
    const assembly:AssemblyReads|undefined = catia && format==='zip' && source===ASSEMBLY_FILE ? {
      includeHidden:parameters.includeHidden===1,hiddenCount:0,used:new Map(),
      acquire:async ({part:slug,partId:pin,revision})=>{
        const part=(await store.parts(rootOf(id))).find(p=>p.slug===slug);
        if (!part?.partId) throw changed();
        const identity={id:part.id,partId:part.partId};
        // Pinned reads use revision files only. Publication still takes every
        // component lock, including pins, before checking the private evidence.
        if (revision!==undefined) {
          if (pin!==part.partId || res.destroyed) throw changed();
          return identity;
        }
        return whenIdle(new Set([part.id]),()=>({...identity,release:store.acquire(part.id)}));
      },
    } : undefined;
    const pendingExport = await modify(id,async () => {
      let bytes:Buffer, selectedToken:string|undefined;
      if (experimental && lab) {
        const config = {...lab,skeleton:referenceSkeleton ?? lab.skeleton};
        const {bytes:part,...receipt} = await experimentalCatpart(store.projectsDir,config,()=>stepInput(id,source),token,limit);
        bytes = part;
        evidence = receipt;
        historyFeatures = receipt.historyFeatures;
        parameterLinks = receipt.parameterLinks;
      } else if (plugin) {
        const read = ()=>inputFor(id,source);
        const selection = source===undefined && token===undefined ? undefined : await checkSelection(read,token,assembly);
        if (selection?.input.resolveComponent && format==='zip') {
          selection.input.reportAssembly = summary=>{
            if (!summary) return;
            const {localSegments,localSegmentOccurrences,manualBoreOccurrences,reportedUnboundParameters} = summary;
            const counts = {localSegments,localSegmentOccurrences,manualBoreOccurrences,reportedUnboundParameters};
            if (!Object.values(counts).every(n=>Number.isSafeInteger(n) && n>=0) ||
                Boolean(localSegments)!==Boolean(localSegmentOccurrences)) return;
            assemblySummary = counts;
            const {visibility,hiddenCount}=summary;
            if (assembly && assembly.hiddenCount>0 && hiddenCount===assembly.hiddenCount &&
                ((visibility==='visible-only' && parameters.includeHidden===0) ||
                 (visibility==='keep-hidden' && parameters.includeHidden===1))) {
              assemblySummary.visibility=visibility;
              assemblySummary.hiddenCount=hiddenCount;
            }
            const labels = (a:string[])=>Array.isArray(a) && a.length>0 && a.every(s=>typeof s==='string' && s.length>0);
            const preview = summary.parameterGroups;
            if (summary.parameterGroupsOmitted===true) assemblySummary.parameterGroupsOmitted = true;
            else if (Array.isArray(preview) && preview.length) {
              if (preview.every(g=>g && Object.keys(g).every(k=>['file','paths','method','parameters','surfaceEdit','unboundParameters','blindHoles'].includes(k)) &&
                  typeof g.file==='string' && g.file && labels(g.paths) &&
                  (g.method===undefined || (typeof g.method==='string' && /^[a-z][a-z0-9-]{0,63}$/.test(g.method))) &&
                  (g.surfaceEdit===undefined || g.surfaceEdit==='plugin-rebuild') &&
                  (g.unboundParameters===undefined || labels(g.unboundParameters)) &&
                  (g.blindHoles===undefined || labels(g.blindHoles)) &&
                  Array.isArray(g.parameters) && (g.parameters.length || g.unboundParameters || g.surfaceEdit || g.blindHoles) &&
                  g.parameters.every(p=>p && Object.keys(p).length===2 && typeof p.name==='string' && p.name.trim() &&
                    typeof p.root==='string' && p.root.trim())) &&
                  new Set(preview.map(g=>g.file.toLowerCase())).size===preview.length &&
                  new Set(preview.flatMap(g=>g.paths)).size===preview.reduce((n,g)=>n+g.paths.length,0) &&
                  preview.reduce((n,g)=>n+(g.unboundParameters?.length ?? 0),0)===reportedUnboundParameters &&
                  Buffer.byteLength(JSON.stringify(preview))<=1536) assemblySummary.parameterGroups = preview;
              else assemblySummary.parameterGroupsOmitted = true;
            }
            const groups = summary.localBoreGroups;
            if (!localSegments || !Array.isArray(groups)) return;
            if (groups.every(g=>g && Object.keys(g).length===3 && typeof g.file==='string' && g.file &&
                labels(g.paths) && labels(g.holes)) && groups.flatMap(g=>g.paths).length===localSegmentOccurrences &&
                groups.flatMap(g=>g.holes).length===localSegments) assemblySummary.localBoreGroups = groups;
          };
        } else if (selection && !selection.input.resolveComponent) {
          selection.input.reportMethod = value=>{
            if (typeof value==='string' && /^[a-z][a-z0-9-]{0,63}$/.test(value)) method = value;
            else invalidMethod=true;
          };
          selection.input.reportLinks = ({linked,unbound})=>{
            parameterLinks = {linked:linked.map(({name,root,label})=>({name,root,
              ...(typeof label==='string' && label.trim() && {label})})),unbound:[...unbound]};
          };
          selection.input.reportBores = bores=>{
            if (bores.length) reconstructedBores = bores;
          };
          selection.input.reportHistory = features=>{
            if (features.length) historyFeatures = features;
          };
          if (provider==='coserve-catia' && format==='CATPart') {
            selection.input.reportSamplingTolerance = value=>{
              const limits={...value};
              if (samplingTolerance || Array.isArray(value) || !isNativeSamplingTolerance(limits)) invalidTolerance=true;
              else samplingTolerance=limits;
            };
            selection.input.reportBoundaryVerification = verified=>{
              const proof={...verified};
              if (boundaryVerification || Array.isArray(verified) || !isNativeBoundaryVerification(proof)) invalidBoundary=true;
              else boundaryVerification=proof;
            };
            selection.input.reportSurfaceUses = (uses,points)=>{
              surfaceUses=uses;
              surfacePoints=points;
            };
          }
          selection.input.reportFrames = (frames,missing)=>{
            if (!frames.length) return;
            referenceFrames = frames;
            if (missing?.length) unrepresentedWorkplanes = missing;
          };
        }
        const convert = async () => {
          const result = await plugin.provider.exportModel(action,selection?.input,parameters);
          if (invalidBoundary) throw new HttpError(502,tr('原生边复核证明无效或重复。','Invalid or duplicate native boundary verification.'));
          if (invalidTolerance || (samplingTolerance && boundaryVerification && !isNativeSamplingTolerance(samplingTolerance,boundaryVerification)))
            throw new HttpError(502,tr('采样容差无效、重复或与原生边复核不符。','Invalid or duplicate sampling limits, or a mismatch with native edge verification.'));
          return result;
        };
        // Assembly definitions are captured on demand. Standalone unpublished
        // parametric archives can still read a live plate sidecar.
        const standalone=catia && !selection && (action==='skeleton' || action==='layout');
        const part=catia && format==='CATPart' && selection && !selection.input.resolveComponent &&
          (selection.input.readPublished || !/^parametric\/exports\//i.test(selection.input.source));
        if (standalone || assembly || part) {
          if (!partId || (await store.project(id)).partId!==partId) throw changed();
          return {convert,token:selection?.token,revision:selection?.input.revision,
            document:assembly && selection && Buffer.from(selection.input.bytes),
            restore:selection?.input.revision ? undefined : await lastRestore(id)};
        }
        bytes = await convert();
        selectedToken = selection?.token;
      } else {
        const {archive,readPublished} = await publishedInput(id,source);
        bytes = await nativeExport(root,source,'FCStd',archive,readPublished);
      }
      await publish(bytes,selectedToken);
    });
    if (pendingExport) {
      const bytes = await pendingExport.convert();
      if (res.destroyed) return;
      const writers=new Set([id]);
      if (assembly) {
        if (!assembly.used.size) throw new HttpError(502,tr('总成没有已核实的子件。','The assembly has no verified components.'));
        for (const leaf of assembly.used.values()) writers.add(leaf.id);
      }
      const committed=await whenIdle(writers,async () => {
        const releases:Array<()=>void>=[];
        try {
          for (const writer of writers) if (writer!==id) releases.push(store.acquire(writer));
          return await modify(id,async () => {
            if ((await store.project(id)).partId!==partId ||
                (!pendingExport.revision && await lastRestore(id)!==pendingExport.restore)) throw changed();
            if (!assembly) return publish(bytes,pendingExport.token,true);
            const current=await inputFor(id,source);
            if (!current?.resolveComponent || !pendingExport.document?.equals(current.bytes)) throw changed();
            const resolve=current.resolveComponent;
            for (const {component,token} of assembly.used.values()) {
              if (res.destroyed) return false;
              await checkSelection(()=>resolve(component),token);
            }
            return publish(bytes,undefined,true);
          });
        } finally { for (const release of releases) release(); }
      });
      if (!committed) return;
    }
    async function publish(bytes:Buffer, selectedToken?:string, detached=false) {
      if (bytes.length > limit) throw new HttpError(413, tr('导出文件过大', 'Export file is too large'));
      const target = await safePath(root,relative,false);
      const checked = selectedToken ? await checkSelection(()=>inputFor(id,source),selectedToken) : undefined;
      if (catia && (action==='stock-prism' || method==='stock-prism' || historyFeatures?.some(row=>row.kind==='stock'))) {
        const first=historyFeatures?.[0], input=checked?.input;
        const stock=input?.revision && !input.resolveComponent
          ? (await selectedRecord(input.root,input.source,input.bytes,input.archive,input.readPublished))?.observedPrismStock : undefined;
        if (action!=='stock-prism' || format!=='CATPart' || invalidMethod || (method!==undefined && method!==action) ||
            !stock || first?.kind!=='stock' || first.step!==1 || first.sourceId!==stock.node ||
            typeof first.label!=='string' || !first.label.trim() || first.treeName!==first.label ||
            !Array.isArray(first.placements) || !first.placements.every(p=>typeof p==='string' && p.trim()) ||
            (first.driverInputs!==undefined && (!Array.isArray(first.driverInputs) || first.driverInputs.length)) ||
            Object.entries(first).some(([key,value])=>value!==undefined &&
              !['step','kind','sourceId','label','treeName','placements','driverInputs'].includes(key)) ||
            historyFeatures!.slice(1).some(row=>row.kind==='stock' || row.step===1 || row.sourceId===stock.node))
          throw new HttpError(502,tr('导入基体与已发布的建模记录不符。','Imported stock does not match the published design record.'));
      }
      if ((experimental || provider==='coserve-catia') &&
        historyFeatures?.some(row=>row.driverInputs?.some(input=>input.target!==undefined && !knownDimensionTarget(input.target))))
        throw new HttpError(422,tr('无法确认导出的尺寸用途，请核对工作台与写入器版本。',
          'Unsupported dimension target. Check the Studio and writer versions.'));
      if ((surfaceUses || surfacePoints) && checked) {
        const input=checked.input;
        const record=surfaceUses?.length ? await selectedRecord(input.root,input.source,input.bytes,input.archive,input.readPublished) : undefined;
        seamConflictCount=checkSurfaceUses(surfaceUses ?? [],method ?? action,parameterLinks,record?.legacyCapture ? undefined : record?.design,surfacePoints,action);
        if (surfacePoints?.[0]?.knotPoles) {
          const observed=new Set(record?.observedParameters);
          // A restored publication uses the original manifest and the selected revision pin.
          if (invalidMethod || !input.revision ||
              record?.observedAnalysis!==4 || record.observedControlAnalysis!==2 || record.observedSurfaceGridAnalysis!==1 ||
              record.issue || record.capture || record.legacyCapture || record.withheldSurfaceGrid ||
              !parameterLinks?.linked.every(d=>observed.has(d.name)) || historyFeatures || reconstructedBores || referenceFrames)
            throw new HttpError(502,tr('平滑节点与导出记录不一致。','Smooth knots do not match the export record.'));
        }
        tangentPoleCount=surfacePoints?.reduce((sum,p)=>sum+(p.tangentPoles?.length ?? 0),0) || undefined;
        if (tangentPoleCount) {
          const observed=new Set(record?.observedParameters);
          // Only the provider can identify and verify a saved tangent group.
          // Rebuild takes its evidence from the reported poles, never a caller flag.
          if ((!tangentRequested && action!=='rebuild-net') || (method ?? action)!==action || !input.revision ||
              record?.observedControlAnalysis!==2 || record.issue || record.capture || record.legacyCapture ||
              !parameterLinks?.linked.every(d=>observed.has(d.name)) || historyFeatures || reconstructedBores)
            throw new HttpError(502,tr('相切控制点与导出记录不一致。','Tangent poles do not match the export record.'));
        }
        if (seamConflictCount && (!input.revision || record?.issue || record?.capture ||
            (action!=='control-net' && action!=='rebuild-net') || (method!==undefined && method!==action)))
          throw new HttpError(502,tr('接缝冲突与导出记录不一致。','Seam conflicts do not match the export record.'));
      }
      if (tangentRequested && !tangentPoleCount)
        throw new HttpError(502,tr('未收到相切控制点证明。','Missing tangent pole evidence.'));
      const receipt = evidence
        ? {version:1,writer:'experimental-catpart',file:name,source,...evidence,
           skeletonDrivesSolid:evidence.referenceSkeleton ? false : undefined}
        : checked && (method || boundaryVerification || samplingTolerance || parameterLinks || reconstructedBores || historyFeatures || referenceFrames || surfacePoints)
          ? {version:1,file:name,provider,action,method,boundaryVerification,samplingTolerance,source:checked.input.source,revision:checked.input.revision,
             sourceSha256:createHash('sha256').update(checked.input.bytes).digest('hex'),parameterLinks,reconstructedBores,
             historyFeatures,surfaceUses,surfacePoints,referenceFrames,unrepresentedWorkplanes}
          : undefined;
      if (detached && res.destroyed) return false;
      if (receipt || assembly) {
        const folder = path.dirname(target), parent = path.dirname(folder);
        await fs.mkdir(parent,{recursive:true});
        const pending = await fs.mkdtemp(path.join(parent,'.pending-'));
        try {
          const json = receipt && JSON.stringify(receipt,null,2);
          if (json) await fs.writeFile(path.join(pending,name+'.json'),json);
          await fs.writeFile(path.join(pending,name),bytes);
          if (json && format === 'CATPart' && ((provider === 'coserve-catia' && checked?.input.revision)
            || (experimental && evidence?.revision && (historyFeatures || evidence.referenceGrid))))
            await publishNativeReceipt(store,id,relative+'.json',json,bytes,pending,folder);
          else await fs.rename(pending,folder);
        } catch (error) {
          await fs.rm(pending,{recursive:true,force:true});
          throw error;
        }
      } else {
        await fs.mkdir(path.dirname(target),{recursive:true});
        await fs.writeFile(target,bytes,{flag:'wx'});
      }
      // The file (and any receipt) is already published. Neither bookkeeping failure
      // can roll it back, and retrying the export would create another file.
      const warnings:string[]=[];
      try {
        await history.snapshot(id,'导出后 · '+name,'after-save');
        savedHistory=true;
      } catch (error) {
        console.warn('Could not snapshot the published export',error);
        warnings.push(tr('未能记录导出后的历史版本。','Could not save the export history snapshot.'));
      }
      try { await store.touch(id); }
      catch (error) {
        console.warn('Could not update the project timestamp after export',error);
        warnings.push(tr('未能更新项目修改时间。','Could not update the project modification time.'));
      }
      if (warnings.length) historyWarning=warnings.join(' ');
      return true;
    }
    events.emit(id,'artifacts_changed',{});
    if (savedHistory) events.emit(id,'history_changed',{});
    res.status(201).json({path:relative,name,...evidence,historyWarning,method,boundaryVerification,samplingTolerance,parameterLinks,reconstructedBores,historyFeatures,surfaceUses,
      referenceFrames,unrepresentedWorkplanes,assemblySummary,seamConflictCount,tangentPoleCount});
  });
  const body = express.raw({ type: 'application/octet-stream', limit });
  const tooLarge = (error: Error & { type?: string }, _req: Request, _res: Response, next: NextFunction) => next(error.type === 'entity.too.large' ? new HttpError(413, tr(`导出文件不能超过 ${Math.round(limit / 1024 / 1024)} MB`, `Export file cannot exceed ${Math.round(limit / 1024 / 1024)} MB`)) : error);
  app.post('/api/projects/:id/exports', body, tooLarge, async (req: Request, res: Response) => {
    const id = String(req.params.id), format = String(req.query.format);
    if (!(exportFormats as readonly string[]).includes(format)) throw new HttpError(400, tr('不支持这个导出格式', 'This export format is not supported'));
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new HttpError(400, tr('需要导出文件内容（application/octet-stream）', 'Export file content is required (application/octet-stream)'));
    if (signatures[format] && !signatures[format](bytes)) throw new HttpError(400, tr(`文件内容不是有效的 ${format.toUpperCase()}`, `File content is not a valid ${format.toUpperCase()}`));
    const stem = path.basename(String(req.query.name || '')).replace(new RegExp(`\\.${format}$`, 'i'), '').replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^[. ]+/, '').slice(0, 100) || 'model';
    const name = `${stem}.${format}`, relative = `exports/${format}/${new Date().toISOString().replace(/[-:.]/g, '')}/${name}`;
    await store.project(id);
    await modify(id, async () => {
      const target = await safePath(store.workspace(id), relative, false);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes, { flag: 'wx' });
      await history.snapshot(id, `导出后 · ${name}`, 'after-save');
      await store.touch(id);
    });
    events.emit(id, 'artifacts_changed', {}); events.emit(id, 'history_changed', {});
    res.status(201).json({ path: relative, name, size: bytes.length });
  });
}
