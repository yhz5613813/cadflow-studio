/** Read-only design context for the current session target. All model data comes from one frozen publication. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import type { Express } from 'express';
import type { CaptureFeedback, CaptureField } from '../shared/types.js';
import { exactSurfaceSlopes, hasParameterMapping, parseObservedPatterns, withholdDerivedGridRules, type DesignFeature, type DesignRecord } from '../shared/design-record.js';
export type { ObservedPattern } from '../shared/design-record.js';
import { tr } from '../shared/i18n.js';
import { hasParameterLabelCollision } from '../shared/parameter-label.js';
import { declarations, publishedDesign } from './design-diff.js';
import { DESIGN_INLINE_BYTES, InvalidDesignArchive, openDesignManifest, type OpenedDesign } from './design-storage.js';
import { originalPublication, type History } from './history.js';
import { activeBinding } from './relations.js';
import { currentReceiptPath, nativePointer } from './native-receipt.js';
import { HttpError, isPartId, jsonRead } from './storage.js';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const maxBytes = 16 * 1024;

const captureUses: Record<CaptureField,string> = {
  parameters: 'source parameter links',
  control_analysis: 'control-flow dependency analysis',
  surface_grid_analysis: 'surface control grid drivers',
  workplanes: 'workplane references',
  stock: 'native cuts on an imported base',
  prism_stock: 'native edits on a prismatic base',
  patterns: 'native pattern editing',
  exact_slopes: 'exact parameter ratios in driving formulas',
  heading_ids: 'distinguishing features with identical headings',
};

export function captureFields(capture: object | undefined) {
  return (Object.keys(captureUses) as CaptureField[]).filter(key => capture && key in capture &&
    (key !== 'parameters' || ('parameters' in capture && Array.isArray(capture.parameters) && capture.parameters.length)));
}

export function captureFeedback(stepPath:string, sha256:string, retained:CaptureField[], omitted:CaptureField[]): CaptureFeedback {
  return {stepPath, sha256, reason:'publication-size-limit', retained, omitted, missingEvidenceFor:omitted.map(key=>captureUses[key])};
}

export function publishedCaptureFeedback(manifest:Record<string,unknown>, stepPath:string, sha256:string) {
  if (typeof manifest.trim!=='string') return;
  const trim = manifest.trim.split(',');
  const capture = manifest.design_capture;
  const ref = manifest.design_archive;
  const summary = ref && typeof ref === 'object' && 'retained' in ref && Array.isArray(ref.retained) ? ref.retained : undefined;
  const retained = summary ? (Object.keys(captureUses) as CaptureField[]).filter(key=>summary.includes(key))
    : captureFields(capture && typeof capture==='object' ? capture : undefined);
  const omitted = (Object.keys(captureUses) as CaptureField[]).filter(key=>trim.includes(key) && !retained.includes(key))
    .sort((a,b)=>trim.indexOf(a)-trim.indexOf(b));
  if (omitted.length) return captureFeedback(stepPath,sha256,retained,omitted);
}

type Releases = Awaited<ReturnType<History['publications']>>;
export async function frozenPublication(history: History, id: string, release: Releases[number], releases: Releases) {
  const original = originalPublication(release, releases);
  if (!original) throw new HttpError(409, tr('无法找到原始发布记录', 'Original publication is missing or inconsistent'));
  const selected = await history.revisionFiles(id, release.id);
  const origin = original.id === release.id ? selected : await history.revisionFiles(id, original.id);
  // Confirmation retries can freeze edited manifests. Only the original build owns this private pin.
  const verifyScriptStock = async (manifestHash:string, root?:string) => {
    if (root!==undefined && root!==history.store.workspace(id)) return false;
    const file=path.join(history.store.projectRoot(id),original.archive,'run.json');
    const run=await jsonRead<{publishedRevision:string; archivedDesign?:{manifestHash:string}}|null>(file,null);
    return run?.publishedRevision===original.id && run.archivedDesign?.manifestHash===manifestHash;
  };
  const script=original.archive==='builds/'+original.requestId && /^[a-f0-9-]{36}$/.test(original.requestId);
  return {release, original, selected, origin, ...(script && {verifyScriptStock})};
}

export async function frozenDesign(publication: Awaited<ReturnType<typeof frozenPublication>>, input?: {source:string; hash:string; manifest:Buffer; root?:string; opened?:OpenedDesign}) {
  const {release, original, selected, origin} = publication;
  const {archive, primarySource, formats, sources} = release;
  const models = formats.filter(file => /\.(step|stp)$/i.test(file));
  if (models.length !== 1 || !sources.includes(primarySource) || !/\.py$/i.test(primarySource)) return;
  const model = models[0], sidecar = primarySource.replace(/\.py$/i, '.parameters.json');
  if (!original.formats.includes(model) || !original.sources.includes(primarySource)
    || original.sources.includes(sidecar) !== sources.includes(sidecar)) return;
  const notebook = archive.startsWith('parametric/exports/');
  const manifest = notebook ? 'parametric/published.json' : archive + '/studio-build-manifest.json';
  // Verify the original record against the selected revision's restored source, sidecar and STEP.
  if (!origin.hash(manifest) || (input && input.source !== model)) return;
  if (notebook && selected.hash(manifest)!==origin.hash(manifest)) return;
  const bytes = input && !notebook ? input.manifest : await origin.file(manifest);
  if (bytes.length > DESIGN_INLINE_BYTES || (input && !notebook && digest(bytes) !== origin.hash(manifest))) return;
  const modelHash = input?.hash ?? digest(await selected.file(model));
  if (modelHash !== selected.hash(model) || modelHash !== origin.hash(model)) return;
  const sourceBytes = await selected.file(primarySource);
  const sourceHash = digest(sourceBytes);
  const sidecarBytes = sources.includes(sidecar) ? await selected.file(sidecar) : undefined;
  const parametersHash = sidecarBytes && digest(sidecarBytes);
  if (sourceHash !== origin.hash(primarySource) || (parametersHash && parametersHash !== origin.hash(sidecar))) return;
  const design = await publishedDesign(bytes, archive, origin.file, primarySource, sourceHash, modelHash, parametersHash, input?.opened);
  if (!design) return;
  const claim = design.manifest.design_capture;
  const manualStock = !notebook && manualStockCapture(claim,design.record)
    && !origin.hash(sidecar) && !selected.hash(sidecar) && design.manifest.parameters===undefined
    && design.manifest.engine==='cadflow' && design.manifest.design_status==='captured'
    && await publication.verifyScriptStock?.(origin.hash(manifest)!,input?.root) ? claim : undefined;
  // A sidecar or a notebook snapshot of uppercase constants alone does not
  // establish that the source declared sliders before capture was supported.
  const unverifiedGridInputs = claim===undefined && design.record.parameters.length>0 &&
    (notebook ? [design.manifest.saved_parameter_overrides,design.manifest.parameter_overrides].some(overrides=>
      overrides && typeof overrides==='object' && Object.values(overrides).some(value=>typeof value==='number'))
    : !!declarations(primarySource,sourceBytes)?.length);
  return {...design, modelHash, sourceBytes, manualStock, unverifiedGridInputs,
    sidecarParameters:sidecarBytes && !notebook ? declarations(sidecar,sidecarBytes) : undefined};
}

type Capture = {version:1; analysis:4; parameters:string[]};
function captureV4(claim:unknown): claim is Capture {
  return !!claim && typeof claim === 'object' && 'version' in claim && claim.version === 1
    && 'analysis' in claim && claim.analysis === 4
    && 'parameters' in claim && Array.isArray(claim.parameters)
    && claim.parameters.every(name => typeof name === 'string');
}

const stockBytes = 8 * 1024 * 1024;

export function oversizedStock(step:string) {
  const padding = step.endsWith('==') ? 2 : step.endsWith('=') ? 1 : 0;
  return step.length / 4 * 3 - padding > stockBytes;
}

/** Shape only. A stock-only claim still needs a script receipt and frozen publication. */
type StockStep = {node:string;step:string};
export function manualStockCapture(claim:unknown, record:DesignRecord): claim is Capture & ({stock:StockStep}|{prism_stock:StockStep}) {
  if (record.parameters.length || !captureV4(claim) || claim.parameters.length
      || ('stock' in claim) === ('prism_stock' in claim)
      || !Object.keys(claim).every(k=>['version','analysis','parameters','stock','prism_stock','heading_ids','workplanes','patterns'].includes(k))) return false;
  const stock='stock' in claim ? claim.stock : 'prism_stock' in claim && claim.prism_stock;
  return !!stock && typeof stock==='object' && 'node' in stock && typeof stock.node==='string'
    && 'step' in stock && typeof stock.step==='string' && Object.keys(stock).length===2;
}

