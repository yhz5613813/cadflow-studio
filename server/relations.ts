import { createHash } from 'node:crypto';
import { offsetStatus } from '../shared/offset-status.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Euler, Vector3 } from 'three';
import type { Assembly } from '../shared/types.js';
import type { History } from './history.js';
import { HttpError, jsonRead, jsonWrite, rootOf, safePath, Store } from './storage.js';
import { runProcess } from './process.js';
import { tr } from '../shared/i18n.js';

type XYZ = [number, number, number];
type Anchor = { name: string; point: XYZ; direction?: XYZ; component?: string; partId?: string; revision?: string; path?: string };
type Offset = { a: string; b: string; axis: 'x' | 'y' | 'z'; mm: number; tolerance: number; evidence: string; toleranceSource: string };
export type Relations = { anchors: Anchor[]; offsets: Offset[] };
type Plans = { step?: Relations; assembly?: Relations };
export type Binding = { baseline?: number; partId: string; relations?: Plans; relationVersion?: number; inactive?: Record<string, Plans> };

// One atomic file per session. Never reuse an earlier pin, even on A → B → A.
export function switchBinding(previous: Binding | null, partId: string, expectedVersion?: number | null): Binding {
  const version = previous ? previous.relationVersion ?? 0 : null;
  if (expectedVersion !== undefined ? expectedVersion !== version : previous && previous.partId !== partId)
    throw new HttpError(409, tr('修改目标或约束已变化，请重新选择', 'The edit target or constraints have changed; select again'));
  if (!previous) return { partId };
  if (previous.partId === partId) return previous;
  const inactive = { ...previous.inactive };
  if (previous.relations) inactive[previous.partId] = previous.relations;
  const relations = inactive[partId];
  delete inactive[partId];
  return { partId, relations, inactive, relationVersion: (previous.relationVersion ?? 0) + 1 };
}
export type RelationPin = { sessionId: string; version: number };
export const targetPath = (store: Store, id: string, client: string) =>
  path.join(store.projectRoot(rootOf(id)), 'targets', createHash('sha256').update(client).digest('hex') + '.json');

const vector = (v: unknown): v is XYZ => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const label = (s: unknown) => typeof s === 'string' && s.trim() && s.length <= 512;

// Each drawing contributes an interval for B - A. A negative cycle means even
// the most favourable combination of tolerances cannot satisfy all views.
export function validateRelations(plan: Relations) {
  if (!Array.isArray(plan?.anchors) || !Array.isArray(plan.offsets) || !plan.offsets.length
    || plan.anchors.length > 128 || plan.offsets.length > 128 || JSON.stringify(plan).length > 32768)
    throw new HttpError(400, tr('需要具名基准与偏移约束，最多各 128 项', 'Named datums and offset constraints are required, at most 128 of each'));
  const names = new Map<string, Anchor>();
  for (const a of plan.anchors) {
    if (!label(a?.name) || names.has(a.name) || !vector(a.point)
      || (a.component !== undefined
        ? ![a.component, a.partId, a.revision, a.path].every(label) || a.direction !== undefined
        : !vector(a.direction) || !a.direction.some(Boolean))) throw new HttpError(400, tr('基准名称重复、射线无效或装配引用不完整', 'Duplicate datum name, invalid ray, or incomplete assembly reference'));
    names.set(a.name, a);
  }
  for (const r of plan.offsets) {
    if (!names.has(r?.a) || !names.has(r.b) || r.a === r.b || !['x','y','z'].includes(r.axis)
      || !Number.isFinite(r.mm) || !Number.isFinite(r.tolerance) || r.tolerance < 0
      || !label(r.evidence) || !label(r.toleranceSource)) throw new HttpError(400, tr('偏移需要两个已知基准、方向、毫米数、公差与来源', 'An offset needs two known datums, an axis, a distance in mm, a tolerance, and its source'));
    const axis = 'xyz'.indexOf(r.axis);
    if ([names.get(r.a), names.get(r.b)].some(anchor => anchor?.direction?.[axis] === 0))
      throw new HttpError(400, tr('射线垂直于测量轴，读到的是输入位置而非表面位置：', 'The ray is perpendicular to the measuring axis, so it reads the input position rather than the surface: ') + r.evidence);
  }
  for (const axis of ['x','y','z']) {
    const edges = plan.offsets.filter(r => r.axis === axis);
    const upper = new Map([...names.keys()].map(n => [n, 0]));
    for (let i = 0; i < names.size; i++) {
      let changed = false;
      for (const r of edges) {
        for (const [a,b,d] of [[r.a,r.b,r.mm], [r.b,r.a,-r.mm]] as const) {
          const bound = upper.get(a)! + d + r.tolerance;
          if (upper.get(b)! <= bound + 1e-9) continue;
          if (i === names.size - 1) throw new HttpError(409, tr(axis + ' 方向约束冲突，请核对 ' + edges.map(e => e.evidence).join('、'), 'Conflicting constraints along ' + axis + '; check ' + edges.map(e => e.evidence).join(', ')));
          upper.set(b, bound);
          changed = true;
        }
      }
      if (!changed) break;
    }
  }
  const assembly = !!plan.anchors[0].component;
  if (plan.anchors.some(a => !!a.component !== assembly)) throw new HttpError(400, tr('零件与装配基准不能混用', 'Part and assembly datums cannot be mixed'));
  return assembly ? 'assembly' : 'step';
}

