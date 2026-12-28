import type { StructuralRecord } from './conversation-record';
import type { Drawing, DrawingSource } from '../shared/conversation-drawing';
import type { CadInspectionJob } from '../shared/cad-inspections';
import { sourceParameters, type ParameterEdit } from '../shared/source-parameters';
import type { Part } from '../shared/types';
import { request } from './api';
import { changedFaces, faceInBox, facesOfEdit, modelTolerance, readFaces, type Face } from './scene/changes';
import { changeColor, patternColor } from './components/PinnedComparison';
import { orientationReview, plate, splitConfirmed, verify } from './scene/requirements';
import { publishedReadings, type InspectionPin } from './scene/measurements';
import { projections } from './scene/reference-projections';
import { loadModel } from './scene/loaders';
import { CadRenderer, type Stance } from './scene/renderer';
import { solidField, type SolidSurface } from './scene/solid-field';
import { tr } from '../shared/i18n';

type Publication = { id: string; requestId: string; primarySource: string; formats: string[]; inspection?: InspectionPin };
type Loose = Drawing['loose'][number];
const lit = { change: changeColor };
const halfSize = [356, 272] as const, wideSize = [712, 300] as const;
/** The workbench's default direction, nearer: a card has no panels to keep clear of. */
const closer = { direction: [0.8, -1.25, 0.95], zoom: 0.78, pan: [0, 0, 0] } satisfies Stance;
const modelFile = (names: string[]) => names.find(n => /\.(step|stp)$/i.test(n)) ?? names.find(n => /\.(glb|stl|obj|scadpkg)$/i.test(n));