// Older receipts still describe geometry, but may miss dependencies in
// control flow or loop coefficients. Never infer a current trace.
export function currentCapture(claim: unknown, record?:DesignRecord): claim is Capture {
  return captureV4(claim)
    && (claim.parameters.length > 0 || 'workplanes' in claim ||
      (record?.parameters.length===0 && (!!capturedHeadingIds(claim,record) || 'patterns' in claim)));
}

/** Display evidence only. Callers must still verify the receipt or frozen source
 * and require zero source declarations. Sidecar values never attest to drivers. */
export function sidecarHeadingCapture(claim:unknown, record:DesignRecord,
  sidecar?:readonly {name:string;value:number;unit?:string}[]): claim is Capture {
  if (!sidecar?.length || sidecar.length!==record.parameters.length || !captureV4(claim)
    || claim.parameters.length || !capturedHeadingIds(claim,record)) return false;
  const byName=new Map(sidecar.map(p=>[p.name,p]));
  return record.parameters.every(p=>{
    const input=byName.get(p.name);
    return input?.value===p.value && input.unit===p.unit;
  });
}

/**
 * @param claim Receipt-backed capture from a declared V2 design.
 * @param design Validated postorder graph.
 * @returns The unplaced solid before the entire prismatic suffix, if independent of all tools.
 */
export function capturedPrismStock(claim:Capture, design:DesignRecord, manual=false) {
  if (!('prism_stock' in claim) || 'stock' in claim) return;
  if (manual ? !manualStockCapture(claim,design) :
      !claim.parameters.length || !('control_analysis' in claim) || claim.control_analysis!==2) return;
  const stock=claim.prism_stock;
  if (!stock || typeof stock!=='object' || Object.keys(stock).length!==2 ||
      !('node' in stock) || typeof stock.node!=='string' || !('step' in stock) || typeof stock.step!=='string' ||
      oversizedStock(stock.step)) return;
  const graph=design.engine==='GraphSession';
  const booleans=graph ? ['make_cut_rsolid','make_union_rsolid'] : ['cut','union'];
  const prisms=graph ? ['make_box_rsolid','make_extrude_rsolid'] : ['box','extrude'];
  const unplaced = unplacedFeatures(design);
  let base=unplaced(design.root);
  const tools=new Set<string>();
  let needsPrism=false;
  while (true) {
    // Match bridge.prism_stock_node. Keep a dressed blank intact unless the
    // complete Boolean below the finish also belongs to the replayed suffix.
    let candidate=base;
    while (!graph && (candidate.op==='fillet' || candidate.op==='chamfer')) candidate=unplaced(candidate.inputs[0]);
    if (!booleans.includes(candidate.op)) break;
    const operands=candidate.inputs.slice(1);
    if (!operands.length) return;
    const kinds=operands.map(id=>unplaced(id).op);
    if (kinds.some(op=>!prisms.includes(op) && op!==(graph ? 'make_cylinder_rsolid' : 'cylinder'))) break;
    if (candidate!==base || candidate.op==='union' || candidate.op==='make_union_rsolid' || kinds.some(op=>prisms.includes(op))) needsPrism=true;
    for (const id of operands) tools.add(id);
    base=unplaced(candidate.inputs[0]);
  }
  if (!needsPrism || base.id!==stock.node) return;
  if (graph) {
    if (!base.op.endsWith('_rsolid') || prisms.includes(base.op) ||
        ['make_cylinder_rsolid','make_sphere_rsolid','make_cone_rsolid','make_revolve_rsolid'].includes(base.op)) return;
  } else if (!['fillet','smooth_fillet','chamfer','shell','shell_to_solid','twisted_sweep','loft','sweep','cut','union','intersect'].includes(base.op)
      || base.params.solid===false) return;
  const frozen=new Set([base.id]);
  for (let i=design.nodes.length-1;i>=0;i--) {
    const node=design.nodes[i];
    if (tools.has(node.id)) {
      if (frozen.has(node.id)) return;
      for (const id of node.inputs) tools.add(id);
    } else if (frozen.has(node.id)) {
      for (const id of node.inputs) frozen.add(id);
    }
  }
  const bytes=Buffer.from(stock.step,'base64');
  if (bytes.length>stockBytes || bytes.toString('base64')!==stock.step) return;
  const text=bytes.toString('latin1').trimEnd();
  if (!/^ISO-10303-21;\s*HEADER;/.test(text) || !/ENDSEC;\s*DATA;\s*#\d+\s*=/.test(text)
      || !/ENDSEC;\s*END-ISO-10303-21;$/.test(text) || text.indexOf('END-ISO-10303-21;')!==text.lastIndexOf('END-ISO-10303-21;')) return;
  return {node:stock.node,step:stock.step};
}

// Design records are in postorder. Resolve even a shared chain of placements once.
function unplacedFeatures(design:DesignRecord) {
  const moves = design.engine === 'GraphSession'
    ? ['make_translate_rshape','make_rotate_rshape','make_mirror_rshape'] : ['translate','rotate','mirror'];
  const bases = new Map<string,DesignFeature>();
  for (const node of design.nodes) bases.set(node.id,moves.includes(node.op) ? bases.get(node.inputs[0])! : node);
  return (key:string) => bases.get(key)!;
}

/** The witnessed operand must precede the entire cylindrical cutter suffix. */
export function stockBoundary(design:DesignRecord, id:string) {
  const graph = design.engine === 'GraphSession';
  const unplaced = unplacedFeatures(design);
  let base = unplaced(design.root);
  const bits = new Set<string>();
  while (base.op === (graph ? 'make_cut_rsolid' : 'cut')) {
    const tools = base.inputs.slice(1).map(unplaced);
    if (!tools.length || tools.some(t=>t.op !== (graph ? 'make_cylinder_rsolid' : 'cylinder'))) break;
    for (const tool of tools) bits.add(tool.id);
    base = unplaced(base.inputs[0]);
  }
  if (!bits.size || base.id !== id) return false;
  if (!graph) return !['box','cylinder'].includes(base.op);
  if (!base.op.endsWith('_rsolid') || ['make_box_rsolid','make_cylinder_rsolid'].includes(base.op)) return false;
  // A downstream bit cannot also contribute to the opaque stock.
  const ancestry = new Set([id]);
  for (let i=design.nodes.length-1;i>=0;i--) {
    const node = design.nodes[i];
    if (!ancestry.has(node.id)) continue;
    if (bits.has(node.id)) return false;
    for (const child of node.inputs) ancestry.add(child);
  }
  return true;
}

