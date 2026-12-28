import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { currentCapture, frozenDesign, observedDesign, type frozenPublication, type ObservedPattern, type ObservedWorkplane } from './design-context.js';
import { safePath, HttpError } from './storage.js';
import { DESIGN_INLINE_BYTES, DESIGN_STORED_BYTES, InvalidDesignArchive, openDesignManifest, StaleDesignArchive } from './design-storage.js';
import { tr } from '../shared/i18n.js';
import { parseDesignRecord, withholdDerivedGridRules, type DesignRecord, type ExactSlope } from '../shared/design-record.js';

const run = promisify(execFile);
const resources = fileURLToPath(new URL('../resources/parametric/', import.meta.url));
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const ps = ['-NoProfile', '-NonInteractive', '-NoLogo'];
const probeOptions = { windowsHide: true, timeout: 8000 };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function freecad() {
  if (process.platform !== 'win32') return;
  // Resolve the registered installer, never a project-supplied PATH or command.
  const script = [
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
    "Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\FreeCAD*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\FreeCAD*' -ErrorAction SilentlyContinue",
    "| Where-Object { $_.Publisher -eq 'FreeCAD Team' -and $_.DisplayIcon -match 'FreeCAD\\.exe$' }",
    '| Sort-Object DisplayVersion -Descending | ForEach-Object { $_.DisplayIcon }',
  ];
  const {stdout} = await run(powershell, [...ps, '-Command', script[0]+'; '+script.slice(1).join(' ')], probeOptions);
  for (const icon of stdout.trim().split(/\r?\n/)) {
    if (!/^[a-z]:\\/i.test(icon)) continue;
    const exe = path.join(path.dirname(icon),'FreeCADCmd.exe');
    if ((await fs.stat(exe).catch(() => null))?.isFile()) return exe;
  }
}

