import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { runProcess } from './process.js';
import { namedPartStep, stepName } from './step-names.js';
import type { Express } from 'express';
import type { Assembly, AssemblyComponent, AssemblyView } from '../shared/types.js';
import { partSlugPattern } from '../shared/viewport.js';
import { ASSEMBLY_FILE, HttpError, Store, checkRelative, jsonRead, jsonWrite, rootOf, safePath } from './storage.js';
import type { History } from './history.js';
import { checkAssembly } from './relations.js';
import type { Events } from './events.js';
import { tr } from '../shared/i18n.js';
import { Euler, Matrix4, Vector3 } from 'three';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const componentModels = /\.(step|stp|glb|stl)$/i;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Look up a component by immutable part and publication IDs, even if its slug has been reused. */
export async function publication(history: History, root: string, slug: string, partId: string, revision: string) {
  const part = (await history.store.parts(root)).find(p => p.slug === slug && p.partId === partId);
  if (!part || !partId) throw new HttpError(409, tr('引用零件不存在或已替换：', 'Referenced part does not exist or was replaced: ') + slug);
  const releases = await history.publications(part.id);
  const release = releases.find(p => p.id === revision);
  if (!release) throw new HttpError(409, tr('引用的发布修订不存在：', 'Referenced published revision does not exist: ') + slug);
  return { part, release, currentRevision: releases[0].id };
}

async function frozenFile(history: History, root: string, slug: string, partId: string, revision: string, file: string) {
  const { part, release } = await publication(history, root, slug, partId, revision);
  if (!componentModels.test(file) || !release.formats.includes(file)) throw new HttpError(409, tr('该修订没有发布模型：', 'This revision has no published model: ') + file);
  return history.file(part.id, revision, file);
}

/** Absolute path of `relative` inside part `slug` of root project `rootId` (`default` is the root's own workspace); read-only callers only. */
export async function partFile(store: Store, rootId: string, slug: string, relative: string): Promise<string> {
  if (slug.length > 40 || !partSlugPattern.test(slug)) throw new HttpError(400, tr('无效零件标识', 'Invalid part slug'));
  checkRelative(relative);
  const part = (await store.parts(rootId)).find(p => p.slug === slug);
  if (!part) throw new HttpError(404, tr(`项目中没有零件 ${slug}`, `The project has no part ${slug}`));
  return safePath(store.workspace(part.id), relative);
}

/** Validates an assembly document (format in shared/types.ts) and returns it without unknown keys; throws 422 naming the first bad field. */
export function validateAssembly(value: unknown): Assembly {
  const bad = (message: string): never => { throw new HttpError(422, tr(`装配文件无效：${message}`, `Invalid assembly file: ${message}`)); };
  const record = (item: unknown, at: string) => item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : bad(tr(`${at} 必须是对象`, `${at} must be an object`));
  const doc = record(value, tr('装配', 'assembly'));
  if (doc.version !== 1) bad(tr('version 必须为 1', 'version must be 1'));
  if (!Array.isArray(doc.components) || doc.components.length > 200) bad(tr('components 必须是最多 200 项的数组', 'components must be an array of at most 200 items'));
  const ids = new Set<string>();
  const components = (doc.components as unknown[]).map((item, index): AssemblyComponent => {
    const at = `components[${index}]`, c = record(item, at);
    const vector = (key: string) => Array.isArray(c[key]) && c[key].length === 3 && c[key].every(n => typeof n === 'number' && Number.isFinite(n)) ? c[key] as [number, number, number] : bad(tr(`${at}.${key} 必须是 3 个有限数`, `${at}.${key} must be 3 finite numbers`));
    if (typeof c.id !== 'string' || !/^[\w.-]{1,80}$/.test(c.id) || ids.has(c.id)) bad(tr(`${at}.id 必须是唯一的 1–80 位字母、数字、点、横线或下划线`, `${at}.id must be a unique 1–80 character string of letters, digits, dots, hyphens or underscores`));
    ids.add(c.id as string);
    if (typeof c.part !== 'string' || c.part.length > 40 || !partSlugPattern.test(c.part)) bad(tr(`${at}.part 必须是零件标识（default 为项目根目录）`, `${at}.part must be a part slug (default is the project root)`));
    if (typeof c.path !== 'string' || c.path.length > 1024 || !componentModels.test(c.path)) bad(tr(`${at}.path 必须是 STEP、GLB 或 STL 文件的相对路径`, `${at}.path must be a relative path to a STEP, GLB or STL file`));
    if (c.name !== undefined && (typeof c.name !== 'string' || c.name.length > 80)) bad(tr(`${at}.name 最多 80 个字符`, `${at}.name can have at most 80 characters`));
    if (c.visible !== undefined && typeof c.visible !== 'boolean') bad(tr(`${at}.visible 必须是布尔值`, `${at}.visible must be a boolean`));
    const pin = c.partId === undefined && c.revision === undefined ? {}
      : typeof c.partId === 'string' && uuid.test(c.partId) && typeof c.revision === 'string' && uuid.test(c.revision)
        ? { partId: c.partId, revision: c.revision } : bad(at + tr('.partId 和 revision 必须同时为有效编号', '.partId and revision must both be valid IDs'));
    return { id: c.id as string, part: c.part as string, ...pin, path: c.path as string, ...(c.name !== undefined && { name: c.name as string }), position: vector('position'), rotation: vector('rotation'), ...(c.visible !== undefined && { visible: c.visible as boolean }) };
  });
  return { version: 1, components };
}