/** A capture-local plane identity groups features independently of labels and frame coordinates. */
export type ObservedWorkplane = {id:string;label:string;features:string[]};

const placementOps = new Set(['translate','rotate','mirror','scale','make_translate_rshape','make_rotate_rshape','make_mirror_rshape']);

function receiptPlanes(record:DesignRecord, feature:DesignFeature, planes:ObservedWorkplane[]) {
  const direct = planes.find(p=>p.features.includes(feature.id))?.id;
  const sources = new Set([feature.id]);
  // Inputs precede consumers in the verified DAG. Only placements carry their
  // input planes as possible skipped occurrences, never as verified matches.
  if (placementOps.has(feature.op)) {
    for (let i=record.nodes.length-1;i>=0;i--) {
      const node = record.nodes[i];
      if (sources.has(node.id)) for (const input of node.inputs) sources.add(input);
    }
  }
  const possible = new Set(planes.filter(p=>p.features.some(id=>sources.has(id))).map(p=>p.id));
  return {direct,possible};
}

/**
 * @param capture Receipt-matched or frozen capture.
 * @param record Validated v2 graph containing only ancestors of the result and the result itself.
 * @returns Optional groups, rejecting conflicting membership without dropping individual entries.
 */
export function capturedWorkplanes(capture:object, record:DesignRecord):ObservedWorkplane[] | undefined {
  if (!('workplanes' in capture)) return;
  const planes = capture.workplanes;
  const remaining = new Set(record.nodes.map(n=>n.id));
  const ids = new Set<string>();
  if (!Array.isArray(planes) || !planes.every(plane=>{
    if (!plane || typeof plane!=='object' || Object.keys(plane).length!==3) return false;
    const {id,label,features} = plane;
    if (typeof id!=='string' || !/^plane:[1-9]\d*$/.test(id) || ids.has(id)
      || typeof label!=='string' || !/\P{White_Space}/u.test(label) || label.length>256 || /[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(label)
      || !Array.isArray(features) || !features.length || !features.every(feature=>remaining.delete(feature))) return false;
    ids.add(id);
    return true;
  })) throw new HttpError(422,tr('工作平面记录无效或特征归属冲突','Invalid workplane metadata or conflicting feature membership'));
  return planes.length ? planes : undefined;
}

export function capturedExactSlopes(capture:Capture, record:DesignRecord, names:ReadonlySet<string>) {
  if (names.size && 'control_analysis' in capture && capture.control_analysis===2 && 'exact_slopes' in capture)
    return exactSurfaceSlopes(capture.exact_slopes,record,names);
}

/** Only use a receipt-matched or frozen capture, never infer a call from transform geometry. */
export function capturedPatterns(capture:Capture, record:DesignRecord, names:ReadonlySet<string>) {
  if (!('patterns' in capture) || (names.size ? !('control_analysis' in capture && capture.control_analysis===2)
    : record.parameters.length!==0)) return;
  return parseObservedPatterns(capture.patterns,record,names);
}

/**
 * @param capture Receipt-matched or frozen capture with optional direct headings.
 * @param record Strict design record belonging to the capture.
 * @returns Labeled feature IDs in capture order, or no heading evidence if any ID is invalid.
 */
export function capturedHeadingIds(capture:object, record:DesignRecord):string[]|undefined {
  if (!('heading_ids' in capture)) return;
  const ids = capture.heading_ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > record.nodes.length) return;
  const labeled = new Set(record.nodes.filter(n=>n.label).map(n=>n.id));
  if (ids.every(id=>labeled.delete(id))) return ids;
}

/** A receipted blank without source inputs attests to geometry only. */
export async function observedDesign(publication:Awaited<ReturnType<typeof frozenPublication>>,
  verified:NonNullable<Awaited<ReturnType<typeof frozenDesign>>>, input?:{name:string; parsed:unknown; root:string}) {
  const {record,template,sourceBytes,manifest:data} = verified;
  const coverage = data.design_capture;
  const manual = verified.manualStock && manualStockCapture(coverage,record) && verified.manualStock===coverage;
  if (!manual && !currentCapture(coverage,record) && !sidecarHeadingCapture(coverage,record,verified.sidecarParameters)) return;
  const names = new Set(coverage.parameters);
  const values = new Map(record.parameters.map(p=>[p.name,p.value]));
  if (names.size!==coverage.parameters.length || coverage.parameters.some(k=>!values.has(k))) return;
  if (template===undefined) {
    const declared = declarations(publication.release.primarySource,sourceBytes);
    if (data.design_status!=='captured' || declared?.length!==names.size
      || declared.some(p=>!names.has(p.name) || values.get(p.name)!==p.value)) return;
  } else {
    const params = data.parameters;
    const file = template+'.build.json';
    let parsed = input?.parsed;
    if (input) {
      if (input.name!==file) return;
    } else {
      const path = publication.release.archive+'/'+file;
      if (!publication.origin.hash(path)) return;
      const bytes = await publication.origin.file(path);
      // The publication pointer and the notebook index refer to one frozen archive.
      // Reuse it only if the entire index, source directory and revision reader match.
      try { parsed=(await openDesignManifest(bytes, publication.release.archive, publication.origin.file,
        false, undefined, verified.opened)).data; }
      catch (error) { if (error instanceof SyntaxError || error instanceof InvalidDesignArchive) return; throw error; }
    }
    if (data.design_status!==undefined || data.template!==template || !isDeepStrictEqual(parsed,data)
      || !params || typeof params!=='object' || coverage.parameters.some(k=>Reflect.get(params,k)!==values.get(k))) return;
  }
  const observedWorkplanes = capturedWorkplanes(coverage,record);
  const observedHeadingIds = capturedHeadingIds(coverage,record);
  // Only the frozen model reader consumes patterns. A script confirmation may
  // have archived an edited manifest, so reuse the original build's private pin.
  const observedPatterns = input && 'patterns' in coverage && (template!==undefined || manual ||
    (data.engine==='cadflow' && await publication.verifyScriptStock?.(
      publication.origin.hash(publication.original.archive+'/studio-build-manifest.json')!,input.root)))
    ? capturedPatterns(coverage,record,names) : undefined;
  const metadata = {...(observedWorkplanes && {observedWorkplanes}), ...(observedHeadingIds && {observedHeadingIds}),
    ...(observedPatterns && {observedPatterns})};
  if (manual) {
    if ('stock' in coverage) return oversizedStock(coverage.stock.step) ? metadata : {...metadata,observedStock:coverage.stock};
    const prism=input && capturedPrismStock(coverage,record,true);
    return prism ? {...metadata,observedPrismStock:prism} : metadata;
  }
  if (!names.size) return observedWorkplanes || observedHeadingIds || observedPatterns ? metadata : undefined;
  // Control flow can change even a primitive blank for which no stock STEP is needed.
  const gridVerified = 'surface_grid_analysis' in coverage && coverage.surface_grid_analysis===1
    && 'control_analysis' in coverage && coverage.control_analysis===2;
  const affected = gridVerified ? undefined : withholdDerivedGridRules(record).affected;
  const observedExactSlopes = capturedExactSlopes(coverage,record,names)?.filter(s=>!affected?.has(s.parameter));
  // The workspace manifest alone cannot authorize an imported base. Restores keep the original build pin.
  const observedPrismStock = input && 'prism_stock' in coverage && (template!==undefined ||
    (data.engine==='cadflow' && await publication.verifyScriptStock?.(
      publication.origin.hash(publication.original.archive+'/studio-build-manifest.json')!,input.root)))
    ? capturedPrismStock(coverage,record) : undefined;
  const evidence = {observedAnalysis:coverage.analysis,observedParameters:coverage.parameters.filter(n=>!affected?.has(n)),...metadata,
    ...(observedPrismStock && {observedPrismStock}),
    ...(gridVerified && {observedSurfaceGridAnalysis:1 as const}),
    ...(observedExactSlopes?.length && {observedExactSlopes}),
    ...('control_analysis' in coverage && coverage.control_analysis===2 && {observedControlAnalysis:2 as const})};
  const stock = 'stock' in coverage && coverage.stock;
  if (!stock || typeof stock!=='object' || !('node' in stock) || typeof stock.node!=='string'
    || !('step' in stock) || typeof stock.step!=='string' || !stock.step || oversizedStock(stock.step)
    || !stockBoundary(record,stock.node)) return evidence;
  return {...evidence,observedStock:{node:stock.node,step:stock.step}};
}

