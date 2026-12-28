import { reviewPublication } from './constraint-review.js';
import { isDeepStrictEqual } from 'node:util';
import {Optimizations,optimizationRoutes} from './optimization.js';
import {Deliveries,deliveryRoutes} from './delivery.js';
import { parametricRoutes } from './parametric.js';
import { Plugins } from './plugins.js';
import { dshWorkspaceRoutes } from './dsh-workspace.js';
import { viewportRoutes, type ViewportRouteOptions } from './viewport.js';
import { cadInspectionRoutes } from './cad-inspections.js';
import { candidateViewsRoute } from './reference-file.js';
import { cadConvertRoutes, isCatiaUpload } from './cad-convert.js';
import { exportRoutes } from './exports.js';
import { designContextRoutes } from './design-context.js';
import { structuralRoutes } from './structural.js';
import { localeMiddleware } from './locale.js';
import { tr } from '../shared/i18n.js';
import express from 'express';
import { Thermal } from './thermal.js';
import {ThermalEditor} from './thermal-editor.js';
import {ThermalResource} from './thermal-resource.js';
import multer from 'multer';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { Store, safePath, scanArtifacts, foreignTopLevel, isPartId, rootOf, HttpError, jsonRead, jsonWrite } from './storage.js';
import { assemblyRoutes } from './assembly.js';
import { activeBinding, bindPart, saveRelations, switchBinding, targetPath, validateRelations, type Binding } from './relations.js';
import type { Part, PartRunStatus } from '../shared/types.js';
import { Events } from './events.js';
import { watchWorkspace } from './watch.js';
import { History } from './history.js';
import { validateArchive } from './scene-package.js';
import { Reviews } from './reviews.js';
import { Builds, ParameterEditError } from './builds.js';
import { Parameters } from './parameters.js';
import { Measurements } from './measurements.js';

/** Loopback Host and same-origin check for every `/api` request; also sets `Cache-Control: no-store`. */
export const apiGuard: express.RequestHandler = (req, res, next) => {
  const host = req.hostname;
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)) { res.status(403).json({ error: tr('仅允许本机访问', 'Only local access is allowed') }); return; }
  const origin = req.get('origin');
  if (origin) { try { if (new URL(origin).host !== req.get('host')) { res.status(403).json({ error: tr('跨站请求被拒绝', 'Cross-site request rejected') }); return; } } catch { res.status(403).json({ error: tr('无效请求来源', 'Invalid request origin') }); return; } }
  res.setHeader('Cache-Control', 'no-store'); next();
};
/** `GET /api/health`: 200 `{ok:true, ready:true, instance, pid}` once projects can be served, 503 with `ok:false` before (the desktop waits for its instance with `ok`). */
export const healthRoute = (ready: () => boolean): express.RequestHandler => (_req, res) => {
  const ok = ready();
  if (!ok) res.set('Retry-After', '1');
  res.status(ok ? 200 : 503).json({ ok, ready: ok, instance: process.env.STUDIO_INSTANCE ?? null, pid: process.pid });
};