/** Draws conversation cards for the host page. It is never on screen, so nothing here waits for a painted frame. */
class DrawingRoom {
  private views: CadRenderer[] = [];
  private view(index: number, [width, height]: readonly [number, number], dark: boolean) {
    const host = this.views[index]?.renderer.domElement.parentElement ?? document.body.appendChild(document.createElement('div'));
    host.style.width = width + 'px'; host.style.height = height + 'px';
    const view = this.views[index] ??= new CadRenderer(host, () => {});
    view.setField(null); view.clearModel(); view.setAppearance(dark ? '#242628' : '#ececee', dark); view.resize();
    return view;
  }
  private async load(view: CadRenderer, url: string, name: string) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(tr('模型文件读取失败', 'Failed to read the model file'));
    view.setModel(await loadModel(name, await response.arrayBuffer()));
    view.fit(closer);
  }

  /** The part whose record `find` returns; a card knows its project but not the part its request went to. */
  private async owner<T>(project: string, find: (part: Part) => Promise<T | undefined>): Promise<{ part: Part; found: T }> {
    for (const part of await request<Part[]>(`api/projects/${encodeURIComponent(project)}/parts`)) {
      const found = await find(part);
      if (found !== undefined) return { part, found };
    }
    throw new Error(tr('这次结果的零件或记录已不在项目中', 'The part or record for this result is no longer in the project'));
  }

  async draw(project: string, source: DrawingSource, dark: boolean): Promise<Drawing> {
    if (source.kind === 'revision') return this.revision(project, source, dark);
    return source.kind === 'check' ? this.check(project, source.request, dark) : this.structural(project, source.request, dark);
  }

  private async revision(project: string, { request: requestId, since, requirements }: DrawingSource, dark: boolean): Promise<Drawing> {
    const { part, found: list } = await this.owner(project, async row => {
      const rows = await request<Publication[]>(`api/projects/${encodeURIComponent(row.id)}/publications`);
      return rows.some(p => p.requestId === requestId) ? rows : undefined;
    });
    const at = list.findIndex(p => p.requestId === requestId), first = list.findIndex(p => p.requestId === since);
    const current = list[at], previous = list[Math.max(at, first) + 1];
    const path = modelFile(current.formats), old = previous && modelFile(previous.formats);
    if (!path) throw new Error(tr('这次发布没有可预览的模型', 'This publication has no model to preview'));
    const file = (revision: string, name: string) => `api/projects/${encodeURIComponent(part.id)}/history/${revision}/file?path=${encodeURIComponent(name)}`;
    const text = async (row: Publication) => { const response = await fetch(file(row.id, row.primarySource)); return response.ok ? response.text() : ''; };
    const after = this.view(0, old ? halfSize : wideSize, dark);
    await this.load(after, file(current.id, path), path);
    const drawing: Drawing = {
      part: { slug: part.slug, name: part.name, partId: part.partId }, file: path.split('/').pop()!, size: after.size(), images: [], notes: [], loose: [],
      version: list.length - at, revision: current.id,
    };
    const { numeric: rows, references } = splitConfirmed(requirements?.find(item => item.partId === part.partId)?.rows ?? []);
    if (references.length) drawing.references = references;
    if (references.some(r => r.evidence?.width)) drawing.projections = projections(after.faceMeshes());
    const pin = current.inspection;
    const inspection = rows.length && pin && /\.ste?p$/i.test(path)
      ? await request<CadInspectionJob>(`api/projects/${encodeURIComponent(part.id)}/cad-inspections/${encodeURIComponent(pin.run)}`)
        .catch(() => undefined) : undefined;
    const measured = publishedReadings(pin, inspection);
    const checks = (right: Face[], left: Face[]) => {
      if (!rows?.length) return;
      const model = plate(right);
      drawing.orientationReview = orientationReview(rows, model);
      return verify(rows, model, plate(left), right, measured).map(({ title, status, actual, evidence }) => ({ title, status, actual, evidence }));
    };
    if (!old) {
      if (rows?.length) drawing.checks = checks(readFaces(after.faceMeshes() ?? []), []);
      return { ...drawing, images: [after.snapshot()] };
    }

    const before = this.view(1, halfSize, dark);
    await this.load(before, file(previous.id, old), old);
    const larger = Math.hypot(...before.size()!) > Math.hypot(...after.size()!) ? before : after;
    larger.fit({ ...closer, zoom: 0.68 });
    (larger === after ? before : after).look(larger);
    const [was, is] = await Promise.all([text(previous), text(current)]), known = new Map(sourceParameters(was).map(p => [p.name, p.value]));
    const edits: ParameterEdit[] = sourceParameters(is).filter(p => known.has(p.name) && known.get(p.name) !== p.value)
      .map(p => ({ name: p.name, label: p.label, from: known.get(p.name), to: p.value, unit: p.unit }));
    const meshes = [before.faceMeshes(), after.faceMeshes()] as const;
    const note = (edit: ParameterEdit): Loose => ({ tone: 'change', label: edit.label, from: edit.from, to: edit.to, unit: edit.unit });
    if (meshes[0] && meshes[1]) {
      const tolerance = Math.max(modelTolerance(meshes[0]), modelTolerance(meshes[1]));
      const [left, right] = [readFaces(meshes[0], tolerance), readFaces(meshes[1], tolerance)];
      drawing.checks = checks(right, left);
      const gone = changedFaces(left, right, tolerance), fresh = changedFaces(right, left, tolerance), used = new Set<Face>();
      const ring = new Set<Face>([...(plate(left)?.ring ?? []), ...(plate(right)?.ring ?? [])].map(h => h.face));
      const paint = (face: Face) => ({ mesh: face.mesh, face: face.face, color: ring.has(face) ? patternColor : lit.change });
      before.light(gone.map(paint)); after.light(fresh.map(paint));
      drawing.changedFaces = Math.max(gone.length, fresh.length);
      for (const edit of edits) {
        const shown = facesOfEdit(edit, fresh, right, left, tolerance).filter(face => !used.has(face))
          .map(face => ({ face, spot: after.spot(face.mesh, face.face) })).find(row => row.spot);
        if (shown) { used.add(shown.face); drawing.notes.push({ image: 1, ...shown.spot!, ...note(edit) }); } else drawing.loose.push(note(edit));
      }
    } else {
      drawing.loose = edits.map(note);
      drawing.checks = checks(meshes[1] ? readFaces(meshes[1]) : [], []);
    }
    return { ...drawing, previous: previous.id, images: [before.snapshot(), after.snapshot()] };
  }

  private async check(project: string, run: string, dark: boolean): Promise<Drawing> {
    const { part, found: job } = await this.owner(project, row => request<CadInspectionJob>(`api/projects/${encodeURIComponent(row.id)}/cad-inspections/${run}`).catch(() => undefined));
    const features = job.result?.features;
    if (!features) throw new Error(job.error || tr('检查尚未给出结果', 'The check has no result yet'));
    const view = this.view(0, wideSize, dark);
    await this.load(view, `api/projects/${encodeURIComponent(part.id)}/file?path=${encodeURIComponent(job.outputPath + '/source.step')}`, 'source.step');
    const faces = readFaces(view.faceMeshes() ?? []), drawing: Drawing = {
      snapshot: { run: job.id, sourceHash: job.source.sha256, sourceRevision: job.source.revision, stale: job.stale, staleInputs: job.staleInputs },
      part: { slug: part.slug, name: part.name, partId: part.partId }, file: job.source.path.split('/').pop()!, size: view.size(), images: [], notes: [], loose: [],
    };
    const locate = (index: unknown) => {
      const box = typeof index === 'number' ? features.faces[index]?.bbox_mm : undefined;
      return box && faceInBox(faces, box);
    };
    for (const row of features.checks) {
      const { kind, a, b, target, tolerance, evidence } = row.request as { kind: string; a: unknown; b?: unknown; target?: number; tolerance?: number; evidence?: string };
      const tone = row.status === 'unknown' ? 'plain' as const : row.status;
      const entry: Loose = { tone, label: '', to: row.actual, unit: row.unit === 'deg' ? '°' : row.unit, check: { kind, target, tolerance, evidence } };
      const found = [locate(a), locate(b)].filter(face => !!face);
      const spot = found.map(face => view.spot(face.mesh, face.face)).find(value => value);
      if (spot) drawing.notes.push({ image: 0, ...spot, ...entry }); else drawing.loose.push(entry);
    }
    return { ...drawing, images: [view.snapshot()] };
  }

  private async structural(project: string, run: string, dark: boolean): Promise<Drawing> {
    const { part, found: job } = await this.owner(project, row => request<StructuralRecord>(`api/projects/${encodeURIComponent(row.id)}/structural/${run}`).catch(() => undefined));
    if (job.state !== 'succeeded') throw new Error(job.error || tr('计算尚未完成', 'The analysis has not finished'));
    const surface = await request<SolidSurface>(`api/projects/${encodeURIComponent(part.id)}/structural/${run}/file?path=static/display.json`);
    const stress = surface.fields?.stress;
    if (!stress) throw new Error(tr('计算结果没有应力场', 'The analysis result has no stress field'));
    const view = this.view(0, wideSize, dark), peak = stress.reduce((best, v, i) => Math.abs(v) > Math.abs(stress[best]) ? i : best, 0);
    view.setField(solidField(surface, { values: stress, maximum: Math.abs(stress[peak]), label: '' }).group); view.fit(closer);
    const drawing: Drawing = { part: { slug: part.slug, name: part.name, partId: part.partId }, file: job.source.split('/').pop()!, size: null, images: [], notes: [], loose: [] };
    drawing.snapshot = { run: job.id, sourceHash: job.sourceHash };
    const moved = (surface.displacements ?? []).reduce((most, d) => Math.max(most, Math.hypot(...d)), 0), safety = job.summary?.minimum_safety_factor;
    const top: Loose = { tone: 'fail', label: 'stress', to: Math.abs(stress[peak]) / 1e6, unit: 'MPa' }, spot = view.spotOfPoint(surface.points[peak].map(v => v * 1000));
    if (spot) drawing.notes.push({ image: 0, ...spot, ...top }); else drawing.loose.push(top);
    if (moved) drawing.loose.push({ tone: 'plain', label: 'displacement', to: moved * 1000, unit: 'mm' });
    if (safety != null) drawing.loose.push({ tone: safety < 1 ? 'fail' : 'pass', label: 'safety', to: safety });
    return { ...drawing, images: [view.snapshot()] };
  }
}

/** Serves `castudio:draw` messages of the embedding page, one at a time, until the frame is removed. */
export function serveDrawings() {
  const room = new DrawingRoom(), host = document.referrer ? new URL(document.referrer).origin : 'null';
  // Electron file origins are opaque; the parent checks this frame's source and origin.
  const reply = (message: object) => window.parent.postMessage(message, host === 'null' ? '*' : host);
  let queue = Promise.resolve();
  window.addEventListener('message', event => {
    if (event.source !== window.parent || window.parent === window || (host !== 'null' && event.origin !== host) || event.data?.type !== 'castudio:draw') return;
    const { id, projectId, source, dark } = event.data as { id: number; projectId: string; source: DrawingSource; dark: boolean };
    queue = queue.then(() => room.draw(projectId, source, dark)).then(
      drawing => reply({ type: 'castudio:drawn', id, drawing }),
      error => reply({ type: 'castudio:drawn', id, error: (error as Error).message }));
  });
  reply({ type: 'castudio:drawing-ready' });
}