function featureMatches(record:DesignRecord, feature:string) {
  const exact=record.nodes.find(n=>n.id===feature);
  return exact ? [exact] : record.nodes.filter(n=>n.label===feature || variableMatch(n,feature));
}

function variableMatch(node:DesignFeature, feature:string) {
  return node.id_source==='name' && node.id==='name:'+feature+':'+node.op;
}

function headingOwner(record:DesignRecord, feature:string, matches:DesignFeature[], headings?:string[]) {
  // Inputs precede consumers in a validated record. Only the last match can own the whole group.
  const owner=matches.at(-1);
  if (!owner || !headings?.includes(owner.id) || owner.label!==feature || placementOps.has(owner.op)) return;
  const direct=new Set(headings);
  const group=new Set(matches.map(n=>n.id));
  for (const node of matches) {
    if (node!==owner && (direct.has(node.id) || variableMatch(node,feature))) return;
  }
  // A single chain excludes both shared operands and same-title siblings.
  const used=new Set<string>();
  for (const node of record.nodes) {
    let hasMatchingInput=false;
    for (const id of node.inputs) {
      if (id===owner.id || !group.has(id)) continue;
      if (hasMatchingInput || !group.has(node.id) || used.has(id)) return;
      hasMatchingInput=true;
      used.add(id);
    }
  }
  if (used.size===group.size-1) return owner;
}

type DownstreamUse = {source:string; via:string; inputIndex:number; hops:number};
type ParameterUse = {local:string[]} | DownstreamUse;
type RowUsage = {local:string[]} | (DownstreamUse & {viaOffset:number; path?:string[]});

function select(record: DesignRecord, feature?: DesignFeature, parameter?: string, observed?:string[]) {
  if (feature) {
    const names = new Set(Object.values(feature.parameter_refs).flat());
    for (const name of feature.untraced_parameters ?? []) names.add(name);
    return {nodes: [feature], parameters: record.parameters.filter(p => names.has(p.name))};
  }
  if (!parameter) return record;
  const selected = record.parameters.find(p => p.name === parameter);
  if (!selected) throw new HttpError(422, tr('找不到命名参数', 'Unknown parameter name.'));
  const related = new Set<string>();
  const uses = new Map<string,ParameterUse>();
  // Summarize the entire record before paging. Even a single hidden selection
  // dependency can invalidate an otherwise exact dimension law.
  // Validated IDs are unique. Count each node once per use kind, even when
  // multiple paths bind it. Only nodes without local uses are downstream-only.
  const parameterUsage = {mappedNodes:0, dependencyOnlyNodes:0, untracedNodes:0, downstreamOnlyNodes:0};
  const downstream: DesignFeature[] = [];
  const local = record.nodes.filter(node => {
    const unknown = !!node.untraced_parameters?.includes(parameter);
    let direct = false, derived = false, dependencyOnly = false;
    for (const [path,names] of Object.entries(node.parameter_refs)) {
      if (!names.includes(parameter)) continue;
      if (Object.hasOwn(node.direct_parameters ?? {},path)) direct=true;
      else if (hasParameterMapping(node, path)) derived=true;
      else dependencyOnly=true;
    }
    const mapped=direct || derived;
    if (!mapped && !dependencyOnly && !unknown) {
      // Before paging, prefer an affected cutter to the previous cut's stock.
      // Otherwise follow the first affected input in the validated DAG.
      const cut=node.op==='cut' || node.op==='make_cut_rsolid';
      let inputIndex=node.inputs.findIndex((id,i)=>(!cut || i>0) && uses.has(id));
      if (inputIndex<0 && cut && uses.has(node.inputs[0])) inputIndex=0;
      if (inputIndex<0) return false;
      const via=node.inputs[inputIndex], input=uses.get(via)!;
      parameterUsage.downstreamOnlyNodes++;
      uses.set(node.id,{via,inputIndex,source:'local' in input ? via : input.source,hops:'local' in input ? 1 : input.hops+1});
      downstream.push(node);
      return false;
    }
    if (mapped) parameterUsage.mappedNodes++;
    if (dependencyOnly) parameterUsage.dependencyOnlyNodes++;
    if (unknown) parameterUsage.untracedNodes++;
    const kinds:string[]=[];
    if (direct) kinds.push('direct');
    if (derived) kinds.push('derived');
    if (dependencyOnly) kinds.push('dependency');
    if (unknown) kinds.push('untraced');
    uses.set(node.id,{local:kinds});
    for (const rule of Object.values(node.parameter_combinations ?? {})) {
      if (rule.terms.some(term => term.parameter === parameter))
        for (const term of rule.terms) related.add(term.parameter);
    }
    return true;
  });
  // Keep the selected parameter first even if the byte limit omits some peers.
  const parameterEvidence = {observation:observed?.includes(parameter) ? 'verified' : 'unknown',
    hasMapping:parameterUsage.mappedNodes>0, hasDependencyOnly:parameterUsage.dependencyOnlyNodes>0,
    hasUntracedUse:parameterUsage.untracedNodes>0};
  // Preserve construction order within each group. A long chain of later
  // operations must never crowd a direct use out of the first page.
  const nodes=local.concat(downstream);
  return {nodes,uses,localUseCount:local.length,parameterEvidence,parameterUsage,
    parameters:[selected, ...record.parameters.filter(p => p !== selected && related.has(p.name))]};
}