type Pose = Pick<AssemblyComponent,'id'|'position'|'rotation'>;
type Group = import('../shared/types.js').AssemblyGroup;
type Layout = Assembly | import('../shared/types.js').NestedAssembly;

function placement({rotation:[x,y,z],position}:Pose) {
  const rad = Math.PI/180;
  return new Matrix4().makeRotationFromEuler(new Euler(x*rad,y*rad,z*rad,'XYZ')).setPosition(...position);
}

function placed(component:AssemblyComponent, transform:Matrix4):AssemblyComponent {
  const position = new Vector3().setFromMatrixPosition(transform).toArray();
  const {x,y,z}=new Euler().setFromRotationMatrix(transform,'XYZ');
  const deg=180/Math.PI;
  return {...component,position,rotation:[x*deg,y*deg,z*deg]};
}

/** Keep the stored hierarchy parent-relative. The existing viewer and relation solver consume world poses. */
function layoutOf(input:unknown) {
  const groups = new Map<string,string[]>();
  const leaves:AssemblyComponent[]=[];
  const ids=new Set<string>();
  function visit(items:unknown, parent:Matrix4, ancestors:string[]):Group['children'] {
    if (!Array.isArray(items) || (ancestors.length && !items.length) || ancestors.length>=16)
      throw new HttpError(422,tr('装配组必须含子件，层级不能超过 16 层','Assembly groups need children and cannot exceed 16 levels'));
    return items.map(item=>{
      const {id,position,rotation,children}=item ?? {};
      if (typeof id!=='string' || !/^[\w.-]{1,80}$/.test(id) || ['-','.','..'].includes(id) || ids.has(id.toLowerCase()) || ids.size>=200)
        throw new HttpError(422,tr('组件标识无效、重复或节点数超过 200','Invalid component identifier, duplicate or more than 200 nodes'));
      ids.add(id.toLowerCase());
      if (children!==undefined) {
        if (Object.keys(item).some(k=>!['id','position','rotation','children'].includes(k)) ||
          ![position,rotation].every(v=>Array.isArray(v) && v.length===3 && v.every(Number.isFinite)))
          throw new HttpError(422,tr('装配组位姿或字段无效','Invalid assembly group placement or fields'));
        const pose:Pose={id,position,rotation};
        return {...pose,children:visit(children,parent.clone().multiply(placement(pose)),[...ancestors,id])};
      }
      if (Object.keys(item).some(k=>!['id','part','partId','revision','path','name','position','rotation','visible'].includes(k)))
        throw new HttpError(422,tr('装配零件包含未知字段','Unknown assembly component field'));
      const [leaf]=validateAssembly({version:1,components:[item]}).components;
      groups.set(id,ancestors);
      leaves.push(ancestors.length ? placed(leaf,parent.clone().multiply(placement(leaf))) : leaf);
      return leaf;
    });
  }
  let document:Layout;
  if (input && typeof input==='object' && 'version' in input && input.version===2) {
    if (!('components' in input) || Object.keys(input).some(k=>!['version','components'].includes(k)))
      throw new HttpError(422,tr('装配文件需要 version 和 components','Expected version and components in assembly'));
    document={version:2,components:visit(input.components,new Matrix4(),[])};
  } else document=validateAssembly(input);
  const components = document.version===2 ? leaves : document.components;
  return {document,groups,components};
}

