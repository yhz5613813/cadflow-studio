import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { referenceWeightInputs, verifiedReferenceInputs } from '../shared/design-record.js';
import { tr } from '../shared/i18n.js';
import { indexHistoryDrivers } from '../shared/native-history.js';
import { modelRecord } from './native-export.js';
import type { NativeHistoryFeature, NativeInput, NativeParameterLinks } from './native-plugins.js';
import { HttpError, inside } from './storage.js';

const run = promisify(execFile);
const writer = fileURLToPath(new URL('../scripts/experimental-catpart.py', import.meta.url));
const service = fileURLToPath(new URL('../', import.meta.url));
const revision = '08ee0785dff2818c22aef735969b19c8c355eb3d';

// The desktop supplies only its interpreter. Never discover code in project settings or on PATH.
export function bundledCheckout(serviceDir:string) {
  const root = path.join(realpathSync(serviceDir),'resources','catpart',revision);
  try {
    if (path.relative(root,realpathSync(root)) !== '' || !lstatSync(root).isDirectory()) return;
    for (const dir of ['catre','tools']) if (!lstatSync(path.join(root,dir)).isDirectory()) return;
    for (const file of ['catre/__init__.py','REVISION','LICENSE','PROVENANCE.txt'])
      if (!lstatSync(path.join(root,file)).isFile()) return;
    const pin = readFileSync(path.join(root,'REVISION'),'utf8');
    if (pin === revision || pin === revision+'\n' || pin === revision+'\r\n') return root;
  } catch (error) {
    if (!['ENOENT','ENOTDIR','EACCES','ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

// Only the operator can opt in. The ordinary project Python setting accepts user code.
export function labConfig() {
  if (!lstatSync(writer,{throwIfNoEntry:false})?.isFile()) return;
  const bundled = process.env.STUDIO_CATPART_BUNDLED_PYTHON;
  if (bundled !== undefined) {
    const checkout = bundledCheckout(service);
    if (checkout && path.isAbsolute(bundled) && statSync(bundled,{throwIfNoEntry:false})?.isFile())
      return {python:bundled,checkout,git:undefined,skeleton:false,bundled:true};
    return;
  }
  const {STUDIO_CATPART_PYTHON:python,STUDIO_CATPART_CHECKOUT:checkout,STUDIO_CATPART_GIT:git} = process.env;
  if (python && checkout && path.isAbsolute(python) && path.isAbsolute(checkout) && (!git || path.isAbsolute(git)))
    return {python,checkout,git,skeleton:process.env.STUDIO_CATPART_REFERENCE_SKELETON === '1'};
}

// Mirror independent_design._OPS for menu eligibility. The writer still validates the complete solid.
const solidOps = {
  Model:new Set(['box','cylinder','cut','union','translate','rotate','mirror','scale','fillet',
    'polyline','circle_profile','face','extrude']),
  GraphSession:new Set(['make_box_rsolid','make_cylinder_rsolid','make_cut_rsolid','make_union_rsolid',
    'make_translate_rshape','make_rotate_rshape','make_mirror_rshape','make_select_redge','make_fillet_rsolid',
    'make_rectangle_face','make_rectangle_wire','make_circle_face','make_circle_wire','make_polyline_wire',
    'make_line_redge','make_circle_redge','make_wire_from_edges_rwire','make_face_from_wire_rface','make_extrude_rsolid']),
};
const solidRoots = new Set(['box','cylinder','cut','union','extrude','fillet','make_fillet_rsolid',
  'make_box_rsolid','make_cylinder_rsolid','make_cut_rsolid','make_union_rsolid','make_extrude_rsolid']);

const splineOps = new Set(['make_bspline_surface_rface','make_bezier_surface_rface','bezier_surface']);
const sheetMoves = new Set(['translate','rotate','mirror','scale','make_translate_rshape','make_rotate_rshape','make_mirror_rshape']);

// Mirror independent_extended.layout. A repeated closing point keeps the
// rectangle on the dimension-linked path.
function extendedPolyline(points:unknown) {
  if (!Array.isArray(points)) return false;
  return points.length>5 || (points.length===5 && JSON.stringify(points[0])!==JSON.stringify(points[4]));
}

export async function catpartSource(input:NativeInput, projects=input.root) {
  const {root,source,bytes,archive} = input;
  const record = await modelRecord(root,source,bytes,archive,input.readPublished,true);
  if (!record?.manifest || !record.manifestInfo || record.issue) return;
  const {engine,geometry_kind,design_status} = record.manifestInfo;
  const design = record.design;
  if (!design || record.capture) return;
  const nodes=design.nodes;
  let i=nodes.length-1;
  while (i>0 && sheetMoves.has(nodes[i].op)) i--;
  let kind:'solid'|'surface';
  let sheetPaths:string[][]|undefined;
  // A wire and its face alone are not a solid. The operation consuming the
  // profile, before any outer placements, decides which writer can handle it.
  if (solidRoots.has(nodes[i].op) && nodes.every(node=>solidOps[design.engine].has(node.op))) {
    if (geometry_kind !== undefined && geometry_kind !== 'solid') return;
    kind='solid';
  } else {
    if (engine !== 'cadflow' || design_status!=='captured' || (geometry_kind !== undefined && geometry_kind !== 'surface')) return;
    // Only outer placements are supported. Check the actual boundary against
    // the source in the writer before a rectangle is accepted.
    const face=nodes[i];
    if (face.params.uv_outer != null || face.params.uv_holes != null) return;
    const wire=nodes[i-1];
    const points = wire?.params.points;
    const last = Array.isArray(points) ? points[4] : undefined;
    const plane = face.op==='face' && wire?.op==='polyline' && Array.isArray(points)
      && ((points.length===4 && wire.params.closed===true)
        || (points.length===5 && Array.isArray(points[0]) && Array.isArray(last)
          && points[0].every((v,j)=>v===last[j])));
    const lineWire = face.op==='make_face_from_wire_rface' && wire?.op==='make_wire_from_edges_rwire'
      && wire.inputs.length===4 && nodes.slice(0,i-1).every(n=>n.op==='make_line_redge');
    if (face.op==='sew' || face.op==='sew_faces_rshell') {
      // Count occurrences in topological order before expanding a shared DAG.
      // The three datum planes and each sheet consume 33 CGM records even
      // without a net. Actual pole and line counts are checked by the writer.
      const byId=new Map<string,{node:typeof face;count:number;bytes:number}>();
      for (const node of nodes) {
        let count=0, bytes=0;
        if (splineOps.has(node.op)) {
          if (node.params.uv_outer!=null || node.params.uv_holes!=null ||
              (node.params.weights!=null && (!Array.isArray(node.params.weights) ||
                node.params.weights.some(row=>!Array.isArray(row) || row.some(w=>w!==1))))) return;
          count=1;
        } else {
          if (!sheetMoves.has(node.op) && node.op!=='sew' && node.op!=='sew_faces_rshell') return;
          if (new Set(node.inputs).size!==node.inputs.length) return;
          for (const id of node.inputs) {
            const child=byId.get(id);
            if (!child) return;
            count+=child.count;
            bytes+=child.bytes;
          }
        }
        bytes+=count*Buffer.byteLength(JSON.stringify(node.id));
        if (33*(count+3)>=65536 || bytes>4*1024*1024) return;
        byId.set(node.id,{node,count,bytes});
      }
      const pending=[{id:design.root,index:0}];
      sheetPaths=[];
      while (pending.length) {
        const top=pending[pending.length-1];
        const {inputs}=byId.get(top.id)!.node;
        if (top.index<inputs.length) pending.push({id:inputs[top.index++],index:0});
        else {
          if (!inputs.length) sheetPaths.push(pending.map(item=>item.id));
          pending.pop();
        }
      }
      if (sheetPaths.length<2) return;
    } else if (!plane && !lineWire && !splineOps.has(face.op)) return;
    kind='surface';
  }
  const referenceInputs = kind==='surface' && splineOps.has(nodes[i].op) && record.observedAnalysis===4 && record.observedControlAnalysis===2
    ? verifiedReferenceInputs(design,record.observedParameters ?? []) : new Set<string>();
  // The same bytes can be opened outside their verified publication. A change
  // of capture authority between selection and writing invalidates the menu.
  const headingIds=kind==='solid' && record.observedHeadingIds?.length ? record.observedHeadingIds : undefined;
  const legacyCapture=kind==='solid' && record.legacyCapture===true;
  const token = createHash('sha256').update(record.manifest)
    .update(legacyCapture || headingIds ? '\0solid-evidence:'+JSON.stringify({legacyCapture,headingIds}) : '')
    .update(referenceInputs.size ? '\0reference-poles:'+JSON.stringify([...referenceInputs]) : '').digest('hex');
  const operations=new Set(nodes.map(n=>n.op));
  const fixedHistory=kind==='solid' && (nodes.some(n=>n.op==='fillet' || n.op==='make_fillet_rsolid' ||
    (n.op==='polyline' || n.op==='make_polyline_wire') && extendedPolyline(n.params.points) ||
    n.op==='make_wire_from_edges_rwire' && n.inputs.length>4) ||
    (operations.has('union') || operations.has('make_union_rsolid')) &&
    !['cut','make_cut_rsolid','box','make_box_rsolid'].some(op=>operations.has(op)) &&
    nodes.some(n=>n.op.includes('circle') || n.op.includes('cylinder')));
  return {token,kind,manifest:record.manifest,parameters:design.parameters.map(p=>p.name),fixedHistory,
    hasBoolean:kind==='solid' && ['cut','union','make_cut_rsolid','make_union_rsolid'].some(op=>operations.has(op)),
    referenceInputs, sheetPaths,
    referenceWeightNode:referenceInputs.size && Array.isArray(nodes[i].params.weights) ? nodes[i] : undefined,
    referenceSurface:kind==='surface' && splineOps.has(nodes[i].op) ? {
      path:nodes.slice(i).reverse().map(n=>n.id),
      kind:nodes[i].op==='make_bspline_surface_rface' ? 'BSpline' as const : 'Bezier' as const,
    } : undefined,
    labels:new Map(design.parameters.map(p=>[p.name,p.label])),
    projects, hasExtrusion:kind==='solid' && nodes.some(n=>n.op==='extrude' || n.op==='make_extrude_rsolid'),
    hasCircles:kind==='solid' && nodes.some(n=>n.op.includes('circle') || n.op.includes('cylinder')),
    featureIds:new Set(design.nodes.map(node=>node.id)),
    headingIds,legacyCapture};
}

type ReferenceCoordinate = {u:number;v:number;axis:'X'|'Y'|'Z';scale:number};
type ReferenceLink = {name:string;root:string;label?:string;coordinates:ReferenceCoordinate[]};
type ReferenceGrid = {path:string[];kind:'Bezier'|'BSpline';points:string[][];inventoryOnly?:true};
type ReferenceTerm = {name:string;scale:number};
type Slot = [number,number];
type ReferenceWeightUse = {name:string;sourceSlot:Slot;weight:number;carrierSlot?:Slot};
type ReferenceReport = {
  reference_points:string[][];
  reference_weight_uses?:ReferenceWeightUse[];
  reference_links?:{
    source_parameters:Record<string,string>;formula_count:number;
    native_constraints:boolean;stored_values_verified:boolean;sheet_follows_datums:boolean;
    bindings:(Omit<ReferenceCoordinate,'scale'> & (ReferenceTerm | {terms:ReferenceTerm[]}))[];
  };
};

function validSlot(slot:unknown):slot is Slot {
  return Array.isArray(slot) && slot.length===2 && slot.every(n=>Number.isSafeInteger(n) && n>0);
}

/** An empty result means no approved weights. Undefined rejects an incomplete or inconsistent grid report. */
export function checkedWeightUses(report:ReferenceReport, source:NonNullable<Awaited<ReturnType<typeof catpartSource>>>) {
  const node=source.referenceWeightNode, weights=node?.params.weights;
  const {reference_weight_uses:uses,reference_points:points}=report;
  const pending=node ? referenceWeightInputs(node,source.referenceInputs) : new Map<string,string>();
  if (uses===undefined && !pending.size) return [];
  if (!Array.isArray(weights) || !Array.isArray(uses) || !uses.length || uses.length!==pending.size) return;
  const carriers=new Set<string>();
  const result:ReferenceWeightUse[]=[];
  for (const row of uses) {
    if (!row || !validSlot(row.sourceSlot)) return;
    const {name,sourceSlot,weight,carrierSlot}=row;
    const [u,v]=sourceSlot, key=`weights.${u-1}.${v-1}`;
    const line=weights[u-1];
    if (typeof name!=='string' || pending.get(key)!==name || !Array.isArray(line) ||
        !Number.isFinite(weight) || weight<=0 || line[v-1]!==weight) return;
    pending.delete(key);
    if (carrierSlot!==undefined) {
      if (!validSlot(carrierSlot) || !points[carrierSlot[0]-1]?.[carrierSlot[1]-1] ||
          carriers.has(carrierSlot.join('/')) ||
          !((weights.length===points.length && line.length===points[0].length) ||
            (weights.length===points[0].length && line.length===points.length))) return;
      carriers.add(carrierSlot.join('/'));
    }
    result.push({name,sourceSlot,weight,...(carrierSlot && {carrierSlot})});
  }
  if (carriers.size && carriers.size!==result.length) return;
  return result;
}

// Only report coordinates actually linked in the finished carrier. These
// dimensions move the reference net and never count as surface drivers.
function poleLinks(report:ReferenceReport, source:NonNullable<Awaited<ReturnType<typeof catpartSource>>>) {
  const links=report.reference_links;
  if (!links || links.native_constraints!==true || links.stored_values_verified!==true ||
      links.sheet_follows_datums!==false || !Array.isArray(links.bindings) ||
      !links.bindings.length || links.bindings.length!==links.formula_count) return;
  const roots=new Map<string,ReferenceLink>();
  for (const [name,root] of Object.entries(links.source_parameters)) {
    if (!source.referenceInputs.has(name) || typeof root!=='string' || !root.trim() || roots.has(root)) return;
    roots.set(root,{name,root,label:source.labels.get(name),coordinates:[]});
  }
  const slots=new Set<string>();
  for (const binding of links.bindings) {
    const {u,v,axis}=binding;
    const slot=[u,v,axis].join('/');
    if (!Number.isSafeInteger(u) || !Number.isSafeInteger(v) || !report.reference_points[u-1]?.[v-1]
      || !['X','Y','Z'].includes(axis) || slots.has(slot)) return;
    slots.add(slot);
    for (const term of 'terms' in binding ? binding.terms : [binding]) {
      const link=roots.get(term.name);
      if (!link || !Number.isFinite(term.scale) || !term.scale) return;
      link.coordinates.push({u,v,axis,scale:term.scale});
    }
  }
  const values=[...roots.values()];
  if (values.length && values.every(row=>row.coordinates.length)) return values;
}

// Resolve only a native Git binary. The writer also calls git by name, so give it only that directory.
async function trustedGit(projects:string, explicit?:string) {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const candidates = explicit ? [explicit] : (process.env.PATH ?? '').split(path.delimiter)
    .filter(dir=>path.isAbsolute(dir)).map(dir=>path.join(dir,name));
  for (const candidate of candidates) {
    if (path.basename(candidate).toLowerCase() !== name) continue;
    const binary = await fs.realpath(candidate).catch((error:NodeJS.ErrnoException)=>{
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    });
    if (!binary || inside(projects,binary) || inside(projects,await fs.realpath(path.dirname(candidate)))) continue;
    if ((await fs.stat(binary)).isFile()) return candidate;
  }
  throw new HttpError(503,tr('请配置项目外的 Git 可执行文件。','Configure a trusted Git executable outside the projects directory.'));
}

// A dedicated embedded Python can have prefix == base_prefix. Check actual isolation and search paths.
const isolated = `import pathlib, runpy, sys
sys.argv.pop(0)
projects = pathlib.Path(sys.argv.pop()).resolve()
if not sys.flags.isolated or not sys.flags.no_user_site or any(pathlib.Path(p).resolve().is_relative_to(projects) for p in sys.path):
    sys.exit("Expected an isolated Python environment outside projects")
sys.path.insert(0, str(pathlib.Path(sys.argv[0]).parent))`;
// Use only the pinned writer. Some upstream modules optionally import a
// separately licensed parser called 'catpart' if the Python environment has it.
const launch = `${isolated}
bundled = sys.argv.pop(1) == "bundled"
if bundled:
    sys.modules["catpart"] = None
runpy.run_path(sys.argv[0])["main"](workbench=True, bundled=bundled)`;

type WriterConfig = NonNullable<ReturnType<typeof labConfig>>;
type Part = NonNullable<Awaited<ReturnType<typeof catpartSource>>>;

async function checkedRuntime(config:WriterConfig, root:string, env:NodeJS.ProcessEnv, cwd:string, failure:HttpError) {
  const checkout = await fs.realpath(config.checkout);
  if (inside(root,checkout) || (config.bundled ? checkout !== bundledCheckout(service)
    : !(await fs.lstat(path.join(checkout,'.git'))).isDirectory())) throw failure;
  const git = config.bundled ? undefined : await trustedGit(root,config.git);
  env.PATH=path.dirname(git ?? config.python)+(process.platform==='win32' ? '' : ':/usr/bin:/bin');
  // Both Python entry points pin HEAD before importing the writer's capacity rules.
  if (git) {
    const status = await run(git,['--no-optional-locks','-C',checkout,'-c','core.fsmonitor=false',
      'status','--porcelain','--ignored','--untracked-files=all'],{cwd,env,timeout:10_000,windowsHide:true});
    if (status.stdout) throw failure;
  }
  return checkout;
}

function refusal(code:string) {
  let message:string;
  switch (code) {
    case 'history-limit': message=tr('历史已超出内置回放容量（最多 2,048 次展开、256 层）。',
      'This history exceeds the built-in replay limit of 2,048 expanded nodes or 256 levels.'); break;
    case 'upper-rectangular-pocket': message=tr('内置写入暂不支持从顶面切入的矩形盲槽。',
      'The built-in writer does not yet support rectangular blind pockets from the top face.'); break;
    case 'coaxial-cuts': message=tr('内置写入暂不支持这种同轴孔组合。',
      'The built-in writer does not yet support this combination of coaxial cuts.'); break;
    case 'geometry-record-limit': message=tr('几何记录超出内置容量。若启用了参考骨架，可关闭后重试，或分组导出。',
      'Too many geometry records. Turn off the optional skeleton if enabled, or export separate groups.'); break;
    case 'pad-limit': message=tr('内置阶梯轴最多支持 11 级圆柱拉伸。',
      'The built-in writer supports up to 11 circular Pads in a stepped shaft.'); break;
    case 'outline-limit': message=tr('轮廓需为闭合正交多边形，最多 40 条边。',
      'Use a closed orthogonal outline with at most 40 edges.'); break;
    case 'feature-limit': message=tr('当前内置写入最多支持 18 次独立圆孔切除。',
      'The built-in writer currently supports up to 18 separate circular cuts.'); break;
    case 'display-rank': message=tr('圆弧显示所需的顶点过多。请减少孔数或简化圆形轮廓。',
      'The circular display needs too many vertices. Reduce the hole count or simplify circular profiles.'); break;
    case 'display-chord': message=tr('圆弧显示无法满足弦高误差要求。请检查圆弧半径和孔到外缘的间距。',
      'The circular display cannot meet the chord tolerance. Check radii and clearance to the outer rim.'); break;
    case 'pocket-depth': message=tr('请从外表面开孔，盲孔底厚需至少保留 0.01 mm。',
      'Start the cut at an exterior face and leave at least 0.01 mm under blind holes.'); break;
    case 'pocket-spacing': message=tr('请检查孔间距和孔到外缘的间距，避免相交或相切。',
      'Check hole spacing and edge clearance for intersections or tangencies.'); break;
    case 'source-mismatch': return {code,message:tr('STEP 与建模记录不一致。请重新构建后导出。',
      'STEP and design record disagree. Rebuild before exporting.'),alternatives:[]};
    case 'writer-refused': message=tr('内置写入器未能生成可核对的 CATPart。请检查建模记录并重新构建。',
      'The writer could not produce a checked CATPart. Review the design record and rebuild.'); break;
    case 'unsupported-profile': message=tr('内置写入器不支持此轮廓或特征组合。请简化模型。',
      'The built-in writer cannot represent this profile or feature combination. Simplify the model.'); break;
    default: return;
  }
  return {code,message:message+tr('也可直接使用 STEP。',' You can also use STEP directly.'),alternatives:['STEP']};
}

const checkProfile = `${isolated}
import json
design = json.load(sys.stdin.buffer)['design_record']
checkout = pathlib.Path(sys.argv[1]) if sys.argv[1] else None
if sys.argv[2] == "bundled":
    sys.modules["catpart"] = None
print(runpy.run_path(sys.argv[0])['check_profile'](design, checkout, sys.argv[2] == 'bundled'))`;

/** With a route's pending map, share only concurrent compiler output for the same
 * manifest and evidence. Standalone callers always run their own check. */
export async function profileRefusal(config:WriterConfig, part:Part, pending?:Map<string,Promise<string>>) {
  if (!part.hasExtrusion && !part.hasCircles && !part.hasBoolean && !part.fixedHistory &&
      (part.kind!=='solid' || part.featureIds.size<=256)) return;
  const failure = new HttpError(503,config.bundled ? tr('无法检查 CATPart 轮廓。','Could not check the CATPart profile.')
    : tr('内置写入轮廓检查失败，请检查独立 Python 环境。',
    'Built-in profile check failed. Check the isolated Python environment.'));
  try {
    const root = await fs.realpath(part.projects);
    if (inside(root,await fs.realpath(config.python)) || inside(root,await fs.realpath(path.dirname(config.python)))
      || inside(root,await fs.realpath(writer))) throw failure;
    const env:NodeJS.ProcessEnv = {};
    if (process.platform==='win32') env.SystemRoot=process.env.SystemRoot;
    const checkout = part.hasCircles || part.hasBoolean || part.fixedHistory
      ? await checkedRuntime(config,root,env,path.dirname(writer),failure) : '';
    let result=pending?.get(part.token);
    if (!result) {
      const check = run(config.python,['-I','-S','-B','-X','utf8','-c',checkProfile,writer,checkout,
        config.bundled ? 'bundled' : 'checkout',root],
        {cwd:path.dirname(writer),env,timeout:10_000,windowsHide:true});
      result=Promise.all([check,pipeline([part.manifest],check.child.stdin!)])
        .then(([{stdout}])=>stdout.trim()).finally(()=>pending?.delete(part.token));
      pending?.set(part.token,result);
    }
    const code=await result;
    if (code==='supported') return;
    const issue=refusal(code);
    if (issue) return issue;
  } catch {
    throw failure;
  }
  throw failure;
}

export async function canWriteProfile(config:WriterConfig, part:Part):Promise<boolean> {
  return !await profileRefusal(config,part);
}

export async function experimentalCatpart(projects:string, config:NonNullable<ReturnType<typeof labConfig>>,
  read:()=>Promise<NativeInput>, token:string, limit:number) {
  const input = await read(), source = await catpartSource(input);
  const stale = new HttpError(409,tr('STEP 或建模记录已变更或无效，请重新构建并打开导出菜单。',
    'STEP or design record changed or is invalid. Rebuild and reopen the export menu.'));
  if (!source || source.token !== token) throw stale;
  if (config.skeleton && source.fixedHistory) throw new HttpError(422,
    tr('此构造暂不支持附加参考骨架。','A reference skeleton is unavailable for this construction.'));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'studio-catpart-'));
  const runtimeError = new HttpError(503,config.bundled ? tr('内置 CATPart 写入器不可用。','The built-in CATPart writer is unavailable.')
    : tr('请检查独立实验环境、OCCT 和受信任的干净 catre 检出目录。',
      'Check the isolated lab environment, OCCT and trusted clean catre checkout.'));
  try {
    const root = await fs.realpath(projects);
    if (inside(root,await fs.realpath(config.python))
      || inside(root,await fs.realpath(path.dirname(config.python))) || inside(root,await fs.realpath(writer))) throw runtimeError;
    const env:NodeJS.ProcessEnv = {TMPDIR:cwd,TEMP:cwd,TMP:cwd,HOME:cwd};
    if (process.platform === 'win32') {
      env.SystemRoot = process.env.SystemRoot;
      env.USERPROFILE = cwd;
    }
    const checkout=await checkedRuntime(config,root,env,cwd,runtimeError);
    const options = {cwd,env,timeout:120_000,maxBuffer:4*1024*1024,windowsHide:true};
    await fs.writeFile(path.join(cwd,'source.step'),input.bytes);
    await fs.writeFile(path.join(cwd,'manifest.json'),source.manifest);
    // Only verified publication evidence may authorize titles in the Workbench writer.
    if (source.headingIds) await fs.writeFile(path.join(cwd,'headings.json'),JSON.stringify(source.headingIds));
    if (config.skeleton && source.referenceInputs.size)
      await fs.writeFile(path.join(cwd,'reference-inputs.json'),JSON.stringify([...source.referenceInputs]));
    const args = ['-I','-B','-X','utf8','-c',launch,writer,config.bundled ? 'bundled' : 'checkout','--catre',checkout];
    if (source.kind==='surface') args.push('--shape-kind',source.sheetPaths ? 'spline-set' : 'surface');
    else if (source.parameters.length) {
      args.push('--link-parameters');
      if (source.legacyCapture) args.push('--legacy-capture');
    }
    if (config.skeleton) args.push('--reference-skeleton');
    const {stdout} = await run(config.python,[...args,'source.step','manifest.json','result.CATPart',root],options);
    const report = JSON.parse(stdout.trim().split('\n').at(-1)!);
    const linkage:'none'|'partial'|'complete' = report.parameter_linkage;
    const links = report.parameter_links;
    const unavailable:Record<string,string> = source.kind==='surface'
      ? Object.fromEntries(source.parameters.map(name=>[name,'surface-rebuild-required'])) : links?.unavailable ?? {};
    const verificationStages={generated:true,opened:false,parameterUpdated:false,reopened:false,geometryCompared:false};
    if (report.format_release!=='R21' || report.cross_version_verified!==false || report.catia_verified!==false
      || Object.entries(verificationStages).some(([key,value])=>report.verification_stages?.[key]!==value)
      || report.source_sha256 !== createHash('sha256').update(input.bytes).digest('hex')
      || report.input_verification?.method !== 'occt') throw runtimeError;
    let referenceLinks:ReferenceLink[]|undefined;
    let referenceGrid:ReferenceGrid|undefined;
    let referenceWeightUses:ReferenceWeightUse[]|undefined;
    let referenceUnlinked:string[]|undefined;
    let referenceIssue:'unverified'|'unsupported'|undefined;
    const offlineOnly=(source.sheetPaths?.length ?? 0)>3;
    const mesh:{shell_faces:number;points:number;index_bytes:1|2}|undefined=report.plate_display ?? report.round_display;
    if (mesh !== undefined && (source.kind!=='solid' ||
      (report.plate_display ? report.backend!=='CircularPockets' : !['RoundPockets','PlacedCylinder','SteppedPads'].includes(report.backend)) ||
      !Number.isSafeInteger(mesh?.shell_faces) || mesh.shell_faces!==(report.backend==='PlacedCylinder' ? 4 : report.topology?.at(-1)?.faces) ||
      !Number.isSafeInteger(mesh.points) || mesh.points<1 || mesh.points>65534 || [255,256].includes(mesh.points) ||
      mesh.index_bytes!==(mesh.points>256 ? 2 : 1))) throw runtimeError;
    const display=mesh && {shellFaces:mesh.shell_faces,points:mesh.points,indexBytes:mesh.index_bytes};
    const historicalEvidence=report.sheet_kind==='experimental_spline' && !offlineOnly
      ? {scope:'offline-spline-samples',installation:'B33',version:'V5-6R2023 SP4',referenceEditsDriveSurface:false} : undefined;
    if (historicalEvidence && (typeof report.geometry_release!=='string' ||
      Object.entries(historicalEvidence).some(([key,value])=>report.historical_evidence?.[key]!==value))) throw runtimeError;
    if (source.kind==='surface') {
      const count=source.sheetPaths?.length ?? 1;
      const scope = !config.skeleton ? 'geometry-only' : report.sheet_kind==='experimental_spline'
        ? 'reference-poles-only' : 'reference-corners-only';
      if (report.shape_kind!=='surface' || !['plane','experimental_spline'].includes(report.sheet_kind)
        || report.input_verification.faces!==count || report.solids!==0 || report.sheets!==count
        || report.sheet_parametric!==false || report.sheet_follows_datums!==false || report.live_geometry!==false
        || report.reference_skeleton!==config.skeleton || report.edit_scope!==scope
        || linkage!=='none' || links!==undefined) throw runtimeError;
      if (source.sheetPaths) {
        const paths=new Set(source.sheetPaths.map(path=>JSON.stringify(path)));
        if (report.sheet_kind!=='experimental_spline' || report.input_verification.design_checked!==true ||
            typeof report.geometry_release!=='string' ||
            (offlineOnly && (report.offline_only!==true || report.historical_evidence!==undefined)) ||
            !Number.isInteger(report.geometry_records) || report.geometry_records<33*(count+3) || report.geometry_records>=65536 ||
            report.sheet_topology!=='independent-explicit-sheets' || report.sewn!==false || report.shared_topology!==false ||
            !Array.isArray(report.surfaces) || report.surfaces.length!==count ||
            report.surfaces.some((row:{source_path:string[]})=>!paths.delete(JSON.stringify(row.source_path))) ||
            report.reference_links!==undefined || report.reference_points!==undefined || report.reference_issue!==undefined ||
            (config.skeleton ? !Number.isInteger(report.reference_features) || report.reference_features<=0
              : report.reference_features!==0)) throw runtimeError;
      } else if (scope==='reference-poles-only') {
        if (report.reference_links===undefined) {
          if (report.reference_issue!=='unsupported') throw runtimeError;
          referenceIssue=source.parameters.length && !source.referenceInputs.size ? 'unverified' : 'unsupported';
        }
        if (report.reference_links!==undefined || report.reference_points!==undefined) {
          const surface=source.referenceSurface;
          // U/V lengths are physical spans. Pole indices address the finished
          // carrier's grid, which can be refined or transposed from the source.
          const points:string[][]=report.reference_points;
          const pathIds=report.surfaces?.[0]?.source_path;
          if (!surface || !Array.isArray(pathIds) || pathIds.length!==surface.path.length ||
              surface.path.some((id,i)=>pathIds[i]!==id) ||
              !Array.isArray(points) || !Array.isArray(points[0]) || !points[0].length ||
              points.some(row=>!Array.isArray(row) || row.length!==points[0].length ||
                row.some(name=>typeof name!=='string' || !name.trim())) ||
              new Set(points.flat()).size!==points.length*points[0].length) throw runtimeError;
          if (report.reference_links!==undefined) {
            referenceLinks=poleLinks(report,source);
            if (!referenceLinks || report.reference_issue!==undefined) throw runtimeError;
            referenceGrid={...surface,points};
          } else referenceGrid={...surface,points,inventoryOnly:true};
          const drivers=new Set(referenceLinks?.map(row=>row.name));
          const missing=source.parameters.filter(name=>!drivers.has(name));
          if (missing.length) referenceUnlinked=missing;
        }
      } else if (report.reference_links!==undefined || report.reference_issue!==undefined || report.reference_points!==undefined)
        throw runtimeError;
    } else if (!report.operations?.length
      || (config.skeleton && (report.reference_skeleton !== true || report.skeleton_drives_solid !== false))
      || !['none','partial','complete'].includes(linkage)
      || (source.parameters.length ? links?.native_constraints !== (linkage !== 'none')
        : linkage !== 'none' || links !== undefined)) throw runtimeError;
    if (referenceGrid) {
      const uses=checkedWeightUses(report,source);
      if (!uses) throw runtimeError;
      if (uses.length) {
        if (report.input_verification.design_checked!==true || !Array.isArray(report.surfaces) ||
            report.surfaces.length!==1) throw runtimeError;
        referenceWeightUses=uses;
      }
    } else if (report.reference_weight_uses!==undefined) throw runtimeError;
    const missing = Object.keys(unavailable);
    if (missing.some(name=>!source.parameters.includes(name) || typeof unavailable[name] !== 'string')
      || (linkage === 'none' ? missing.length !== source.parameters.length : missing.length === source.parameters.length)
      || (linkage === 'complete' && missing.length)) throw runtimeError;
    // The isolated writer reports the features and formulas it read back from the finished part.
    // Older writer reports only locate roots. Do not reconstruct their consumers from source names.
    const historyFeatures:NativeHistoryFeature[]|undefined = linkage==='none' ? report.history_features : links?.history_features;
    let parameterLinks:NativeParameterLinks|undefined;
    if (historyFeatures!==undefined) {
      const names=source.parameters.filter(name=>!Object.hasOwn(unavailable,name));
      const linked=names.map(name=>({name,root:links?.source_parameters?.[name],label:source.labels.get(name)}));
      parameterLinks={linked,unbound:missing};
      const validIds=(ids:string[])=>Array.isArray(ids) && ids.every(id=>source.featureIds.has(id));
      if (source.kind!=='solid' || (source.legacyCapture && linked.length)
        || linked.some(({root})=>typeof root!=='string' || !root.trim())
        || new Set(linked.map(({root})=>root.toLowerCase())).size!==linked.length
        || !Array.isArray(historyFeatures) || historyFeatures.length!==report.operations.length
        || historyFeatures.some((row,i)=>!row || row.step!==i+1 || row.kind!==report.operations[i]?.toLowerCase()
          || typeof row.treeName!=='string' || !row.treeName.trim() || !source.featureIds.has(row.sourceId)
          || (row.primitiveId!==undefined && !source.featureIds.has(row.primitiveId))
          || (row.profileSources!==undefined && (!Array.isArray(row.profileSources) || !row.profileSources.length ||
            row.profileSources.some(group=>!group?.sourceIds?.length || !validIds(group.sourceIds) || !validIds(group.placements))))
          || (row.groupIds!==undefined && !validIds(row.groupIds)) || !validIds(row.placements))
        || (linked.length ? !indexHistoryDrivers(parameterLinks,historyFeatures)
          : historyFeatures.some(row=>!Array.isArray(row.driverInputs) || row.driverInputs.length))) throw runtimeError;
    }
    const output = path.join(cwd,'result.CATPart'), stat = await fs.lstat(output);
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new HttpError(422,config.bundled
      ? tr('CATPart 文件无效或过大。','Invalid or oversized CATPart file.') : tr('实验输出无效或过大。','Invalid or oversized lab output.'));
    const current=await read();
    if (current.revision!==input.revision || (await catpartSource(current))?.token !== token) throw stale;
    const semanticLimits: {conditional_reach_parameters?:string[]}[] = links?.semantic_limits ?? [];
    const conditionalReachParameters = [...new Set(semanticLimits.flatMap(limit=>limit.conditional_reach_parameters ?? []))];
    return {bytes:await fs.readFile(output),linkage,unavailable,sourceSha256:report.source_sha256 as string,
      formatRelease:'R21',crossVersionVerified:false,catiaVerified:false,verificationStages,
      ...(historicalEvidence && {historicalEvidence,geometryRelease:report.geometry_release as string}),
      ...(offlineOnly && {offlineOnly:true as const,geometryRelease:report.geometry_release as string}),
      ...(display && (report.plate_display ? {plateDisplay:display} : {roundDisplay:display})),
      ...(report.normalized_extrusion_direction===true && {normalizedExtrusionDirection:true as const}),
      ...(source.kind==='solid' && report.offline_only===true && {offlineOnly:true as const}),
      ...(historyFeatures && {historyFeatures,parameterLinks}),
      ...(semanticLimits.length ? {semanticLimits,limitsEnforcedInCatia:false,conditionalReachParameters} : {}),
      catpartKind:source.kind,referenceLinks,referenceIssue,referenceUnlinked,referenceGrid,
      ...(referenceWeightUses && {referenceWeightUses}),
      ...(source.kind==='surface' ? {sheetKind:report.sheet_kind,
        ...(source.sheetPaths && {sheetCount:source.sheetPaths.length,sheetTopology:'independent-explicit-sheets' as const,sewn:false as const}),
        editScope:report.edit_scope,liveGeometry:false,sheetFollowsDatums:false} : {operations:report.operations,
          skeletonParameters:links?.skeleton_parameters,sourceParameters:links?.source_parameters}),
      revision:input.revision,referenceSkeleton:config.skeleton};
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const reason = (error as {stderr?:string}).stderr?.match(/CATPart export refused: ([a-z-]+)\s*$/)?.[1];
    const issue=reason && refusal(reason);
    if (issue) throw new HttpError(422,issue.message);
    throw runtimeError;
  } finally {
    await fs.rm(cwd,{recursive:true,force:true});
  }
}