function featureRow(node: DesignFeature, parameter?: string, bindingOffset?: number, directHeading?: boolean, usage?:RowUsage) {
  const {id, id_source, label, op, role, inputs, parameter_refs, direct_parameters, parameter_scales} = node;
  const refs = Object.entries(parameter_refs).filter(([, names]) => !parameter || names.includes(parameter));
  const start = bindingOffset ?? 0;
  if (start > 0 && start >= refs.length)
    throw new HttpError(422, tr('绑定偏移量超出范围，请从该特征的第一页开始读取', 'Binding offset out of range. Read the feature from the first page.'));
  const bindings = refs.slice(start, start + 12).map(([path, names]) => {
    if (direct_parameters && Object.hasOwn(direct_parameters, path)) return {path, kind: 'direct', parameter: direct_parameters[path]};
    if (parameter_scales && Object.hasOwn(parameter_scales, path)) return {path, kind: 'scaled', ...parameter_scales[path]};
    if (node.parameter_affines && Object.hasOwn(node.parameter_affines,path)) return {path,kind:'affine',...node.parameter_affines[path]};
    if (node.parameter_combinations && Object.hasOwn(node.parameter_combinations, path))
      return {path, kind: 'combination', ...node.parameter_combinations[path]};
    const parameters = names.slice(0, 8);
    if (parameter && !parameters.includes(parameter)) parameters[7] = parameter;
    return {path, kind: 'dependency', parameters};
  });
  const unknown = node.untraced_parameters?.filter(name=>!parameter || name===parameter);
  const {uv_outer, uv_holes} = node.params;
  const customOuter = Array.isArray(uv_outer) && uv_outer.length > 0;
  const holeCount = Array.isArray(uv_holes) ? uv_holes.length : 0;
  const fixedUvTrim = op === 'make_bspline_surface_rface' && (customOuter || holeCount)
    ? {customOuter, holeCount} : undefined;
  const partial = inputs.length > 12 || refs.length > bindings.length
    || refs.some(([path, names]) => names.length > 8 && !Object.hasOwn(node.parameter_combinations ?? {}, path))
    || (unknown?.length ?? 0)>8;
  return {id, id_source, label, ...(directHeading && {directHeading:true}), op, role, inputs: inputs.slice(0, 12), bindings, fixedUvTrim, usage,
    // An empty page at a valid binding offset means the binding itself exceeded the byte budget.
    get omittedBinding() {
      return bindingOffset !== undefined && refs.length && !bindings.length
        ? {offset: start, reason: 'exceeds_byte_limit'} : undefined;
    },
    get nextBindingOffset(): number | undefined {
      const next = start + (this.omittedBinding ? 1 : bindings.length);
      return bindingOffset !== undefined && next < refs.length ? next : undefined;
    },
    untracedParameters:unknown?.length ? unknown.slice(0,8) : undefined, partial: partial || undefined};
}

/** Published poles are local to the feature, before any downstream placement. */
function controlNet(node: DesignFeature, bindings: {path: string}[]) {
  const {op, params} = node;
  const spline = op === 'make_bspline_surface_rface';
  if (!spline && op !== 'bezier_surface' && op !== 'make_bezier_surface_rface') return;
  const source = op === 'bezier_surface' ? 'points' : 'control_points';
  // The v2 reader checks rectangular XYZ grids and clamped B-spline axes.
  const grid = params[source] as number[][][];
  const rows = grid.length, columns = grid[0].length;
  function axis(key: 'u' | 'v', count: number) {
    if (!spline) return {count, degree: count - 1, knots: [0, 1], mults: [count, count], omittedKnots: 0};
    const knots = params[key + '_knots'] as number[], mults = params[key + '_mults'] as number[];
    return {count, degree: params[key + '_degree'], knots: knots.slice(0, 16), mults: mults.slice(0, 16),
      omittedKnots: Math.max(0, knots.length - 16)};
  }
  // Bezier weights, unlike the point grid, are optional generic data in the v2 reader.
  const weights = params.weights;
  const validWeights = Array.isArray(weights) && (spline || (weights.length === rows && weights.every(row =>
    Array.isArray(row) && row.length === columns && row.every(w => typeof w === 'number' && w > 0))));
  const indices = new Set<number>();
  const total = rows * columns;
  if (total <= 16) {
    for (let i = 0; i < total; i++) indices.add(i);
  } else {
    // Include poles referenced by this binding page, even far from the corners.
    for (const {path} of bindings) {
      const [field, u, v] = path.split('.');
      if (field === source || (field === 'weights' && validWeights)) indices.add(Number(u) * columns + Number(v));
    }
    for (const i of [0, columns - 1, total - columns, total - 1, Math.floor(rows / 2) * columns + Math.floor(columns / 2)])
      if (indices.size < 16) indices.add(i);
  }
  const poles = Array.from(indices, index => {
    const u = Math.floor(index / columns), v = index % columns;
    return {u, v, xyz: grid[u][v], weight: validWeights ? (weights[u] as number[])[v] : undefined};
  });
  return {source, indexBase: 0, order: '[u][v][x,y,z]', frame: 'feature_local', unit: 'mm',
    u: axis('u', rows), v: axis('v', columns), weights: weights == null ? 'unit' : validWeights ? 'explicit' : 'invalid',
    poles, get omittedPoles() { return total - poles.length; }};
}