export async function createApp(dataRoot: string, options: { viewport?: ViewportRouteOptions; projects?: string; settingsToken?: string } = {}) {
  const store = new Store(dataRoot, options.projects); await store.init();
  const drafts = new Map<string, { partId: string; window: string; expires: number }>();
  function draftWindows(partId?: string) {
    const active: string[] = [];
    for (const [key, draft] of drafts) {
      if (draft.expires <= Date.now()) drafts.delete(key);
      else if (draft.partId === partId) active.push(draft.window);
    }
    return active;
  }
  const history = new History(store, async id => {
    const windows = draftWindows((await store.project(id)).partId);
    if (windows.length) throw new HttpError(409, '窗口 ' + windows.join('、') + ' 有未保存源码，请先保存或关闭该窗口');
  });
  const reviews = new Reviews(store, history);
  const parameters = new Parameters(store, history);
  const measurements = new Measurements(store, history);
  for (const project of await store.records()) await history.recover(project.id);
  const events: Events = new Events(id => watchWorkspace(store.workspace(id), foreignTopLevel(id), paths => events.emit(id, 'artifacts_changed', paths ? { paths } : {})));
  const builds = new Builds(store, history, events); await builds.recover();
  const thermalResource=new ThermalResource();
  const thermal = new Thermal(store, history, events,thermalResource); await thermal.recover();
  const thermalEditor=new ThermalEditor(store,events,thermalResource);await thermalEditor.recover();
  const optimizations=new Optimizations(store,history,builds,thermal,thermalEditor,events);await optimizations.recover();
  const modify = async <T>(id: string, action: () => Promise<T>) => {
    const release = store.acquire(id);
    try { await history.recover(id); return await action(); } finally { release(); }
  };
  const app = express(); app.disable('x-powered-by');
  app.use(localeMiddleware);
  app.use('/api', apiGuard);
  app.get('/api/health', healthRoute(() => true));
  // Viewport routes carry their own body parsers: the results route accepts 30mb snapshots while the shared parser stays at 8mb.
  viewportRoutes(app, store, events, options.viewport);
  // Scoped to /api: the parametric proxy (/pm/:id) must forward request bodies unread.
  app.use('/api', express.json({ limit: '8mb' }));
  const plugins = new Plugins(dataRoot);
  dshWorkspaceRoutes(app, store, plugins);
  // Update every desktop workspace that has been prepared, including the open
  // one. A project opened later picks up the registry during preparation.
  const updatePlugins = async <T>(change: Promise<T>) => {
    const result = await change;
    for (const project of await store.projects()) {
      const workspace = store.workspace(project.id);
      const guide = path.join(workspace, '.coserve', 'skills', 'castudio', 'SKILL.md');
      if (await fs.stat(guide).then(s => s.isFile(), error => { if (error.code !== 'ENOENT') throw error; return false; })) await plugins.syncWorkspace(workspace);
    }
    return result;
  };
  app.get('/api/plugins', async (_req, res) => res.json(await plugins.list()));
  app.post('/api/plugins', async (req, res) => { res.status(201).json(await updatePlugins(plugins.install(String(req.body.source || '')))); });
  app.patch('/api/plugins/:id', async (req, res) => { if (typeof req.body.enabled !== 'boolean') throw new HttpError(400, tr('enabled 必须是布尔值', 'enabled must be a boolean')); res.json(await updatePlugins(plugins.enable(req.params.id, req.body.enabled))); });
  app.delete('/api/plugins/:id', async (req, res) => { await updatePlugins(plugins.remove(req.params.id)); res.json({ ok: true }); });
  optimizationRoutes(app,optimizations);
  deliveryRoutes(app,new Deliveries(store,optimizations,history,builds,thermal));
  // Part statuses (GET parts) derive from publishes and runs, so their completion refreshes the root's part list.
  const partsChanged=(id:string)=>events.emit(rootOf(id),'parts_changed',{});
  const parametric=parametricRoutes(app,store,history,(id,open)=>{events.emit(id,'parametric_changed',{});partsChanged(id);if(open)events.emit(id,'artifacts_changed',{open});},
    (id,operation)=>events.emit(id,'parametric_changed',{operation}));
  const cadInspections=cadInspectionRoutes(app,store,history,{builds,changed:id=>events.emit(id,'artifacts_changed',{})});
  candidateViewsRoute(app, store, builds, history);
  const structural=structuralRoutes(app,store,partsChanged);
  assemblyRoutes(app,store,history,events);
  designContextRoutes(app,history);
  /** The latest run record under `dir/<run id>/run.json`, as the services write them. */
  const latestRun = async (dir: string) => {
    const names = await fs.readdir(dir).catch(error => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
    const runs = await Promise.all(names.filter(name => /^[a-f0-9-]{36}$/.test(name)).map(name => jsonRead<{ id: string; state: string; createdAt: string } | null>(path.join(dir, name, 'run.json'), null)));
    return runs.filter(run => !!run).sort((a, b) => b!.createdAt.localeCompare(a!.createdAt))[0];
  };
  const runStatus = (state?: string): PartRunStatus | undefined => state === 'succeeded' ? 'succeeded' : state === 'failed' || state === 'interrupted' ? 'failed' : state === 'queued' || state === 'running' ? 'running' : undefined;
  const partStatus = async (part: Part): Promise<Part> => {
    const record = await store.project(part.id), workspace = store.workspace(part.id);
    const index = await fs.stat(path.join(store.projectRoot(part.id), 'history', 'index.json')).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    const updatedAt = index && index.mtime.toISOString() > record.updatedAt ? index.mtime.toISOString() : record.updatedAt;
    const current = (await history.publications(part.id))[0];
    const published = current ? !!current.formats.length : !!await jsonRead(path.join(workspace, 'parametric', 'published.json'), null) || (await scanArtifacts(workspace, foreignTopLevel(part.id))).some(f => f.category === 'cad' && /\.(step|stp)$/i.test(f.name));
    const structuralRun = await latestRun(path.join(workspace, 'structural')), thermalRun = await latestRun(path.join(store.projectRoot(part.id), 'thermal'));
    const structuralState = structuralRun && ['queued', 'running'].includes(structuralRun.state) && !structural.running(structuralRun.id) ? 'interrupted' : structuralRun?.state;
    return { ...part, updatedAt, published, currentRevision: current?.id, primarySource: current?.primarySource, formats: current?.formats, structural: runStatus(structuralState), thermal: runStatus(thermalRun?.state) };
  };
  const listParts = async (rootId: string) => Promise.all((await store.parts(rootId)).map(partStatus));
  app.get('/api/projects/:id/measurements', async (req, res) => res.json(await measurements.read(req.params.id)));
  app.post('/api/projects/:id/measurements', async (req, res) => {
    const value = await measurements.change(req.params.id, req.body.etag, { add: req.body.measurement });
    events.emit(req.params.id, 'artifacts_changed', {}); res.status(201).json(value);
  });
  app.delete('/api/projects/:id/measurements/:measurement', async (req, res) => {
    const value = await measurements.change(req.params.id, req.body.etag, { remove: req.params.measurement });
    events.emit(req.params.id, 'artifacts_changed', {}); res.json(value);
  });
  app.get('/api/runtime', async (_req, res) => res.json(await builds.runtime.config()));
  app.post('/api/runtime/probe', async (req, res) => res.json(await builds.runtime.probe(req.body.executable)));
  app.put('/api/runtime', async (req, res) => res.json(await builds.runtime.save(req.body.executable)));
  app.get('/api/projects/:id/builds', async (req, res) => res.json(await builds.list(req.params.id)));
  app.post('/api/projects/:id/builds', async (req, res) => res.status(202).json(await builds.start(req.params.id, req.body.source, req.body.expectedSource, req.body.expectedParameters, req.body.engine, req.body.candidate, req.body)));
  app.get('/api/projects/:id/parameters', async (req, res) => res.json(await parameters.read(req.params.id, req.query.source)));
  app.put('/api/projects/:id/parameters', async (req, res) => {
    const value = await parameters.save(req.params.id, req.body.source, req.body.hash, req.body.values);
    events.emit(req.params.id, 'artifacts_changed', {}); events.emit(req.params.id, 'history_changed', {}); res.json(value);
  });
  app.get('/api/projects/:id/builds/:run', async (req, res) => res.json(await builds.read(req.params.id, req.params.run)));
  app.post('/api/projects/:id/builds/:run/cancel', async (req, res) => res.json(await builds.cancel(req.params.id, req.params.run)));
  app.post('/api/projects/:id/builds/:run/publish', async (req, res) => {
    const inspection = req.body?.inspectionRun === undefined ? undefined
      : await cadInspections.read(req.params.id, req.body.inspectionRun);
    const value = await builds.publish(req.params.id, req.params.run, false, req.body, inspection, cadInspections.recordsFor);
    partsChanged(req.params.id);
    res.json(value);
  });
  app.get('/api/projects/:id/builds/:run/preview/:index', async (req, res) => {
    res.type('application/octet-stream').send(await builds.preview(req.params.id, req.params.run, Number(req.params.index)));
  });
  app.get('/api/projects/:id/builds/:run/file', async (req, res) => {
    const file = String(req.query.path || '');
    res.set('X-Content-Type-Options', 'nosniff').attachment(path.basename(file)).send(await builds.file(req.params.id, req.params.run, file));
  });
  app.post('/api/scene-package/validate', express.raw({ type: 'application/octet-stream', limit: '128mb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw new HttpError(400, tr('需要场景包二进制文件', 'A binary scene package file is required'));
    try { res.json(await validateArchive(req.body)); }
    catch (error) { throw new HttpError(422, (error as Error).message); }
  });
  app.get('/api/thermal/runtime', async (_req,res) => res.json(await thermal.status()));
  app.get('/api/thermal/schema',async(_req,res)=>res.json(await thermalEditor.schema()));
  app.post('/api/projects/:id/thermal/inspections',async(req,res)=>res.status(202).json(await thermalEditor.start(req.params.id,req.body)));
  app.get('/api/projects/:id/thermal/inspections/:inspection',async(req,res)=>res.json(await thermalEditor.read(req.params.id,req.params.inspection)));
  app.get('/api/projects/:id/thermal/inspections/:inspection/surface',async(req,res)=>res.type('json').send(await thermalEditor.surface(req.params.id,req.params.inspection)));
  app.post('/api/projects/:id/thermal/inspections/:inspection/cancel',async(req,res)=>res.json(await thermalEditor.cancel(req.params.id,req.params.inspection)));
  app.post('/api/projects/:id/thermal/inspections/:inspection/resolve',async(req,res)=>{
    const abort=new AbortController(),stop=()=>{if(!res.writableEnded)abort.abort();};res.once('close',stop);
    try{res.json(await thermalEditor.resolve(req.params.id,req.params.inspection,req.body.selection,req.body.surfaceHash,abort.signal));}
    finally{res.off('close',stop);}
  });
  app.post('/api/projects/:id/thermal/inspections/:inspection/validate',async(req,res)=>res.json(await thermalEditor.validate(req.params.id,req.params.inspection,req.body.config)));
  app.put('/api/thermal/runtime', async (req,res) => res.json(await thermal.saveRuntime(req.body.executable)));
  app.get('/api/projects/:id/thermal/case', async (req,res) => {
    await store.project(req.params.id);
    const file=await safePath(store.workspace(req.params.id),'thermal-case.json',false);
    res.json(await jsonRead(file,{}));
  });
  app.put('/api/projects/:id/thermal/case', async (req,res) => {
    const {source,units,config,editor}=req.body;
    if(typeof source!=='string'||!['mm','cm','m'].includes(units)||!config||typeof config!=='object'||Array.isArray(config))throw new HttpError(400,tr('无效工况','Invalid load case'));
    if(editor!==undefined&&(!editor||typeof editor!=='object'||Array.isArray(editor)||editor.schema_version!==1||JSON.stringify(editor).length>200000||
      !['sourceIds','coolingIds'].every(key=>Array.isArray(editor[key])&&editor[key].length<=16&&editor[key].every((id:unknown)=>typeof id==='string'&&id.length<=80))))throw new HttpError(400,tr('工况编辑信息无效','Invalid load case editor data'));
    await modify(req.params.id,async()=>{
      await store.project(req.params.id);
      await safePath(store.workspace(req.params.id),source);
      const file=await safePath(store.workspace(req.params.id),'thermal-case.json',false);
      await history.snapshot(req.params.id,'保存热仿真工况前');
      await jsonWrite(file,{source,units,config,...(editor?{editor}:{})});await store.touch(req.params.id);
      await history.snapshot(req.params.id,'保存热仿真工况');
    });
    events.emit(req.params.id,'artifacts_changed',{});res.json({ok:true});
  });
  app.get('/api/projects/:id/thermal',async(req,res)=>res.json(await thermal.list(req.params.id)));
  app.post('/api/projects/:id/thermal',async(req,res)=>res.status(202).json(await thermal.start(req.params.id,await thermalEditor.prepareRun(req.params.id,req.body))));
  app.get('/api/projects/:id/thermal/:run',async(req,res)=>res.json(await thermal.read(req.params.id,req.params.run)));
  app.get('/api/projects/:id/thermal/:run/geometry',async(req,res)=>{
    res.type('json').send(await thermal.geometry(req.params.id,req.params.run));
  });
  app.get('/api/projects/:id/thermal/:run/preview/:frame',async(req,res)=>{
    if(!/^\d{1,3}$/.test(req.params.frame))throw new HttpError(400,tr('无效实时帧编号','Invalid live frame number'));
    res.type('application/octet-stream').send(await thermal.previewFrame(req.params.id,req.params.run,Number(req.params.frame)));
  });
  app.post('/api/projects/:id/thermal/:run/cancel',async(req,res)=>res.json(await thermal.cancel(req.params.id,req.params.run)));
  app.post('/api/projects/:id/thermal/:run/publish',async(req,res)=>res.json(await thermal.publish(req.params.id,req.params.run)));
  app.get('/api/projects/:id/thermal/:run/file',async(req,res)=>{
    const file=String(req.query.path||'');res.set('X-Content-Type-Options','nosniff').attachment(path.basename(file)).send(await thermal.file(req.params.id,req.params.run,file));
  });
  app.get('/api/projects', async (_req, res) => res.json(await store.projects()));
  app.post('/api/projects', async (req, res) => res.status(201).json(await store.createProject(String(req.body.name || '新设计'))));
  app.get('/api/projects/:id', async (req, res) => res.json(await store.project(req.params.id)));
  app.patch('/api/projects/:id', async (req, res) => res.json(await store.renameProject(req.params.id, String(req.body?.name ?? ''))));
  app.delete('/api/projects/:id', async (req, res) => res.json(await store.deleteProject(req.params.id)));
  app.get('/api/projects/:id/events', async (req, res) => { await store.project(req.params.id); events.connect(req.params.id, res, Number(req.get('last-event-id') || 0)); });
  app.get('/api/projects/:id/files', async (req, res) => {
    const id = req.params.id, current = (await history.publications(id))[0];
    const files = await scanArtifacts(store.workspace(id), foreignTopLevel(id), !!current);
    res.json(files);
  });
  app.get('/api/projects/:id/part-suggestions', async (req, res) => res.json(await store.suggestions(req.params.id)));
  app.post('/api/projects/:id/constraint-review', async (req, res) => {
    const id = req.params.id;
    const part = await store.project(id);
    if (!part.partId || req.body?.partId !== part.partId) throw new HttpError(409, tr('零件已变化', 'The part has changed'));
    res.json(await reviewPublication(history, id, req.body.requestId, req.body.rows, run => cadInspections.read(id, run)));
  });
  app.get('/api/projects/:id/publications', async (req, res) => res.json(await history.publications(req.params.id)));
  app.get('/api/projects/:id/publications/:revision/features', async (req, res) => {
    const view = await history.features(req.params.id, req.params.revision);
    const parameterLinks = view.parameterLinks.map(link => link.source === view.primarySource && link.features.length > 1
      ? { ...link, affectedLines: link.features.map(feature => feature.line) } : link);
    res.json({ ...view, parameterLinks });
  });
  app.post('/api/projects/:id/publications/:revision/restore', async (req, res) => {
    const { id, revision } = req.params;
    const { baseRevision, requestId, partId } = req.body;
    if (typeof requestId !== 'string' || !requestId || requestId.length > 128) throw new HttpError(400, tr('请提供请求编号', 'Provide a request ID'));
    const restored = await modify(id, async () => {
      if ((await store.project(id)).partId !== partId || parametric.workerPort(id)) throw new HttpError(409, tr('请确认目标零件并关闭参数化编辑器', 'Confirm the target part and close the parametric editor'));
      return history.restorePublication(id, revision, baseRevision, requestId, req.body.confirmFiles);
    });
    partsChanged(id); events.emit(id, 'artifacts_changed', {}); events.emit(id, 'history_changed', {});
    res.json(restored);
  });
  app.get('/api/projects/:id/parts', async (req, res) => res.json(await listParts(req.params.id)));
  // Host choices live with project metadata, outside the editable workspace.
  app.post('/api/projects/:id/target/new', async (req, res) => {
    const { sessionId, name } = req.body ?? {};
    if (typeof sessionId !== 'string' || !sessionId.trim() || typeof name !== 'string' || !name.trim() || name.length > 60)
      throw new HttpError(400, tr('会话或零件名称无效', 'Invalid session or part name'));
    const root = rootOnly(req.params.id);
    const created = await modify(root, async () => {
      if (await activeBinding(store, root, sessionId)) throw new HttpError(409, tr('已有修改目标', 'An edit target is already set'));
      const part = await store.createFreshPart(root, name);
      if (!part.partId) throw new HttpError(409, tr('新零件缺少标识', 'The new part has no ID'));
      const release = store.acquire(part.id);
      try { await bindPart(store, root, sessionId, { partId: part.partId }); }
      finally { release(); }
      return part;
    });
    events.emit(root, 'parts_changed', {});
    res.status(201).json(created);
  });
  app.post('/api/projects/:id/target', async (req, res) => {
    const { sessionId, partId, part, revision } = req.body;
    if (!sessionId || typeof sessionId !== 'string' || !partId) throw new HttpError(400, tr('请选择会话和零件', 'Choose a session and a part'));
    const root = rootOnly(req.params.id);
    await modify(root, async () => {
      const file = targetPath(store, root, sessionId);
      const previous = await jsonRead<Binding | null>(file, null);
      const rows = await store.parts(root);
      const row = rows.find(p => p.partId === partId && p.slug === part);
      if (!row) throw new HttpError(409, tr('零件已变化', 'The part has changed'));
      // Child publications and relation writes acquire their own part lock.
      const releases: Array<() => void> = [];
      try {
        for (const item of rows) {
          if (item.id !== root && (item === row || item.partId === previous?.partId)) releases.push(store.acquire(item.id));
        }
        const current = await activeBinding(store,root,sessionId);
        const next = switchBinding(current, partId, req.body.expectedVersion);
        if (((await partStatus(row)).currentRevision ?? null) !== revision) throw new HttpError(409, tr('零件或修订已变化', 'The part or revision has changed'));
        if (next !== current) await bindPart(store,root,sessionId,next);
      } finally { for (const release of releases) release(); }
    });
    res.json({ ok: true });
  });
  app.put('/api/projects/:id/draft', async (req, res) => {
    const { client, dirty } = req.body;
    if (!client || typeof client !== 'string' || typeof dirty !== 'boolean') throw new HttpError(400, tr('草稿状态无效', 'Invalid draft state'));
    const partId = (await store.project(req.params.id)).partId!;
    if (req.body.partId !== undefined && req.body.partId !== partId) throw new HttpError(409, tr('草稿所属零件已更换', 'The draft\'s part has changed'));
    const windowId = String(req.body.windowId ?? client);
    const key = JSON.stringify([partId, client, windowId]);
    if (dirty) drafts.set(key, { partId, window: client + ' / ' + windowId.slice(0, 8), expires: Date.now() + 120000 });
    else drafts.delete(key);
    res.json({ ok: true });
  });
  app.get('/api/projects/:id/target', async (req, res) => {
    if (typeof req.query.client !== 'string' || !req.query.client) throw new HttpError(400, tr('缺少会话', 'Missing session'));
    await store.project(req.params.id);
    const binding = await activeBinding(store,req.params.id,req.query.client);
    if (!binding) return res.json(null);
    if (req.query.selection === '1') return res.json({ partId: binding.partId, relationVersion: binding.relationVersion ?? 0 });
    const target = (await listParts(req.params.id)).find(p => p.partId === binding.partId);
    if (!target) throw new HttpError(409, tr('原零件已失效，请重新选择', 'The original part is no longer valid; choose again'));
    const windows = draftWindows(target.partId);
    res.json({ ...target, revision: target.currentRevision ?? null, dirty: windows.length > 0, draftWindows: windows,
      relationVersion: binding.relationVersion ?? 0, relations: binding.relations });
  });
  app.post('/api/projects/:id/relations', async (req, res) => {
    const { sessionId, partId, baseRevision, version, relations } = req.body;
    if (!sessionId || typeof sessionId !== 'string') throw new HttpError(400, tr('缺少约束会话', 'Missing constraint session'));
    const clearing = Array.isArray(relations?.offsets) && !relations.offsets.length;
    const mode: 'step'|'assembly' = clearing ? req.body.mode : validateRelations(relations);
    if (mode!=='step' && mode!=='assembly') throw new HttpError(400,tr('清空需要指定约束类型','Specify the constraint type to clear'));
    if (!clearing) {
      const unique = new Map<string,typeof relations.offsets[number]>();
      for (const r of relations.offsets) {
        const key = JSON.stringify([r.a,r.b,r.axis,r.mm,r.tolerance,r.evidence,r.toleranceSource]);
        if (!unique.has(key)) unique.set(key,r);
      }
      relations.offsets = [...unique.values()];
    }
    const id = req.params.id;
    const result = await modify(id, async () => {
      const current = await activeBinding(store,id,sessionId);
      if (!current || current.partId !== partId || (await store.project(id)).partId !== partId
        || ((await history.publications(id))[0]?.id ?? null) !== baseRevision || (current.relationVersion ?? 0) !== version)
        throw new HttpError(409, tr('修改目标、修订或约束已变化', 'The edit target, revision or constraints have changed'));
      const previous = current.relations?.[mode];
      if (clearing && !previous) throw new HttpError(409, tr('没有可清空的约束', 'No constraints to clear'));
      if (!clearing && previous?.anchors.some(old => relations.anchors.some((next: typeof old) =>
        next.name === old.name && !isDeepStrictEqual(old, next)) && previous.offsets.some(r =>
          (r.a === old.name || r.b === old.name) && relations.offsets.some((n: typeof r) => isDeepStrictEqual(r, n)))))
        throw new HttpError(409, tr('保留已有偏移时不能改变其基准，请重新选择并确认。', 'An existing offset cannot change its reference while it is kept; select and confirm again.'));
      const reason = typeof req.body.changeReason === 'string' ? req.body.changeReason.trim().slice(0,1024) : undefined;
      if (previous && !reason && previous.offsets.some(old =>
        !relations.offsets.some((next: typeof old) => next.a === old.a && next.b === old.b && next.axis === old.axis
          && next.evidence === old.evidence && next.mm === old.mm && next.tolerance === old.tolerance && next.toleranceSource === old.toleranceSource)))
        throw new HttpError(409, tr('遗漏或修改了已有约束，请保留原项或提供明确的修改依据 changeReason', 'Existing constraints were dropped or changed; keep them or give an explicit changeReason'));
      const updated = { ...current, relations: { ...current.relations }, relationVersion: version + 1 };
      if (clearing) delete updated.relations[mode];
      else updated.relations[mode] = relations;
      await saveRelations(store,id,current,updated.relations,reason);
      return { partId, relations: updated.relations, relationVersion: updated.relationVersion };
    });
    res.json(result);
  });
  app.post('/api/projects/:id/parts', async (req, res) => {
    const part = await store.createPart(req.params.id, String(req.body?.name ?? ''), req.body?.derivedFrom);
    events.emit(req.params.id, 'parts_changed', {}); res.status(201).json(part);
  });
  const rootOnly = (id: string) => { if (isPartId(id)) throw new HttpError(400, tr('请使用项目编号，不要使用零件编号', 'Use the project ID, not a part ID')); return id; };
  app.patch('/api/projects/:id/parts/:slug', async (req, res) => {
    const part = await store.renamePart(rootOnly(req.params.id), req.params.slug, String(req.body?.name ?? ''));
    events.emit(req.params.id, 'parts_changed', {}); res.json(part);
  });
  app.delete('/api/projects/:id/parts/:slug', async (req, res) => {
    const rootId = rootOnly(req.params.id), slug = req.params.slug;
    const result = await store.deletePart(rootId, slug);
    events.emit(rootId, 'parts_changed', {}); res.json(result);
  });
  app.get('/api/projects/:id/annotations', async (req, res) => res.json(await reviews.read(req.params.id)));
  app.post('/api/projects/:id/annotations', async (req, res) => {
    const doc = await reviews.change(req.params.id, req.body.etag, { create: req.body.note });
    events.emit(req.params.id, 'annotations_changed', {}); events.emit(req.params.id, 'artifacts_changed', {}); res.status(201).json(doc);
  });
  app.patch('/api/projects/:id/annotations/:note', async (req, res) => {
    const doc = await reviews.change(req.params.id, req.body.etag, { update: req.params.note, value: req.body.note });
    events.emit(req.params.id, 'annotations_changed', {}); events.emit(req.params.id, 'artifacts_changed', {}); res.json(doc);
  });
  app.delete('/api/projects/:id/annotations/:note', async (req, res) => {
    const doc = await reviews.change(req.params.id, req.body.etag, { remove: req.params.note });
    events.emit(req.params.id, 'annotations_changed', {}); events.emit(req.params.id, 'artifacts_changed', {}); res.json(doc);
  });
  app.get('/api/projects/:id/history', async (req, res) => res.json(await history.list(req.params.id)));
  app.post('/api/projects/:id/history', async (req, res) => {
    const id = req.params.id;
    res.status(201).json(await modify(id, () => history.snapshot(id, String(req.body.label || '手动保存版本'))));
    events.emit(id, 'history_changed', {});
  });
  app.get('/api/projects/:id/history/:revision/compare', async (req, res) => res.json(await history.compare(req.params.id, req.params.revision, { design: true })));
  app.get('/api/projects/:id/history/:revision/diff', async (req, res) => res.json(await history.diff(req.params.id, req.params.revision, String(req.query.path || ''))));
  app.get('/api/projects/:id/history/:revision/file', async (req, res) => {
    const bytes = await history.file(req.params.id, req.params.revision, String(req.query.path || ''));
    res.set('X-Content-Type-Options', 'nosniff').type('application/octet-stream').send(bytes);
  });
  app.post('/api/projects/:id/history/:revision/restore', async (req, res) => {
    const id = req.params.id;
    if (typeof req.body.fingerprint !== 'string') throw new HttpError(400, tr('请先查看版本差异', 'Review the version differences first'));
    const result = await modify(id, async () => {
      if (parametric.workerPort(id)) throw new HttpError(409, tr('请先关闭参数化编辑器', 'Close the parametric editor first'));
      const value = await history.restore(id, req.params.revision, req.body.fingerprint, req.body.confirmFiles);
      await store.touch(id);
      return value;
    });
    events.emit(id, 'artifacts_changed', {}); events.emit(id, 'history_changed', {});
    res.json(result);
  });
  app.get('/api/projects/:id/file', async (req, res) => {
    await store.project(req.params.id);
    const relative = String(req.query.path || '');
    const file = await safePath(store.workspace(req.params.id), relative);
    if (String(req.query.text) === '1') {
      if (!/\.(py|ts|js|json|md|txt|yaml|toml)$/i.test(file)) throw new HttpError(400, tr('这个文件不是可编辑文本', 'This file is not editable text'));
      if ((await fs.stat(file)).size > 2_000_000) throw new HttpError(413, tr('源文件超过 2 MB', 'Source file exceeds 2 MB'));
      res.type('text/plain').send(await fs.readFile(file, 'utf8'));
    } else { res.set('X-Content-Type-Options', 'nosniff'); res.type('application/octet-stream'); res.sendFile(file, { dotfiles: 'allow' }); }
  });
  app.put('/api/projects/:id/file', async (req, res) => {
    await store.project(req.params.id);
    const relative = String(req.body.path || '');
    if (!/\.(py|json|md|txt|yaml|toml)$/i.test(relative) || typeof req.body.text !== 'string') throw new HttpError(400, tr('只支持保存 Python 和文本文件', 'Only Python and text files can be saved'));
    // Part folders belong to their own records (lock and history); the root must not write into them.
    if (foreignTopLevel(req.params.id).has(relative.split(/[\\/]/)[0].toLowerCase())) throw new HttpError(400, tr('零件文件请在对应零件中保存', 'Save part files from their own part'));
    if (/^(builds|parametric[\\/]exports)[\\/]/i.test(relative)) throw new HttpError(409, tr('归档文件只读', 'Archived files are read-only'));
    await modify(req.params.id, async () => {
      const file = await safePath(store.workspace(req.params.id), relative, false);
      const current = (await history.publications(req.params.id))[0];
      if ('partId' in req.body && (await store.project(req.params.id)).partId !== req.body.partId) throw new HttpError(409, tr('零件已更换', 'The part has changed'));
      if ('baseRevision' in req.body && (current?.id ?? null) !== req.body.baseRevision) throw new HttpError(409, tr('修订已变化', 'The revision has changed'));
      if (/[\s_-]v\d+\.py$/i.test(relative) && !await fs.stat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; }))
        throw new HttpError(409, tr('请更新原主入口或明确派生新零件', 'Update the original main entry or explicitly derive a new part'));
      if ('baseText' in req.body) {
        const actual = await fs.readFile(file, 'utf8').catch(e => { if (e.code === 'ENOENT') return null; throw e; });
        if (actual !== req.body.baseText) throw new HttpError(409, tr('源码已被其他操作修改。请重新打开文件并合并修改后保存。', 'The source was changed by another operation. Reopen the file, merge your changes, then save.'));
      }
      await history.snapshot(req.params.id, `保存前 · ${relative}`, 'before-save');
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temporary = path.join(path.dirname(file), `.studio-save-${randomUUID()}.tmp`);
      await fs.writeFile(temporary, req.body.text, 'utf8');
      try { await fs.rename(temporary, file); } finally { await fs.unlink(temporary).catch(() => {}); }
      await history.snapshot(req.params.id, `保存后 · ${relative}`, 'after-save');
      await store.touch(req.params.id);
    });
    events.emit(req.params.id, 'artifacts_changed', {}); res.json({ ok: true });
  });
  const cadConvert = cadConvertRoutes(app, store, history, modify, events); exportRoutes(app, store, history, modify, events, {settingsToken:options.settingsToken});
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 128 * 1024 * 1024, files: 1 } });
  app.post('/api/projects/:id/upload', upload.single('file'), async (req, res) => {
    const id = String(req.params.id);
    await store.project(id);
    if (!req.file) throw new HttpError(400, tr('请选择一个文件', 'Choose a file'));
    const name = path.basename(Buffer.from(req.file.originalname, 'latin1').toString('utf8')).replace(/[^\p{L}\p{N}._ -]/gu, '_');
    if (!/\.(glb|gltf|stl|obj|step|stp|scadpkg|zip|CATPart|CATProduct|py|json|png|jpg|jpeg|webp)$/i.test(name)) throw new HttpError(400, tr('不支持这个文件类型', 'This file type is not supported'));
    const relative = `imports/${randomUUID()}/${name}`;
    const bytes = req.file.buffer, hash = createHash('sha256').update(bytes).digest('hex');
    let duplicate: string | undefined;
    await modify(id, async () => {
      // Same name and identical bytes under imports/*/ reuse the earlier import instead of adding a copy and two revisions.
      const imports = path.join(store.workspace(id), 'imports');
      for (const dir of await fs.readdir(imports, { withFileTypes: true }).catch(e => { if (e.code === 'ENOENT') return []; throw e; })) {
        if (!dir.isDirectory()) continue;
        const existing = path.join(imports, dir.name, name), stat = await fs.lstat(existing).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
        if (stat?.isFile() && stat.size === bytes.length && createHash('sha256').update(await fs.readFile(existing)).digest('hex') === hash) { duplicate = `imports/${dir.name}/${name}`; return; }
      }
      const target = await safePath(store.workspace(id), relative, false);
      await history.snapshot(id, `导入前 · ${name}`, 'before-import');
      await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, bytes);
      await history.snapshot(id, `导入后 · ${name}`, 'after-import');
      await store.touch(id);
    });
    const catia = isCatiaUpload(name, bytes);
    if (duplicate) return res.json({ path: duplicate, name, duplicate: true, ...(catia && { conversion: await cadConvert.importUploaded(id, duplicate) }) });
    events.emit(id, 'artifacts_changed', {}); res.json({ path: relative, name, ...(catia && { conversion: await cadConvert.importUploaded(id, relative) }) });
  });
  app.use('/api', (_req, res) => res.status(404).json({ error: tr('接口不存在', 'API endpoint not found') }));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof ParameterEditError) {
      const next = tr('未启动构建。用 cad_part source 核对驱动来源和影响范围；需要完整修改时用 expectedSourceHash 和完整 candidate，省略 parameterEdit。', 'No build started. Review the driver and affected uses with cad_part source. For a full edit, use expectedSourceHash and a complete candidate without parameterEdit.');
      return res.status(err.status).json({ code: err.code, error: err.message, next });
    }
    const error = err as Error & { status?: number; code?: string; confirmFiles?: string; models?: string[] };
    const status = error.code === 'ENOENT' ? 404 : error.code === 'LIMIT_FILE_SIZE' ? 413 : error.status || 500;
    res.status(status).json({ error: error.code === 'LIMIT_FILE_SIZE' ? tr('文件不能超过 128 MB', 'Files cannot exceed 128 MB') : error.message || tr('请求失败', 'Request failed'), confirmFiles: error.confirmFiles, models: error.models });
  });
  return { optimizations, parametric, cadInspections, structural, app, store, plugins, events, history, builds, thermal,thermalEditor };
}