/** Editing a world-space leaf never flattens its containing groups or changes a sibling's local pose. */
function updateLayout(saved:ReturnType<typeof layoutOf>, edits:Assembly):Layout {
  if (saved.document.version===1) return edits;
  const next=new Map(edits.components.map(c=>[c.id.toLowerCase(),c]));
  if (next.size!==edits.components.length) throw new HttpError(422,tr('装配标识不能仅大小写不同','Duplicate assembly identifiers ignoring case'));
  const initial=new Map(saved.components.map(c=>[c.id,c]));
  function update(nodes:Group['children'], parent:Matrix4):Group['children'] {
    const result:Group['children']=[];
    for (const node of nodes) {
      if ('children' in node) {
        const children=update(node.children,parent.clone().multiply(placement(node)));
        if (children.length) result.push({...node,children});
        continue;
      }
      const key=node.id.toLowerCase();
      const edit=next.get(key);
      if (!edit) continue;
      next.delete(key);
      const old=initial.get(node.id)!;
      const moved=old.position.some((v,i)=>v!==edit.position[i]);
      const rotated=old.rotation.some((v,i)=>v!==edit.rotation[i]);
      // Reconstruct only edited channels. Euler decomposition at a pole loses
      // the user's choice of angles even when the rotation itself is unchanged.
      const local=moved || rotated ? placed(edit,parent.clone().invert().multiply(placement(edit))) : node;
      result.push({...edit,position:moved ? local.position : node.position,rotation:rotated ? local.rotation : node.rotation});
    }
    return result;
  }
  const components=update(saved.document.components,new Matrix4());
  components.push(...next.values());
  return layoutOf({version:2,components}).document;
}

/**
 * GET /api/projects/:id/parts/:slug/file?path= (`:id` the root) reads one file of any part.
 * GET /api/projects/:id/assembly (`:id` the current part) returns the AssemblyView of its assembly.json.
 * PUT /api/projects/:id/assembly accepts { etag, assembly } or { etag, restoreRevision }.
 * Restore reads only assembly.json from this part's snapshot, leaving published models and drafts alone.
 */