function summary(record: DesignRecord, pin: {partId: string; revision: string; modelHash: string; requestedParameterLabel?: string; capture?: CaptureFeedback},
  feature?: DesignFeature, parameter?: string, bindingOffset = 0, evidence?:Awaited<ReturnType<typeof observedDesign>>, featureOffset = 0) {
  const selectedRecord = select(record, feature, parameter, evidence && 'observedParameters' in evidence ? evidence.observedParameters : undefined);
  const {nodes, parameters} = selectedRecord;
  if (featureOffset && featureOffset>=nodes.length)
    throw new HttpError(422,tr('特征偏移量超出参数用途列表。','Feature offset is outside the parameter results.'));
  // A parameter page is a contiguous prefix of the remaining matches. An
  // overview still keeps both the first inputs and the final operation.
  const visible = parameter ? nodes.slice(featureOffset,featureOffset+32)
    : nodes.length > 32 ? [...nodes.slice(0,16),...nodes.slice(-16)] : nodes;
  const selected = feature ? nodes[0] : undefined;
  const uses='uses' in selectedRecord ? selectedRecord.uses : undefined;
  const offsets=uses && new Map(nodes.map((node,index)=>[node.id,index]));
  const features = visible.map(n => {
    const use=uses?.get(n.id);
    const usage=use && 'via' in use ? {...use,viaOffset:offsets!.get(use.via)!} : use;
    return featureRow(n,parameter,selected ? bindingOffset : undefined,evidence?.observedHeadingIds?.includes(n.id),usage);
  });
  const net = selected && controlNet(selected, features[0].bindings);
  const args = selected && Object.entries(selected.params);
  const visibleArgs = args?.filter(([key,v]) => !(net && key === 'weights') && (typeof v==='number' || typeof v==='boolean' ||
    (Array.isArray(v) && v.length<=3 && v.every(n=>typeof n==='number'))));
  // GraphSession selections are ordered feature inputs. Their runtime hints
  // are not measured Model edges and do not carry its index or frame semantics.
  const selection = record.engine==='Model' ? selected?.params.selected_edges : undefined;
  const edges = Array.isArray(selection) ? selection : [];
  const shownEdges = edges.slice(0, 12);
  const selectedIds = evidence?.observedWorkplanes && new Set(nodes.map(node=>node.id));
  const planes = selectedIds && evidence?.observedWorkplanes?.filter(plane=>plane.features.some(id=>selectedIds.has(id)));
  const result = {available: true, ...pin, engine: record.engine, root: record.root, selectedParameter: parameter,
    featureOffset:parameter ? featureOffset : undefined,
    get nextFeatureOffset() {
      const next=featureOffset+features.length;
      return parameter && next<nodes.length ? next : undefined;
    },
    localUseCount:'localUseCount' in selectedRecord ? selectedRecord.localUseCount : undefined,
    controlAnalysis:parameter ? (evidence && 'observedControlAnalysis' in evidence && evidence.observedControlAnalysis===2
      ? 'recorded' : 'unknown') : undefined,
    // Reserve space even when the binding page leaves no room for a plane label.
    omittedWorkplanes:planes?.length || undefined,
    parameterEvidence:'parameterEvidence' in selectedRecord ? selectedRecord.parameterEvidence : undefined,
    parameterUsage:'parameterUsage' in selectedRecord ? selectedRecord.parameterUsage : undefined,
    ...(selected && visibleArgs && {frame:selected.frame,arguments:Object.fromEntries(visibleArgs.slice(0,12))}),
    selectedEdgeInfo: edges.length ? {frame: 'evaluated_input_body', unit: 'mm', indexBase: 0, center: 'center_of_mass',
      get omitted() { return edges.length - shownEdges.length; }} : undefined,
    parameterCount: parameters.length, featureCount: nodes.length, parameters: parameters.slice(0, 24),
    controlNet: net, features, truncated: false};
  if (result.arguments && shownEdges.length) result.arguments.selected_edges = shownEdges;
  // Bound the complete UTF-8 response, including nested dependency lists and multibyte labels.
  const fits = () => Buffer.byteLength(JSON.stringify(result)) <= maxBytes;
  while (!fits()) {
    if (parameter && features.length>1) features.pop();
    else if (result.features.length > 1) result.features.splice(Math.floor((result.features.length-1)/2),1);
    else if (result.parameters.length > 1) result.parameters.pop();
    else if (shownEdges.length) shownEdges.pop();
    else if (net && net.poles.length > features[0].bindings.length) net.poles.pop();
    else {
      const row = result.features[0];
      row.partial = true;
      if (row.bindings.length > (selected ? 1 : 0)) row.bindings.pop();
      else if (net?.poles.length) net.poles.pop();
      else if (row.inputs.length) row.inputs.pop();
      else if (result.arguments) delete result.arguments;
      else if (selected && result.parameters.length) result.parameters.pop();
      else if (selected && row.untracedParameters?.length) row.untracedParameters.pop();
      else if (result.controlNet) result.controlNet = undefined;
      else if (row.bindings.length) row.bindings.pop();
      else throw new HttpError(413,tr('设计摘要过大','Design summary too large'));
    }
  }
  const covered = new Set(Object.keys(result.arguments ?? {}));
  if (result.controlNet) {
    covered.add(result.controlNet.source);
    if (result.controlNet.weights !== 'invalid') covered.add('weights');
    if (selected?.op === 'make_bspline_surface_rface')
      for (const key of ['u_degree', 'v_degree', 'u_knots', 'v_knots', 'u_mults', 'v_mults']) covered.add(key);
  }
  // Earlier parameter pages are outside this request. Only nextFeatureOffset
  // signals more rows. A final row can still omit inputs, bindings or planes.
  result.truncated = featureOffset+result.features.length < nodes.length || result.parameters.length < parameters.length || result.features.some(n => n.partial)
    || shownEdges.length < edges.length || !!args?.some(([key]) => !covered.has(key))
    || !!(net?.omittedPoles || net?.u.omittedKnots || net?.v.omittedKnots);
  // Add inline paths only from spare bytes after all other evidence. A long
  // chain remains traversable one edge at a time with the same parameter pin.
  function withPaths<T extends object>(page:T) {
    if (!uses) return page;
    let spare=maxBytes-Buffer.byteLength(JSON.stringify(page));
    for (const {id,usage} of features) {
      if (!usage || !('via' in usage) || usage.hops===1) continue;
      const path=[id];
      let step:ParameterUse=usage;
      while ('via' in step) {
        path.push(step.via);
        step=uses.get(step.via)!;
      }
      const cost=Buffer.byteLength(',"path":'+JSON.stringify(path));
      if (cost<=spare) {
        usage.path=path.reverse();
        spare-=cost;
      }
    }
    return page;
  }
  // A feature query is a partial view of a shared plane, not its whole membership.
  if (planes?.length) {
    const shown = new Set(features.map(row=>row.id));
    const observedWorkplanes = planes.flatMap(plane=>{
      const members=plane.features.filter(id=>shown.has(id));
      if (!members.length) return [];
      if (members.length===plane.features.length) return [plane];
      result.truncated=true;
      return [{...plane,features:members,featureCount:plane.features.length}];
    });
    while (observedWorkplanes.length) {
      const omitted=planes.length-observedWorkplanes.length;
      const page={...result,observedWorkplanes,omittedWorkplanes:omitted || undefined,truncated:result.truncated || omitted>0};
      if (Buffer.byteLength(JSON.stringify(page))<=maxBytes) return withPaths(page);
      observedWorkplanes.pop();
    }
    result.truncated=true;
  }
  return withPaths(result);
}

type Pointer = Awaited<ReturnType<typeof nativePointer>>;
type SolidRows = Extract<Pointer,{occurrences:unknown[]}>;
type FormulaRow = SolidRows['occurrences'][number] | Extract<Pointer,{treeMatches:unknown[]}>['treeMatches'][number];
type FormulaEnvelope = {native:{publishedInputs?:DesignRecord['parameters'];receiptOffset?:number;nextReceiptOffset?:number}};

// A single placed profile can drive hundreds of vertices. Keep the placement
// cursor fixed until every formula and its identically indexed target is read.
function formulaPage(result:FormulaEnvelope, row:FormulaRow|undefined, tree:boolean, offset?:number) {
  const direct=row && 'formulas' in row;
  // A folded primitive can have consumer names next to its own drivers.
  // Keep names and formula ownership on their original objects.
  const ownDrivers=row && 'drivenBy' in row ? row.drivenBy : undefined;
  const consumer=row && !ownDrivers && 'consumer' in row ? row.consumer : undefined;
  const drivers=ownDrivers ?? consumer?.drivenBy;
  const formulaCount=direct ? row.formulas.length : drivers?.reduce((sum,d)=>sum+d.formulas.length,0) ?? 0;
  const start=offset ?? 0;
  if (offset!==undefined && start>=formulaCount)
    throw new HttpError(422,tr('公式偏移量超出当前步骤的范围。','Formula offset is outside the selected step.'));
  const {receiptOffset=0,nextReceiptOffset,publishedInputs}=result.native;
  for (let size=Math.min(128,formulaCount-start); size; size=Math.floor(size/2)) {
    const end=start+size, more=end<formulaCount;
    let position=0;
    const slice=<T extends {formulas:string[];targets?:unknown[]}>(group:T)=>{
      const from=Math.max(0,start-position), to=end-position;
      position+=group.formulas.length;
      if (to<=0 || from>=group.formulas.length) return;
      return {...group,formulas:group.formulas.slice(from,to),targets:group.targets?.slice(from,to)};
    };
    const selected=drivers?.map(slice).filter(d=>d!==undefined);
    const part=direct ? slice(row) : consumer ? {...row,consumer:{...consumer,drivenBy:selected}} : {...row,drivenBy:selected};
    const page={...result,truncated:!!(receiptOffset || start || more || nextReceiptOffset),native:{...result.native,
      formulaOffset:start,formulaCount,nextFormulaOffset:more ? end : undefined,
      ...(tree ? {treeMatches:[part],publishedInputs:publishedInputs?.filter(p=>selected?.some(d=>d.name===p.name))}
        : {occurrences:[part],nextReceiptOffset:more ? undefined : nextReceiptOffset}),
    }};
    if (Buffer.byteLength(JSON.stringify(page))<=maxBytes) return page;
  }
  throw new HttpError(413,tr('单条公式或回执信息过大，请选择更具体的特征。','A formula or receipt entry is too large. Select a more specific feature.'));
}