// Part state is authoritative even when the caller is the UI or a restore.
type Shared = { generation:number; relations?:Plans; reason?:string }
const relationFile = (store:Store,id:string,partId:string) =>
  path.join(store.projectRoot(rootOf(id)), 'relations', createHash('sha256').update(partId).digest('hex')+'.json');

async function shared(store:Store,id:string,partId:string):Promise<Shared> {
  const file = relationFile(store,id,partId);
  const saved = await jsonRead<Shared|null>(file,null);
  if (saved) return saved;
  // Older sessions stored active and inactive plans with the target selection.
  const folder = path.dirname(targetPath(store,id,''));
  const files = await fs.readdir(folder).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [] as string[];
  });
  const plans:Plans = {};
  for (const name of files.filter(f => /^[a-f0-9]{64}\.json$/.test(f))) {
    const b = await jsonRead<Binding|null>(path.join(folder,name),null);
    const previous = b?.partId===partId ? b.relations : b?.inactive?.[partId];
    for (const mode of ['step','assembly'] as const) {
      const plan = previous?.[mode];
      if (!plan) continue;
      if (plans[mode] && JSON.stringify(plans[mode])!==JSON.stringify(plan))
        throw new HttpError(409,tr('多个旧会话的约束不同，请先核对并合并', 'Earlier sessions have different constraints; review and merge them first'));
      plans[mode] = plan;
    }
  }
  return { generation:0, relations:Object.keys(plans).length ? plans : undefined };
}

export async function activeBinding(store:Store,id:string,client:string) {
  const b = await jsonRead<Binding|null>(targetPath(store,id,client),null);
  if (!b) return null;
  const state = await shared(store,id,b.partId);
  return {...b, relations:state.relations, baseline:state.generation,
    relationVersion:(b.relationVersion ?? 0)+state.generation-(b.baseline ?? 0)};
}

export async function bindPart(store:Store,id:string,client:string,next:Binding) {
  const state = await shared(store,id,next.partId);
  // Keep only legacy plans that have not yet migrated to part storage.
  const inactive:Record<string,Plans> = {};
  for (const [partId,plan] of Object.entries(next.inactive ?? {})) {
    if (!await jsonRead<Shared|null>(relationFile(store,id,partId),null)) inactive[partId]=plan;
  }
  await jsonWrite(targetPath(store,id,client),{partId:next.partId,baseline:state.generation,
    inactive, relations:state.generation===0 ? state.relations : undefined,
    relationVersion:Math.max(next.relationVersion ?? 0,state.generation)});
}

export async function saveRelations(store:Store,id:string,binding:Binding,relations:Plans,reason?:string) {
  await jsonWrite(relationFile(store,id,binding.partId),{
    generation:(binding.baseline ?? 0)+1, relations, reason
  });
}

async function pinnedRelations(store: Store, id: string, pin?: RelationPin) {
  const partId = (await store.project(id)).partId!;
  if (pin === undefined) return (await shared(store,id,partId)).relations;
  if (!label(pin?.sessionId)) throw new HttpError(400, tr('缺少约束会话', 'Constraint session is missing'));
  const binding = await activeBinding(store,id,pin.sessionId);
  if (!binding || binding.partId !== partId || binding.relationVersion !== pin.version)
    throw new HttpError(409, tr('零件或约束已更新，请重新读取', 'The part or constraints were updated; reload them'));
  return binding.relations;
}