// Fast path for the unchanged bundled template, including older installations.
export async function plateSpec(root: string, source: string, bytes: Buffer, archive?: string) {
  // The export menu shows the published STEP under its part name. The template
  // record stays in the publication archive. Always verify the selected bytes.
  if (archive && /^parametric\/exports\/[^/]+$/.test(archive)) source = archive + '/plate.step';
  if (!/^parametric\/exports\/[^/]+\/plate\.step$/i.test(source)) return;
  const file = await safePath(root,source.replace(/\.step$/i,'.build.json'),false);
  const record = await fs.readFile(file,'utf8').then(text => JSON.parse(text), e => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (!record) return;
  if (record.source_sha256 !== digest(bytes) || record.notebook_sha256 !== digest(await fs.readFile(path.join(resources,'templates/plate.py')))) return;
  const {LENGTH,WIDTH,THICKNESS,HOLE_ROWS,HOLE_COLUMNS,HOLE_MARGIN,HOLE_DIAMETER} = record.parameters;
  if (![LENGTH,WIDTH,THICKNESS,HOLE_MARGIN,HOLE_DIAMETER].every(n => Number.isFinite(n) && n>0 && n<=10000)
      || ![HOLE_ROWS,HOLE_COLUMNS].every(n => Number.isInteger(n) && n>=0 && n<=8)) return;
  if (record.template !== 'plate' || record.schema_version !== 1) return;
  if (HOLE_ROWS && HOLE_COLUMNS && (HOLE_MARGIN <= HOLE_DIAMETER/2 || HOLE_MARGIN >= Math.min(LENGTH, WIDTH)/2
      || LENGTH-2*HOLE_MARGIN <= HOLE_DIAMETER*(HOLE_COLUMNS-1)
      || WIDTH-2*HOLE_MARGIN <= HOLE_DIAMETER*(HOLE_ROWS-1))) return;
  const volume = (LENGTH*WIDTH - HOLE_ROWS*HOLE_COLUMNS*Math.PI*(HOLE_DIAMETER/2)**2)*THICKNESS;
  if (!Number.isFinite(record.volume_mm3) || Math.abs(volume - record.volume_mm3) > volume*1e-5) return;
  const points = [];
  const coord = (size:number,count:number,i:number) => count===1 ? 0 : (size-2*HOLE_MARGIN)*(i/(count-1)-0.5);
  for (let j=0;j<HOLE_ROWS;j++) for (let i=0;i<HOLE_COLUMNS;i++) {
    points.push({row:j+1,column:i+1,x:coord(LENGTH,HOLE_COLUMNS,i),y:coord(WIDTH,HOLE_ROWS,j)});
  }
  return {LENGTH,WIDTH,THICKNESS,HOLE_DIAMETER,points};
}

type Primitive = {op:'box'|'cylinder', dims:number[], axis:number[], base:number[], label:string};
type Operation = {op:'cut'|'union', inputs:number[], label:string};
type Node = Primitive | Operation;

// Project records are untrusted. Only copy bounded numeric data and plain labels.
export function validateTree(tree:any): Node[] | undefined {
  const list = tree?.nodes;
  if (tree?.version!==1 || !Array.isArray(list) || !list.length || list.length>256) return;
  const vector = (v:any,n:number) => Array.isArray(v) && v.length===n && v.every((x:number)=>Number.isFinite(x) && Math.abs(x)<=1e6);
  const nodes:Node[] = [], used = new Set<number>();
  let edges = 0;
  for (const node of list) {
    const {op,dims,axis,base,inputs} = node ?? {};
    const label = typeof node?.label==='string' && /^[\p{L}\p{N}_]{1,48}$/u.test(node.label) ? node.label : '';
    if (op==='box' || op==='cylinder') {
      if (!vector(dims,op==='box'?3:2) || dims.some((x:number)=>x<1e-6) ||
          !vector(base,3) || !vector(axis,3) || Math.hypot(...axis)<1e-8) return;
      nodes.push({op,dims,base,axis,label});
    } else if (op==='cut' || op==='union') {
      if (!Array.isArray(inputs) || inputs.length<2 || (edges+=inputs.length)>512) return;
      for (const i of inputs) {
        if (!Number.isInteger(i) || i<0 || i>=nodes.length) return;
        used.add(i);
      }
      nodes.push({op,inputs,label});
    } else return;
  }
  if (used.size===nodes.length-1) return nodes;
}

type ModelRecord = {
  manifest?:Buffer;
  /** Small facts from these same bytes. No capture authority is implied. */
  manifestInfo?:{engine:unknown;geometry_kind:unknown;design_status:unknown;hasCapture:boolean};
  legacyCapture?:true;
  observedAnalysis?:number;
  observedParameters?:string[];
  observedHeadingIds?:string[];
  observedWorkplanes?:ObservedWorkplane[];
  observedPatterns?:ObservedPattern[];
  observedStock?:{node:string;step:string};
  /** Frozen, unplaced base for explicit stock-prism reconstruction only. */
  observedPrismStock?:{node:string;step:string};
  observedControlAnalysis?:2;
  observedSurfaceGridAnalysis?:1;
  withheldSurfaceGrid?:true;
  observedExactSlopes?:ExactSlope[];
  tree?:unknown; design?:DesignRecord; issue?:'invalid'|'stale'; capture?:'missing'|'too-large'|'unavailable'|'failed'; revision?:string;
};

type Reader = (relative:string)=>Promise<Buffer>;
type Frozen = Awaited<ReturnType<typeof frozenPublication>>;
const publications = new WeakMap<Reader,{publication:Frozen; source:string; root:string}>();

/** Only readers issued for a verified publication can attest to capture. */
export function manifestReader(publication:Frozen, root:string, source:string):Reader {
  const {original,origin,release:{archive}} = publication;
  const read:Reader = async name => {
    const manifest = archive.startsWith('parametric/exports/')
      ? path.posix.dirname(name) === archive && name.endsWith('.build.json')
      : name === archive + '/studio-build-manifest.json';
    if (!manifest || !original.formats.includes(source))
      throw new HttpError(404,tr('找不到此发布的构建记录','Publication manifest not found'));
    return origin.file(name);
  };
  publications.set(read,{publication,root,source});
  return read;
}

/** Read only the manifest belonging to the selected STEP, including immutable assembly publications. */
export async function modelRecord(root:string,source:string,bytes:Buffer,archive?:string,readPublished?:(relative:string)=>Promise<Buffer>,includeManifest=false):Promise<ModelRecord|undefined> {
  const folder = archive ?? path.posix.dirname(source);
  const files = /^builds\/[a-f0-9-]{36}$/.test(folder) ? ['studio-build-manifest.json']
    : /^parametric\/exports\/[a-zA-Z0-9_-]+$/.test(folder) ? ['blank.build.json','plate.build.json','cylinder.build.json'] : [];
  let issue:ModelRecord['issue'];
  const expected=files.length ? digest(bytes) : undefined;
  const frozen = readPublished && publications.get(readPublished);
  const local = async (relative:string, limit:number) => {
    const file = await safePath(root,relative);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size>limit) throw new InvalidDesignArchive();
    return fs.readFile(file);
  };
  const readArchive = frozen?.publication.origin.file ?? readPublished ?? (name=>local(name,DESIGN_STORED_BYTES));
  for (const name of files) {
    try {
      const relative = folder+'/'+name;
      const index = readPublished ? await readPublished(relative) : await local(relative,DESIGN_INLINE_BYTES);
      const {bytes:contents, data:record, opened} = await openDesignManifest(index,folder,readArchive,false,expected);
      const design=parseDesignRecord(record.design_record);
      const revision=typeof record.revision==='string' && /^[a-f0-9-]{36}$/.test(record.revision) ? record.revision : undefined;
      const tree=record.native_tree?.version===1 ? record.native_tree : undefined;
      const capture=['missing','too-large','unavailable','failed'].includes(record.design_status) ? record.design_status : undefined;
      const result:ModelRecord = {tree,design,revision,capture,
        issue:(record.design_record!==undefined && !design) || record.design_status==='invalid' ? 'invalid' : undefined};
      if (includeManifest) {
        result.manifest=contents;
        result.manifestInfo={engine:record.engine,geometry_kind:record.geometry_kind,
          design_status:record.design_status,hasCapture:record.design_capture!==undefined};
      }
      // Only the frozen source can distinguish pre-capture scripts with
      // sliders from deliberate symbolic graphs that have no capture.
      const unmarkedGrid=frozen && design && record.design_capture===undefined ? withholdDerivedGridRules(design) : undefined;
      if (frozen && frozen.root===root && frozen.source===source && frozen.publication.release.archive===archive
        && design && !result.issue && !capture && (record.design_capture || unmarkedGrid?.affected.size)) {
        const verified = await frozenDesign(frozen.publication,{root,source,hash:expected!,manifest:index,opened});
        if (verified?.unverifiedGridInputs && unmarkedGrid?.affected.size) {
          result.design=unmarkedGrid.record;
          result.withheldSurfaceGrid=true;
        }
        if (verified && record.design_capture) Object.assign(result,await observedDesign(frozen.publication,verified,{name,parsed:record,root}));
      }
      // Explicit symbolic graphs have no automatic capture. For recorded
      // scripts a matching current shape alone cannot prove a branch invariant.
      if (design && record.design_capture !== undefined && ((!currentCapture(record.design_capture,design) && !result.observedStock && !result.observedPrismStock)
        || (design.parameters.length && result.observedControlAnalysis!==2))) {
        result.legacyCapture = true;
        delete result.observedAnalysis;
        delete result.observedParameters;
        delete result.observedExactSlopes;
        delete result.observedPatterns;
        delete result.observedStock;
        delete result.observedPrismStock;
        const names = design.parameters.map(p=>p.name);
        if (names.length) result.design = {...design,nodes:design.nodes.map(node=>{
          const {direct_parameters,parameter_scales,parameter_affines,parameter_combinations,...geometry} = node;
          return {...geometry,parameter_refs:{},...(node.id===design.root ? {untraced_parameters:names} : {})};
        })};
      } else if (design && record.design_capture!==undefined && result.observedSurfaceGridAnalysis!==1) {
        const withheld=withholdDerivedGridRules(design);
        result.design=withheld.record;
        if (withheld.affected.size) result.withheldSurfaceGrid=true;
      }
      return result;
    } catch (error) {
      if (error instanceof StaleDesignArchive) { issue='stale'; continue; }
      if (error instanceof InvalidDesignArchive) { issue='invalid'; continue; }
      if (frozen && !(error instanceof SyntaxError) && !(error instanceof HttpError && error.status===404 && !frozen.publication.origin.hash(folder+'/'+name))) throw error;
      if ((error as NodeJS.ErrnoException).code!=='ENOENT' && !(error instanceof HttpError && error.status===404)) issue='invalid';
    }
  }
  if (issue) return {issue};
}