// Page whole placed features, bores and references, in that order. Slicing after
// resolving drivers keeps all uses, cut ordinals and proof checks global.
function receiptPage(result:{native:object}, rows:SolidRows, start:number, formulaOffset?:number) {
  const {occurrences,holes,referenceFrames}=rows;
  const occurrenceCount=occurrences.length, holeCount=holes.length, referenceFrameCount=referenceFrames.length;
  const frameStart=occurrenceCount+holeCount, total=frameStart+referenceFrameCount;
  if (start && start>=total)
    throw new HttpError(422,tr('回执偏移量超出匹配范围。','Receipt offset is outside the matching results.'));
  let end=Math.min(start+(formulaOffset===undefined ? 32 : 1),total);
  do {
    const page={...result,truncated:start>0 || end<total,native:{...result.native,
      receiptOffset:start,nextReceiptOffset:end<total ? end : undefined,occurrenceCount,holeCount,referenceFrameCount,
      occurrences:occurrences.slice(start,end),
      holes:holes.slice(Math.max(0,start-occurrenceCount),Math.max(0,end-occurrenceCount)),
      referenceFrames:referenceFrames.slice(Math.max(0,start-frameStart),Math.max(0,end-frameStart)),
    }};
    if (formulaOffset!==undefined) return formulaPage(page,page.native.occurrences[0],false,formulaOffset);
    if (Buffer.byteLength(JSON.stringify(page))<=maxBytes) return page;
    if (end===start+1 && start<occurrenceCount) return formulaPage(page,page.native.occurrences[0],false);
  } while (--end>start);
  throw new HttpError(413,tr('单条回执信息过大，请选择更具体的特征。','A receipt entry is too large. Select a more specific feature.'));
}

/**
 * Mount the optional design read. The client supplies its session and expected target pin, never a source path.
 * A parameterLabel selects a unique source label in this publication, independently of internal names.
 * A treeName selects an exact exported operation or sketch name in one receipt, never a source label.
 * currentExport requests a unique registered export for the active revision. Continue on the returned receiptPath.
 * Resume a parameter query with nextFeatureOffset. Local uses precede downstream-only features.
 * Each usage gives local kinds or one full-graph input witness. inputIndex is zero-based.
 * Follow viaOffset as featureOffset with the same selector and revision when the inline path is absent.
 * In a control-net receipt, select a named point or follow an input to its targets.
 * A knotPole or tangentPole is dependent. Its tangentSupports describe the two
 * separate input paths. When lookupRequired is true, query that support as
 * controlPoint on the same receipt. Neither path grants direct axes on the join.
 * Resume targets at nextControlOffset on the same receipt and selector.
 * Resume solid and reference records at native.nextReceiptOffset using the same receipt, revision and selector.
 * Follow native.nextFormulaOffset first, within the same occurrence or named feature.
 * For a single feature, resume at the row's nextBindingOffset using the same pin and feature.
 * For explicit surfaces, controlNet samples local XYZ poles in mm. The top-level frame maps
 * local axes and origin into world space. Match bindings by source.u.v.component or weights.u.v.
 * Each axis lists paired knots and multiplicities in order (equivalent clamped basis for Bezier).
 * omittedKnots and omittedPoles count the undisplayed entries.
 * A B-spline feature's fixedUvTrim reports a custom outer ring and hole count in the knot domain.
 * Ring coordinates are omitted, so a selected trimmed feature remains truncated.
 * For Model finishes, arguments.selected_edges lists up to 12 measured input edges in selection order. selectedEdgeInfo
 * gives their coordinate frame, units, index base, center definition and number omitted.
 * If one binding cannot fit in 16 KiB, omittedBinding identifies its offset and the cursor skips it.
 * @param app CAStudio HTTP application.
 * @param history Publication index and verified revision blobs for this data root.
 */