function verify(plan: Relations, points: Map<string, Vector3>) {
  return plan.offsets.map(r => {
    const actual = points.get(r.b)![r.axis] - points.get(r.a)![r.axis];
    if (offsetStatus(actual, r.mm, r.tolerance) !== 'pass')
      throw new HttpError(409, tr(`${r.a} → ${r.b} 沿 ${r.axis} 实测 ${actual} mm，要求 ${r.mm} ± ${r.tolerance} mm（${r.evidence}）`, `${r.a} → ${r.b} along ${r.axis} measures ${actual} mm; required ${r.mm} ± ${r.tolerance} mm (${r.evidence})`));
    return { ...r, actual };
  });
}

export async function checkAssembly(history: History, id: string, assembly: Assembly, pin?: RelationPin) {
  const store = history.store;
  const plan = (await pinnedRelations(store, id, pin))?.assembly;
  if (!plan) return;
  const points = new Map<string, Vector3>();
  const parts = await store.parts(rootOf(id));
  const verified = new Set<string>();
  for (const a of plan.anchors) {
    const c = assembly.components.find(c => c.id === a.component);
    const part = parts.find(p => p.partId === a.partId);
    if (!c || !part || c.part !== part.slug || c.path !== a.path) throw new HttpError(409, tr('装配引用已变化：', 'Assembly reference has changed: ') + a.name);
    if (c.revision && (c.partId !== a.partId || c.revision !== a.revision)) throw new HttpError(409, tr('装配零件修订已变化：', 'Assembly part version has changed: ') + a.name);
    const key = JSON.stringify([part.id, a.revision, c.path, c.revision]);
    if (!verified.has(key)) {
      const releases = await history.publications(part.id);
      const current = c.revision ? releases.find(r => r.id === c.revision) : releases[0];
      if (!current || current.id !== a.revision || !current.formats.includes(c.path)) throw new HttpError(409, tr('装配零件修订已变化：', 'Assembly part version has changed: ') + a.name);
      const saved = await history.file(part.id, current.id, c.path);
      if (!c.revision) {
        const disk = await fs.readFile(await safePath(store.workspace(part.id), c.path));
        if (!saved.equals(disk)) throw new HttpError(409, tr('装配模型在发布后已变化：', 'Assembly model changed after publishing: ') + a.name);
      }
      verified.add(key);
    }
    const [x,y,z] = c.rotation.map(deg => deg * Math.PI / 180);
    points.set(a.name, new Vector3(...a.point).applyEuler(new Euler(x,y,z,'XYZ')).add(new Vector3(...c.position)));
  }
  return verify(plan, points);
}

export async function checkStep(store: Store, id: string, outputs: Map<string, Buffer>, pin?: RelationPin) {
  const plan = (await pinnedRelations(store, id, pin))?.step;
  if (!plan) return;
  const step = [...outputs].find(([name]) => /\.ste?p$/i.test(name));
  if (!step) throw new HttpError(409, tr('当前关系需要 STEP 回读，未生成 STEP', 'The current relations need a STEP readback, but no STEP was generated'));
  const runtime = await jsonRead<{ python?: string }>(path.join(store.root, 'parametric-runtime.json'), {});
  if (!runtime.python || !path.isAbsolute(runtime.python)) throw new HttpError(422, tr('关系复测需要参数化 Python 环境', 'Re-measuring relations needs the parametric Python environment'));
  const dir = await fs.mkdtemp(path.join(store.projectRoot(id), 'relation-'));
  try {
    await fs.writeFile(path.join(dir, 'candidate.step'), step[1]);
    await fs.writeFile(path.join(dir, 'anchors.json'), JSON.stringify(plan.anchors));
    const script = fileURLToPath(new URL('../resources/parametric/cad_inspect.py', import.meta.url));
    let log = '';
    const result = await runProcess(runtime.python, ['-u', script, 'candidate.step', '--output', '.', '--anchors', 'anchors.json'],
      { cwd: dir, timeout: 120000, output: text => { log = (log + text).slice(-1500); } });
    if (result.code !== 0 || result.timedOut) throw new HttpError(409, tr('STEP 基准复测失败：', 'STEP datum re-measurement failed: ') + log);
    const hits = await jsonRead<XYZ[]>(path.join(dir, 'anchors-out.json'), []);
    const points = new Map<string, Vector3>();
    plan.anchors.forEach((a,i) => {
      if (!vector(hits[i])) throw new HttpError(409, tr('未定位到基准：', 'Datum not found: ') + a.name);
      points.set(a.name, new Vector3(...hits[i]));
    });
    return { anchors: plan.anchors, offsets: verify(plan, points) };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}