export function assemblyRoutes(app: Express, store: Store, history: History, events: Events) {
  const text = async (id: string) => {
    await store.project(id);
    const file = await safePath(store.workspace(id), ASSEMBLY_FILE, false);
    return fs.readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  };
  const read = async (id: string): Promise<AssemblyView> => {
    const raw = await text(id);
    if (raw === null) return { version: 1, exists: false, etag: digest(''), components: [] };
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new HttpError(422, tr('装配文件不是有效 JSON：assembly.json', 'The assembly file is not valid JSON: assembly.json')); }
    const rootId = rootOf(id), assembly = layoutOf(parsed);
    const components = await Promise.all(assembly.components.map(async leaf => {
      const groupPath=assembly.groups.get(leaf.id);
      const component=groupPath?.length ? {...leaf,groupPath} : leaf;
      const url = `api/projects/${encodeURIComponent(rootId)}/parts/${encodeURIComponent(component.part)}/file?path=${encodeURIComponent(component.path)}`
        + (component.revision ? `&partId=${component.partId}&revision=${component.revision}` : '');
      try {
        if (component.revision) {
          const { release } = await publication(history, rootId, component.part, component.partId!, component.revision);
          if (!release.formats.includes(component.path)) throw new HttpError(409, tr('修订中没有此模型', 'This model is not in the revision'));
        } else await partFile(store, rootId, component.part, component.path);
        return { ...component, url };
      }
      catch (error) {
        if (error instanceof HttpError) return { ...component, url, missing: error.message };
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...component, url, missing: tr(`零件 ${component.part} 中没有文件 ${component.path}`, `Part ${component.part} has no file ${component.path}`) };
        throw error;
      }
    }));
    return { version: 1, exists: true, etag: digest(raw), components,
      ...(assembly.document.version===2 && {layout:assembly.document}) };
  };
  app.get('/api/projects/:id/parts/:slug/file', async (req, res) => {
    const id = req.params.id;
    if (rootOf(id) !== id) throw new HttpError(400, tr('请使用项目编号，不要使用零件编号', 'Use the project ID, not a part ID'));
    if (req.query.revision !== undefined || req.query.partId !== undefined) {
      const bytes = await frozenFile(history, id, req.params.slug, String(req.query.partId), String(req.query.revision), String(req.query.path));
      res.set('X-Content-Type-Options', 'nosniff').type('application/octet-stream').send(bytes);
      return;
    }
    const file = await partFile(store, id, req.params.slug, String(req.query.path || ''));
    res.set('X-Content-Type-Options', 'nosniff'); res.type('application/octet-stream'); res.sendFile(file, { dotfiles: 'allow' });
  });
  app.get('/api/projects/:id/parts/:slug/reference', async (req, res) => {
    const { id, slug } = req.params;
    if (rootOf(id) !== id) throw new HttpError(400, tr('请使用项目编号', 'Use the project ID'));
    const partId = String(req.query.partId), revision = String(req.query.revision);
    const { part, release, currentRevision } = await publication(history, id, slug, partId, revision);
    const formats = release.formats.filter(name => componentModels.test(name));
    const info = { part: slug, partId, revision, currentRevision, name: part.name, formats };
    if (req.query.path === undefined) {
      res.json({ ...info, features: await history.features(part.id, revision) });
      return;
    }
    const file = String(req.query.path);
    if (!/\.ste?p$/i.test(file) || !formats.includes(file)) throw new HttpError(422, tr('请选择该修订已发布的 STEP', 'Choose a STEP published in this revision'));
    const runtime = await jsonRead<{ python: string } | null>(path.join(store.root, 'parametric-runtime.json'), null);
    if (!runtime) throw new HttpError(422, tr('检查 STEP 需要参数化 CAD 环境', 'Checking a STEP requires the parametric CAD environment'));
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-reference-'));
    try {
      await fs.writeFile(path.join(folder, 'source.step'), await history.file(part.id, revision, file));
      const script = fileURLToPath(new URL('../resources/parametric/cad_inspect.py', import.meta.url));
      let log = '';
      const result = await runProcess(runtime.python, ['-u', script, 'source.step', '--output', '.'],
        { cwd: folder, timeout: 120000, output: chunk => { log = (log + chunk).slice(-1500); } });
      if (result.code !== 0 || result.timedOut) throw new HttpError(422, tr('参考件 STEP 检查失败：', 'Reference part STEP check failed: ') + log);
      const inspection = JSON.parse(await fs.readFile(path.join(folder, 'inspection.json'), 'utf8'));
      res.json({ ...info, path: file, source: inspection.source, summary: inspection.summary });
    } finally { await fs.rm(folder, { recursive: true, force: true }); }
  });
  app.get('/api/projects/:id/assembly', async (req, res) => res.json(await read(req.params.id)));
  app.get('/api/projects/:id/export-step', async (req, res) => {
    const id = req.params.id, source = String(req.query.path || ''), project = await store.project(id);
    const parts = await store.parts(rootOf(id));
    res.type('application/step');
    if (source !== ASSEMBLY_FILE) {
      if (!/\.(step|stp)$/i.test(source)) throw new HttpError(400, tr('请选择 STEP 文件', 'Choose a STEP file'));
      const file = await safePath(store.workspace(id), source);
      if (!/^parametric\/exports\/[^/]+\/[^/]+$/i.test(source)) { res.sendFile(file, { dotfiles: 'allow' }); return; }
      const name = parts.find(p => p.id === id)!.name;
      res.send(Buffer.from(namedPartStep(await fs.readFile(file, 'utf8'), name)));
      return;
    }
    const visible = (await read(id)).components.filter(c => c.visible !== false);
    if (!visible.length) throw new HttpError(422, tr('装配没有可导出的可见组件', 'The assembly has no visible components to export'));
    const labels = new Map([['WB_ROOT', project.name]]);
    const runtime = await jsonRead<{python:string}|null>(path.join(store.root,'parametric-runtime.json'),null);
    if (!runtime) throw new HttpError(422, tr('装配 STEP 导出需要参数化 CAD 环境', 'Assembly STEP export requires the parametric CAD environment'));
    const folder = await fs.mkdtemp(path.join(os.tmpdir(),'castudio-step-'));
    try {
      const components = [];
      for (const [i, c] of visible.entries()) {
        const part = parts.find(p => p.slug === c.part);
        if (!part || c.missing) throw new HttpError(422, c.missing || tr('装配引用的零件不存在', 'A part referenced by the assembly does not exist'));
        const relative = /\.(step|stp)$/i.test(c.path) ? c.path : c.path.replace(/\.[^./]+$/, '.step');
        const file = c.revision ? path.join(folder, i + '.step') : await safePath(store.workspace(part.id), relative).catch(error => {
          if (error.code === 'ENOENT') throw new HttpError(422, tr('组件缺少 STEP 源文件：', 'Component is missing its STEP source file: ')+(c.name || part.name));
          throw error;
        });
        if (c.revision) await fs.writeFile(file, await frozenFile(history, rootOf(id), c.part, c.partId!, c.revision, relative));
        labels.set('WB_PART_'+i, part.name);
        labels.set('WB_INSTANCE_'+i, c.name || part.name);
        components.push({file, position:c.position, rotation:c.rotation});
      }
      await fs.writeFile(path.join(folder,'components.json'), JSON.stringify(components));
      const script = fileURLToPath(new URL('../resources/parametric/export_assembly_step.py',import.meta.url));
      let log = '';
      const result = await runProcess(runtime.python,[script],{cwd:folder,timeout:120000,output:s=>{log=(log+s).slice(-2000);}});
      if (result.code !== 0) throw new HttpError(422, tr('装配 STEP 导出失败：', 'Assembly STEP export failed: ')+log.trim());
      const step = await fs.readFile(path.join(folder,'assembly.step'),'utf8');
      res.send(Buffer.from(step.replace(/'(WB_ROOT|WB_(?:PART|INSTANCE)_\d+)'/g, (_, key) => "'" + stepName(labels.get(key)!) + "'")));
    } finally { await fs.rm(folder,{recursive:true,force:true}); }
  });
  app.put('/api/projects/:id/assembly', async (req, res) => {
    const id = req.params.id;
    const release = store.acquire(id, '编辑装配');
    try {
      await history.recover(id);
      // The etag covers the file text only, so a damaged assembly.json can still be replaced.
      const raw = await text(id);
      if (digest(raw ?? '') !== req.body?.etag) throw new HttpError(409, tr('装配已被其他操作修改，请刷新后重试', 'The assembly was changed by another operation; refresh and retry'));
      const restore = req.body.restoreRevision;
      if (restore !== undefined && (typeof restore !== 'string' || !uuid.test(restore) || req.body.assembly !== undefined))
        throw new HttpError(422, tr('请选择一个装配历史版本', 'Choose an assembly history version'));
      let value = req.body.assembly;
      if (restore) {
        const bytes = await history.file(id, restore, ASSEMBLY_FILE);
        try { value = JSON.parse(bytes.toString('utf8')); } catch { throw new HttpError(422, tr('历史装配文件不是有效 JSON', 'The history assembly file is not valid JSON')); }
      }
      const requested = layoutOf(value);
      const assembly:Assembly = {version:1,components:requested.components};
      let document = requested.document;
      const { references, partId, baseRevision } = req.body;
      if (references !== undefined && (!Array.isArray(references) || (await store.project(id)).partId !== partId
        || ((await history.publications(id))[0]?.id ?? null) !== baseRevision))
        throw new HttpError(409, tr('装配目标修订已变化', 'The assembly target revision has changed'));
      let previous: AssemblyComponent[] = [];
      if (!restore && raw) {
        let saved:ReturnType<typeof layoutOf>|undefined;
        try { saved = layoutOf(JSON.parse(raw)); }
        catch (error) {
          // A direct editor can repair a damaged document using its exact etag.
          if (!(error instanceof SyntaxError || error instanceof HttpError)) throw error;
          if (references) throw new HttpError(422, tr('请先修复或恢复损坏的装配文件', 'Repair or restore the damaged assembly file first'));
        }
        if (saved) {
          previous=saved.components;
          if (document.version===1) document=updateLayout(saved,assembly);
        }
      }
      const checked = new Set<string>();
      for (const c of assembly.components) {
        const prior = previous.find(p => p.id === c.id);
        if (prior?.revision && !c.revision) throw new HttpError(409, tr('不能移除组件的固定修订：', 'Cannot remove the pinned revision of component: ') + c.id);
        const retained = prior && prior.part === c.part && prior.path === c.path
          && prior.partId === c.partId && prior.revision === c.revision;
        if (references && !restore && !retained && (!c.revision || !references.some((r: AssemblyComponent) =>
          r?.part === c.part && r.partId === c.partId && r.revision === c.revision)))
          throw new HttpError(409, tr('请用 @ 引用已发布的装配零件：', 'Use @ to reference a published assembly part: ') + c.part);
        if (!c.revision) continue;
        const key = JSON.stringify([c.part, c.partId, c.revision, c.path]);
        if (!checked.has(key)) {
          await frozenFile(history, rootOf(id), c.part, c.partId!, c.revision, c.path);
          checked.add(key);
        }
      }
      await checkAssembly(history, id, assembly, req.body.relationPin);
      await history.snapshot(id, '修改装配前');
      await jsonWrite(await safePath(store.workspace(id), ASSEMBLY_FILE, false), document);
      await store.touch(id); await history.snapshot(id, '修改装配');
    } finally { release(); }
    const client = req.body.relationPin?.sessionId;
    events.emit(id, 'artifacts_changed', client ? { client, open: ASSEMBLY_FILE } : {});
    events.emit(id, 'history_changed', {});
    res.json(await read(id));
  });
}