export function designContextRoutes(app: Express, history: History) {
  app.get('/api/projects/:id/target/design', async (req, res) => {
    const root = req.params.id;
    const {client, partId, revision, feature, parameter: name, parameterLabel, controlPoint, treeName,
      bindingOffset, featureOffset, controlOffset, receiptOffset, formulaOffset, receiptPath, currentExport} = req.query;
    const exported=receiptPath!==undefined || currentExport==='true';
    const selector = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 256;
    if (isPartId(root) || typeof client !== 'string' || !client || typeof partId !== 'string' || !partId
      || typeof revision !== 'string' || !revision || (feature !== undefined && !selector(feature))
      || (name !== undefined && !selector(name)) || (parameterLabel !== undefined && !selector(parameterLabel))
      || (controlPoint !== undefined && (!selector(controlPoint) || !exported))
      || (treeName !== undefined && (!selector(treeName) || !exported || controlOffset!==undefined))
      || [feature,name,parameterLabel,controlPoint,treeName].filter(value=>value!==undefined).length>1
      || (exported && (!(feature || name || parameterLabel || controlPoint || treeName) || bindingOffset!==undefined))
      || (receiptPath!==undefined && (typeof receiptPath!=='string' || !receiptPath))
      || (currentExport!==undefined && (currentExport!=='true' || receiptPath!==undefined || featureOffset!==undefined
        || controlOffset!==undefined || receiptOffset!==undefined || formulaOffset!==undefined))
      || Object.keys(req.query).some(key => !['client','partId','revision','feature','parameter','parameterLabel','controlPoint','treeName',
          'bindingOffset','featureOffset','controlOffset','receiptOffset','formulaOffset','receiptPath','currentExport'].includes(key)))
      throw new HttpError(400, tr('请指定会话、目标修订，最多选择一个特征、参数、导出树名或控制点。', 'Provide the session and target pin, with at most one feature, parameter, exported tree name or control point.'));
    const offset = (value:unknown) => typeof value==='string' && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));
    if (formulaOffset!==undefined && (!receiptPath || controlPoint || controlOffset!==undefined || !offset(formulaOffset)))
      throw new HttpError(400,tr('公式翻页仅支持回执中的特征、树名或参数。','Use a formula offset only for a receipt feature, tree name or parameter.'));
    if (receiptOffset!==undefined && (!receiptPath || !(feature || name || parameterLabel) || controlOffset!==undefined || !offset(receiptOffset)))
      throw new HttpError(400,tr('回执翻页仅支持按特征或参数查询。','Use a receipt offset only with a feature or parameter receipt query.'));
    if (controlOffset!==undefined && (!receiptPath || !offset(controlOffset)))
      throw new HttpError(400,tr('请为控制点查询指定回执和非负整数偏移量。','Use a receipt and non-negative integer for a control offset.'));
    if (featureOffset !== undefined && (!(name || parameterLabel) || receiptPath!==undefined || !offset(featureOffset)))
      throw new HttpError(400,tr('特征偏移量仅用于按参数查询建模记录。','Use a non-negative feature offset only for a parameter design query.'));
    if (bindingOffset !== undefined && (!feature || !offset(bindingOffset)))
      throw new HttpError(400, tr('请指定特征并使用非负整数作为绑定偏移量', 'Use bindingOffset with a feature and a non-negative safe integer.'));
    const binding = await activeBinding(history.store, root, client);
    const part = binding?.partId === partId && (await history.store.parts(root)).find(p => p.partId === partId);
    if (currentExport && !part) throw new HttpError(409,'stale_target');
    const releases = part && await history.publications(part.id);
    if (exported && releases && releases[0]?.id !== revision)
      throw new HttpError(409,'stale_revision');
    if (!part || !releases || releases[0]?.id !== revision)
      throw new HttpError(409, tr('目标零件或发布修订已变化，请重新选择', 'The target or publication changed. Check the selected part.'));
    const publication = await frozenPublication(history, part.id, releases[0], releases);
    const design = await frozenDesign(publication);
    if (!design) return res.json({available: false, partId, revision, reason: 'no_verified_design_record'});
    let parameter = name;
    if (parameterLabel !== undefined) {
      const matches = design.record.parameters.filter(p=>p.label===parameterLabel);
      if (!matches.length)
        throw new HttpError(422,tr('发布记录中找不到该源标签，请核对源参数名。','Unknown source parameter label. Check the published parameter name.'));
      if (matches.length>1 || hasParameterLabelCollision(design.record.parameters,matches[0].name,parameterLabel))
        throw new HttpError(422,tr('多个参数显示同一名称，请用源参数名区分。','Ambiguous parameter label. Select the intended source parameter by name.'));
      parameter = matches[0].name;
    }
    const capture = design.manifest.design_capture;
    const advisory = {capture:publishedCaptureFeedback(design.manifest,
      publication.release.formats.find(file=>/\.(step|stp)$/i.test(file))!,design.modelHash)};
    if (exported && feature && /^plane:[1-9]\d*$/.test(feature))
      throw new HttpError(422,tr('请指定特征，不能直接查询工作平面编号。','Select a feature, not a capture-local plane ID.'));
    const evidence=await observedDesign(publication,design);
    const withheld=(capture!==undefined || design.unverifiedGridInputs) && !(evidence && 'observedSurfaceGridAnalysis' in evidence && evidence.observedSurfaceGridAnalysis===1)
      ? withholdDerivedGridRules(design.record) : undefined;
    if (withheld) design.record=withheld.record;
    const matches=feature ? featureMatches(design.record,feature) : [];
    const resolved=feature && matches.length>1
      ? headingOwner(design.record,feature,matches,evidence?.observedHeadingIds) : matches[0];
    if (feature && !resolved) throw new HttpError(422, tr('特征不存在或名称重复，请使用特征 ID', 'Unknown or ambiguous feature. Use the exact feature ID.'));
    if (exported) {
      const selected = select(design.record,resolved,parameter);
      const featureId = feature ? selected.nodes[0].id : undefined;
      const planes = evidence?.observedWorkplanes;
      const source = publication.release.formats.find(file=>/\.(step|stp)$/i.test(file))!;
      const modelHash = design.modelHash;
      const pin={source,revision,modelHash};
      const path=receiptPath ?? await currentReceiptPath(history.store,part.id,pin);
      const native = await nativePointer(history.store,part.id,path,{...pin,parameters:design.record.parameters,
        weightSource:async()=>{
          if (evidence && 'observedControlAnalysis' in evidence && evidence.observedControlAnalysis===2)
            return {record:design.record,observed:evidence.observedParameters};
        }},
        {feature:featureId,parameter,controlPoint,treeName,controlOffset:controlOffset===undefined ? undefined : Number(controlOffset)},
        planes && featureId ? receiptPlanes(design.record,selected.nodes[0],planes) : undefined).catch(error=>{
          // An explicit path can report historical evidence. Automatic selection
          // must still resolve to a verified pair at the second read.
          if (currentExport && error instanceof HttpError && (error.status===403 ||
            ['invalid_export_record','no_export_record','receipt_missing','receipt_changed','stale_step'].includes(error.message)))
            throw new HttpError(409,'current_export_unavailable');
          throw error;
        });
      if ((await activeBinding(history.store,root,client))?.partId !== partId) throw new HttpError(409,'stale_target');
      if ((await history.publications(part.id))[0]?.id !== revision) throw new HttpError(409,'stale_revision');
      if (currentExport && native.projectCopyState!=='as_exported') throw new HttpError(409,'current_export_unavailable');
      const targets='surfaceControls' in native ? native.surfaceControls : undefined;
      // Use the pinned source declaration for labels and units. A bore's measured
      // diameter can differ from the input even when they share one driver.
      const match='treeState' in native && native.treeState==='matched' ? native.treeMatches[0] : undefined;
      const names=new Set(match?.drivenBy?.map(driver=>driver.name));
      if (match?.diameterDriver) names.add(match.diameterDriver.parameter);
      if (match?.depthDriver) names.add(match.depthDriver.parameter);
      for (const input of match?.positionInputs ?? []) names.add(input.name);
      const publishedInputs=names.size ? design.record.parameters.filter(p=>names.has(p.name)) : undefined;
      const result = {available:true,partId,revision,modelHash,...advisory,native:{...native,requestedFeature:feature,publishedInputs,
        get nextControlOffset() {
          if (!('surfaceTargetCount' in native)) return undefined;
          const next=(native.controlOffset ?? 0)+(targets?.length ?? 0);
          return next<(native.surfaceTargetCount ?? 0) ? next : undefined;
        }},
        ...(parameterLabel!==undefined && {requestedParameterLabel:parameterLabel,selectedParameter:parameter})};
      // Optional source evidence must never displace direct controls from their page.
      const weights='sourceWeightUses' in result.native ? result.native.sourceWeightUses : undefined;
      if ('sourceWeightUses' in result.native) delete result.native.sourceWeightUses;
      while (targets && targets.length>1 && Buffer.byteLength(JSON.stringify(result))>maxBytes) targets.pop();
      if (weights && receiptOffset===undefined && formulaOffset===undefined) {
        const full={...result,native:{...result.native,sourceWeightUses:weights,sourceWeightUseCount:weights.length,
          sourceWeightUpdate:'source_rebuild_required'}};
        if (Buffer.byteLength(JSON.stringify(full))<=maxBytes) return res.json(full);
        const rows:typeof weights=[];
        const bounded={...result,native:{...full.native,sourceWeightUses:rows,sourceWeightUsesTruncated:true}};
        let remaining=maxBytes-Buffer.byteLength(JSON.stringify(bounded));
        for (const row of weights) {
          remaining-=Buffer.byteLength(JSON.stringify(row))+(rows.length ? 1 : 0);
          if (remaining<0) break;
          rows.push(row);
        }
        if (rows.length || Buffer.byteLength(JSON.stringify(bounded))<=maxBytes) return res.json(bounded);
        throw new HttpError(413,tr('匹配项过多，请选择更具体的特征。','Too many occurrences. Select a more specific feature.'));
      }
      if (receiptOffset!==undefined || formulaOffset!==undefined || Buffer.byteLength(JSON.stringify(result))>maxBytes) {
        const cursor=formulaOffset===undefined ? undefined : Number(formulaOffset);
        if ('treeMatches' in result.native && result.native.kind==='history')
          return res.json(formulaPage(result,result.native.treeState==='matched' ? result.native.treeMatches[0] : undefined,true,cursor));
        if ('occurrences' in result.native && !('surfaceMapping' in result.native))
          return res.json(receiptPage(result,result.native,Number(receiptOffset ?? 0),cursor));
        if (formulaOffset!==undefined)
          throw new HttpError(400,tr('当前查询不支持公式翻页。','This query has no formula pages.'));
        if (receiptOffset!==undefined)
          throw new HttpError(400,tr('曲面控制点请使用控制点偏移量。','Use the control offset for surface controls.'));
        if ('tangentSupports' in result.native) {
          const {left,right}=result.native.tangentSupports;
          const compact={...result,native:{...result.native,tangentSupports:{
            left:{point:left.point,lookupRequired:true},right:{point:right.point,lookupRequired:true},
          }}};
          if (Buffer.byteLength(JSON.stringify(compact))<=maxBytes) return res.json(compact);
        }
        throw new HttpError(413,tr('匹配项过多，请选择更具体的特征。','Too many occurrences. Select a more specific feature.'));
      }
      return res.json(result);
    }
    res.json(summary(design.record, {partId, revision, modelHash: design.modelHash, requestedParameterLabel:parameterLabel,...advisory},
      resolved, parameter, Number(bindingOffset ?? 0), parameter && withheld?.affected.has(parameter)
        ? {...evidence,observedControlAnalysis:undefined} : evidence, Number(featureOffset ?? 0)));
  });
}