export async function historyRecord(...args:Parameters<typeof modelRecord>) {
  return (await modelRecord(...args))?.tree;
}

export function surfaceSpec(surface:any) {
  const point = (v:any)=>Array.isArray(v) && v.length===3 && v.every(x=>Number.isFinite(x) && Math.abs(x)<=1e6);
  const {op,curves}=surface ?? {};
  if (!Array.isArray(curves) || curves.length<2 || curves.length>32 ||
    !(op==='loft' || (op==='sweep' && curves.length===2))) return;
  const profiles=[];
  for (const curve of curves) {
    const {kind,center,radius,points}=curve ?? {};
    if (kind==='circle' && point(center) && Number.isFinite(radius) && radius>1e-6 && radius<=1e6)
      profiles.push({kind,center,radius});
    else if (Array.isArray(points) && points.every(point) && ((kind==='line' && points.length===2)
      || (kind==='spline' && points.length>=3 && points.length<=64))) profiles.push({kind,points});
    else return;
  }
  return {kind:'surface',op,profiles};
}

export async function nativeStatus() {
  return {freecad:!!await freecad().catch(()=>undefined)};
}

export async function nativeExport(root:string, source:string, format:'FCStd', archive?:string, readPublished?:Reader) {
  const file = await safePath(root,source);
  if ((await fs.stat(file)).size > 128*1024*1024) throw new HttpError(413,tr('STEP 文件超过 128 MB', 'STEP file exceeds 128 MB'));
  const bytes = await fs.readFile(file);
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'coserve-native-'));
  const options = {cwd, windowsHide:true, timeout:120000, maxBuffer:4*1024*1024};
  try {
    const exe = await freecad().catch(()=>undefined);
    if (!exe) throw new HttpError(409,tr('未找到本机 FreeCADCmd', 'FreeCADCmd was not found on this computer'));
    await fs.writeFile(path.join(cwd,'input.step'),bytes);
    const nodes = validateTree(await historyRecord(root,source,bytes,archive,readPublished));
    if (nodes) await fs.writeFile(path.join(cwd,'tree.json'),JSON.stringify(nodes));
    await run(exe,[path.join(resources,'freecad_tree.py')],options);
    if (await fs.stat(path.join(cwd,'unsupported')).catch(()=>null)) throw new HttpError(422,tr('无法等效重建此模型。支持带构建记录的长方体、圆柱和布尔运算，以及板件、圆盘、轴向通孔和三圆截面放样，请改用 STEP。', 'This model cannot be rebuilt equivalently. Supported: boxes, cylinders and Boolean operations with a build record, plus plates, discs, axial through holes and three-section lofts. Use STEP instead.'));
    const output = await fs.readFile(path.join(cwd,'model.'+format));
    if (!output.length) throw Error('empty output');
    return output;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502,tr(format+' 工作树生成失败，请检查本机 CAD 能力和源几何', format+' feature tree generation failed; check the local CAD tools and the source geometry'));
  } finally {
    await fs.rm(cwd,{recursive:true,force:true});
  }
}
