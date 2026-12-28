import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { featureRegions, featureTree, localFeatures, regionLabel, type Feature } from '../scene/feature-regions';
import { offsetStatus } from '../../shared/offset-status';
import { orientationReview, plate, sourceChecks, splitConfirmed, verify } from '../scene/requirements';
import { inspectionReadings, linkDimension, publishedReadings, type InspectionPin } from '../scene/measurements';
import { projections } from '../scene/reference-projections';
import { importStep } from '../scene/step';
import { Mesh } from 'three';
import { constraintSymbols } from '../../shared/constraint-symbols';
import { canonicalRow } from '../../shared/constraint-rows';
import { parameterLabel } from './parameter-label';
import { downloadBlob } from './ExportMenu';
import { strToU8, zipSync } from 'fflate';
import type { BuildRun } from '../../shared/types';
import { useMorphing } from '../scene/morph';
import { Box, ChevronRight, Eye, EyeOff, FlaskConical, History, Link2, ListTree, Lock, MoveHorizontal, Pencil, ScanLine, Shapes, SlidersHorizontal, Thermometer, X } from 'lucide-react';
import type { MeshInfo } from '../scene/renderer';
import type { Artifact, Part, Project } from '../../shared/types';
import { judgedCheck, type CadInspectionJob } from '../../shared/cad-inspections';
import { parameterRule, sourceParameters, type ParameterEdit } from '../../shared/source-parameters';
import { tr } from '../../shared/i18n';
import { api, request } from '../api';
import { ParameterControls, type Rebuild } from './ParameterControls';
import { StageCard, StageContext, StageRows, StageValues, type Tone } from './Stage';
import { faceInBox, readFaces } from '../scene/changes';

const labels = (): Record<string, string> => ({ diameter: tr('直径', 'Diameter'), profile: tr('母线截面', 'Profile section'), tangent: tr('接缝切平面夹角', 'Seam tangent angle'), gap: tr('接缝间隙', 'Seam gap'), surface_sample: tr('可见表面采样', 'Visible surface sample'), side: tr('图面相对位置', 'Relative position in view'), alignment: tr('对齐偏差', 'Alignment deviation'), axis_angle: tr('轴线夹角', 'Axis angle'), axis_distance: tr('轴线距离', 'Axis distance') });
const verdicts = () => ({ pass: tr('满足', 'Met'), fail: tr('不满足', 'Not met'), unknown: tr('未验证', 'Unverified') });
const shorten = (value: number) => String(Number(value.toPrecision(6)));
type FeatureCheck = NonNullable<NonNullable<CadInspectionJob['result']>['features']>['checks'][number];

function measuredFacesOf(check: FeatureCheck) {
  if (check.face == null) return [];
  return typeof check.request.b === 'number' ? [check.face, check.request.b] : [check.face];
}

function priorAnchor(faces: { face: number; anchor?: string | null }[], index: number | undefined) {
  if (index == null || faces[index]?.face !== index) return null;
  return faces[index].anchor ?? null;
}

/** Only an intact publication can supply a same-STEP measurement for fresh subject verification. */
export function legacyInspection(pin: InspectionPin | undefined, job: CadInspectionJob | undefined, path: string | undefined, rows: Set<string>) {
  if (!pin || !job || job.id !== pin.run || job.source.path !== path || job.state !== 'succeeded' ||
      job.stale || job.staleInputs?.length || job.source.sha256 !== pin.sha256 || job.result?.source.sha256 !== pin.sha256 ||
      job.result.features?.checks.length !== pin.count) return;
  if (job.result.features.checks.some(c => judgedCheck(c) && !c.binding && c.status === 'pass' &&
      typeof c.request.evidence === 'string' && rows.has(c.request.evidence) && c.request.toleranceSource === c.request.evidence)) return job;
}

/** Recover each row from the newest complete measurement, skipping unresolved intermediate versions. */
export function automaticChecks(jobs: CadInspectionJob[], path: string | undefined, sha: string | undefined, rows: Set<string>, legacy?: CadInspectionJob) {
  const remaining = new Set(rows);
  const result = [];
  for (const job of jobs) {
    const features = job.result?.features;
    if (job.state !== 'succeeded' || job.source.path !== path || (job.source.sha256 === sha && job !== legacy) ||
        job.result?.source.sha256 !== job.source.sha256 || !features) continue;
    const checks = features.checks.filter(c => c.request.confirmed === true && judgedCheck(c) &&
      typeof c.request.evidence === 'string' && c.request.toleranceSource === c.request.evidence);
    for (const evidence of remaining) {
      const group = checks.filter(c => c.request.evidence === evidence);
      if (!group.length) continue;
      const requests = group.flatMap(check => {
        // Uniform readings establish a shared value, never the identity of one candidate.
        if (check.status === 'unknown' || check.binding === 'uniform' || (!check.binding && job !== legacy)) return [];
        const [a, b] = measuredFacesOf(check);
        const first = priorAnchor(features.faces, a), second = priorAnchor(features.faces, b);
        const pair = typeof check.request.b === 'number';
        if (!first || (pair && !second)) return [];
        const anchors = { a: first, ...(pair && { b: second }) };
        // The endpoint requires numeric slots. Neither slot may select a face without relocation.
        return [{ ...check.request, confirmed: true, evidence, a: Number.MAX_SAFE_INTEGER,
          ...(pair && { b: Number.MAX_SAFE_INTEGER }), expect: { run: job.id, sha256: job.source.sha256, anchors } }];
      });
      if (requests.length !== group.length) continue;
      result.push(...requests);
      remaining.delete(evidence);
    }
    if (!remaining.size) break;
  }
  return result.length ? result : undefined;
}
const runs = () => ({ succeeded: [tr('已完成', 'Completed'), 'pass'], failed: [tr('失败', 'Failed'), 'fail'], running: [tr('计算中', 'Running'), 'busy'] } as const);
const visibleMeshes = 8;
type Release = { id: string; createdAt: string; formats: string[]; primarySource: string; sources?: string[]; restoredFrom?: string;
  inspection?: InspectionPin;
  measurements?: { offsets: { a: string; b: string; axis: string; mm: number; tolerance: number; evidence: string; toleranceSource: string; actual: number }[] } };
type Graph = { parameterLinks?: import('../../shared/parameter-links').ParameterLink[]; revision: string; nodes: Feature[]; models: { path: string; hash: string }[] };
type Props = {
  meshes: MeshInfo[]; selected?: string; treeRequest: number; visibility(ids: string[], visible: boolean): void;
  project: Project; files: Artifact[]; path?: string; hash?: string; blocked: boolean;
  confirmedRows?: string[]; reviewId?: string; part?: Part; partName: string; assembly(): void; hasAssembly: boolean;
  /** Whether the inspector is the page shown in the studio card. */
  active: boolean;
  /** The model is being read: without `meshes` for the first time, with them to replace the one shown. */
  loading: boolean;
  /** Which sections are open; kept by the caller so it carries over to another part. */
  sections: Sections; setSections(next: (old: Sections) => Sections): void;
  openSource(path: string): void;
  /** Values a running build applies; undefined when nothing is being rebuilt. */
  edits?: ParameterEdit[]; agent: boolean; source?: string;
  rebuild(request: Rebuild): Promise<boolean>; onEdit(state: { dirty: boolean; working: boolean }): void;
  assemblyPanel: ReactNode; panels: Record<'structural' | 'thermal', ReactNode>;
  analysisMode: 'structural' | 'thermal' | 'parametric' | 'model';
  inspect(): void; analyze(mode: Props['analysisMode']): void;
  compare(revision: string, path: string, label: string): void; restored(): void;
};
export type Sections = Record<'tree' | 'parameters' | 'features' | 'analysis' | 'history', boolean>;
/** One line of the constraint list and the card that explains it; `definedIn` is the source that declares it. */
type Constraint = { binding?: ReturnType<typeof linkDimension>; measuredBy?: string; definedIn?: string; key: string; title: string; state: string; tone?: Tone; rows?: Parameters<typeof StageRows>[0]['rows']; evidence?: string; detail?: string;
  /** Index in the confirmed list; only these rows can be mentioned or edited. */
  row?: number;
  /** Set for a reference relation: its contour comparison and, when the host has the drawing, the index to open. */
  reference?: { status?: 'similar' | 'different' | 'unknown'; open?: number };
  /** Bounding boxes in mm of the measured faces, when the result belongs to the model on screen. */
  faces?: { min: number[]; max: number[]; size: number[] }[] };

const refusals = (): Record<string, string> => ({ stale: tr('约束或零件已更新，请重新操作', 'The constraint or part has changed. Try again'), busy: tr('对话正在处理，请稍后再试', 'The chat is busy. Try again shortly'), target: tr('该零件不是本对话的修改目标，请先在对话中选择它', 'This part is not the edit target of this chat. Select it in the chat first') });

/** Splits a published `name = value  # note` line for display; the whole line stays available as the title. */
function assignment(line: string) {
  const match = /^(\w+)\s*=\s*(.+?)(?:\s+#\s*(.+))?$/.exec(line);
  return match ? { name: match[1], value: match[2], note: match[3] } : { name: line, value: '', note: undefined };
}

function Section({ icon, title, count, tone, open, onToggle, children }: { icon: ReactNode; title: string; count: ReactNode; tone?: Tone; open: boolean; onToggle(open: boolean): void; children: ReactNode }) {
  return <details className="pi-section" open={open} onToggle={event => onToggle(event.currentTarget.open)}>
    <summary><ChevronRight className="pi-chevron"/>{icon}<strong>{title}</strong><span className="pi-count" data-tone={tone}>{count}</span></summary>
    <div className="pi-body">{children}</div>
  </details>;
}

function Excerpt({ project, revision, node }: { project: string; revision: string; node: Feature }) {
  const [excerpt, setExcerpt] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    fetch(api.revisionFileUrl(project, revision, node.source), { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error(tr('原修订源码不可用', 'Source of the original revision is unavailable'));
      const start = Math.max(0, node.line - 2);
      setExcerpt((await response.text()).split('\n').slice(start, node.line + 10).map((line, i) => `${start + i + 1}  ${line}`).join('\n'));
    }).catch(error => { if (!controller.signal.aborted) setExcerpt((error as Error).message); });
    return () => controller.abort();
  }, [project, revision, node.source, node.line]);
  return <><small>{node.source}:{node.line}</small><pre>{excerpt || tr('读取中…', 'Loading…')}</pre></>;
}

function Snapshot({ project, revision, node, icon, title, children }: { project: string; revision: string; node: Feature; icon: ReactNode; title: string; children?: ReactNode }) {
  const [opened, setOpened] = useState(false);
  return <details className="pi-item" onToggle={event => { if (event.currentTarget.open) setOpened(true); }}>
    <summary className="pi-row">{icon}<span>{title}</span><small>{tr(`第 ${node.line} 行`, `Line ${node.line}`)}</small><ChevronRight className="pi-chevron"/></summary>
    <div className="pi-detail">
      {children}
      {node.inputs.length > 0 && <p>{tr('输入', 'Inputs')} · {node.inputs.join(tr('、', ', '))}</p>}
      {node.kind === 'feature' && node.constraints.map((c, i) => <p key={i}>{tr('源码备注', 'Source note')} · {c}</p>)}
      {opened && <Excerpt project={project} revision={revision} node={node}/>}
    </div>
  </details>;
}

/** The studio card's sections for the current part: assembly and constraints, features, live parameters, analysis and published versions. */
export function PartInspector({ project, reviewId, confirmedRows: checklist, files, path, hash, blocked, inspect, assemblyPanel, panels, analysisMode, analyze, compare, restored, meshes, selected, treeRequest, visibility, part, assembly, hasAssembly, edits, agent, source, rebuild, onEdit, partName, active, loading, sections, setSections, openSource }: Props) {
  // The host resends an equal list with every busy message; only its content restarts a review.
  const confirmedRows = useMemo(() => checklist ?? [], [JSON.stringify(checklist)]);
  const base = 'api/projects/' + encodeURIComponent(project.id);
  const [releases, setReleases] = useState<Release[]>([]);
  const [graph, setGraph] = useState<Graph>();
  const [jobs, setJobs] = useState<CadInspectionJob[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; base: string }>();
  const current = releases[0];
  const features = graph && graph.revision === current?.id ? graph.nodes : [];
  useEffect(() => {
    const controller = new AbortController(), signal = controller.signal;
    setError('');
    const fail = (e: Error) => { if (!signal.aborted) setError(e.message); };
    request<Release[]>(base + '/publications', { signal }).then(list => {
      if (!signal.aborted) setReleases(list);
    }).catch(fail);
    request<CadInspectionJob[]>(base + '/cad-inspections', { signal }).then(rows => {
      if (!signal.aborted) setJobs(rows);
    }).catch(fail);
    return () => controller.abort();
  }, [base, files]);
  // A check that finishes without a file change sends no event this card sees; read the list again until none is pending.
  const pendingJobs = jobs.some(j => j.state === 'queued' || j.state === 'running');
  useEffect(() => {
    if (!pendingJobs) return;
    const controller = new AbortController();
    const timer = setTimeout(() => request<CadInspectionJob[]>(base + '/cad-inspections', { signal: controller.signal })
      .then(rows => { if (!controller.signal.aborted) setJobs(rows); }).catch(() => { /* the next file change reads the list again */ }), 2000);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [base, jobs, pendingJobs]);

  useEffect(() => {
    if (!current) return;
    const controller = new AbortController(), signal = controller.signal;
    request<Graph>(base + '/publications/' + current.id + '/features', { signal })
      .then(data => { if (!signal.aborted) setGraph(data); })
      .catch(e => { if (!signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [base, current?.id]);

  async function restore(id: string) {
    setSaving(true);
    try {
      await request(base + '/publications/' + id + '/restore', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partId: project.partId, baseRevision: current.id, requestId: crypto.getRandomValues(new Uint32Array(4)).join('-') }),
      });
      restored();
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); setConfirm(undefined); }
  }

  const [focus, setFocus] = useState(''), [parameterCount, setParameterCount] = useState<number>();
  const section = (key: keyof Sections) => ({ open: sections[key], onToggle: (open: boolean) => {
    if (key === 'analysis' && !open && (analysisMode === 'thermal' || analysisMode === 'structural')) analyze('model');
    setSections(old => old[key] === open ? old : { ...old, [key]: open });
  } });
  const [meshSearch, setMeshSearch] = useState('');
  const filtered = meshes.filter(m => m.name.toLowerCase().includes(meshSearch.trim().toLowerCase()));
  // While values are being rebuilt their rows are on top; afterwards the card returns to where it was, unless the user scrolled meanwhile.
  const root = useRef<HTMLDivElement>(null), changing = !!edits?.length;
  useLayoutEffect(() => {
    const scroller = root.current?.closest<HTMLElement>('.studio-card-body'), target = root.current?.querySelector<HTMLElement>('[data-section=parameters]');
    if (!changing || !active || !scroller || !target) return;
    const firstBuild = !source;
    const before = { top: scroller.scrollTop, open: sections.parameters }, gestures = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    let following = true;
    const release = () => { following = false; };
    setSections(old => ({ ...old, parameters: true }));
    const follow = () => { if (following) scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top; };
    const resized = new ResizeObserver(follow); resized.observe(target); follow();
    gestures.forEach(type => scroller.addEventListener(type, release, { passive: true }));
    return () => {
      resized.disconnect(); gestures.forEach(type => scroller.removeEventListener(type, release));
      if (!following) return;
      setSections(old => ({ ...old, parameters: firstBuild || before.open }));
      if (!firstBuild) requestAnimationFrame(() => { scroller.scrollTop = before.top; });
    };
  }, [changing, active]);
  const matching = graph?.revision === current?.id && graph?.models.some(m => m.path === path && m.hash === hash?.replace(/^sha256:/, ''));
  const operations = useMemo(() => matching && graph ? graph.nodes.filter(n => n.kind === 'feature') : [], [matching, graph]);
  const values = features.filter(n => n.kind === 'params').flatMap(n => n.parameters);
  // Confirmation can arrive before the first build event. Keep the old revision
  // out of the new review until publication, or until the turn ends without one.
  const reviewKey = JSON.stringify([project.id, reviewId, confirmedRows]);
  const [reviewBase, setReviewBase] = useState({ key: reviewKey, revision: '' });
  if (reviewBase.key !== reviewKey || (!agent && reviewBase.revision)) {
    setReviewBase({ key: reviewKey, revision: agent && confirmedRows.length ? current?.id ?? '' : '' });
  }
  const awaitingRevision = agent && !!reviewBase.revision && reviewBase.revision === current?.id;
  const current3d = !!path && !!current?.formats.includes(path), building = edits !== undefined || awaitingRevision;
  // A rebuild without a relation check keeps the last measured relations visible, marked as not yet checked for this version.
  const checkedIn = releases.find(r => r.measurements?.offsets.length), outdated = checkedIn !== current || !current3d || (!!graph && !matching);
  const measured: Constraint[] = (checkedIn?.measurements?.offsets ?? []).map((o, i): Constraint => {
    const status = offsetStatus(o.actual, o.mm, o.tolerance);
    const tone = building ? 'busy' : outdated || status === 'unknown' ? undefined : status;
    const warning = tone === 'fail' ? tone : undefined;
    return {
      key: `offset-${i}`, title: `${o.a} ↔ ${o.b}`, tone,
      state: building ? tr('重建中', 'Rebuilding') : outdated ? tr('待复核', 'Pending review') : verdicts()[status],
      rows: [[tr('方向', 'Direction'), o.axis.toUpperCase()], [outdated ? tr('旧版实测', 'Measured (older version)') : tr('实测', 'Measured'), Number.isFinite(o.actual) ? `${shorten(o.actual)} mm` : null, warning],
        [tr('要求', 'Required'), status === 'unknown' ? tr('待确认', 'To be confirmed') : `${shorten(o.mm)} ± ${shorten(o.tolerance)} mm`],
        [tr('偏差', 'Deviation'), status === 'unknown' ? null : `${shorten(o.actual - o.mm)} mm`, warning]],
      evidence: o.evidence, detail: tr(`公差来源 · ${o.toleranceSource}${outdated ? '。当前版本尚未复核，可在对话中要求检查' : ''}`, `Tolerance source · ${o.toleranceSource}${outdated ? '. The current version has not been reviewed yet; ask for a check in the chat' : ''}`),
    };
  });
  const matchingJobs = jobs.filter(job => job.state === 'succeeded' && !job.stale && !job.staleInputs?.length && path === job.source.path && hash?.replace(/^sha256:/, '') === job.source.sha256);
  const checked: Constraint[] = matchingJobs.flatMap(job => {
    if (checklist || !matching || job.id !== current?.inspection?.run) return [];
    return (job.result?.features?.checks ?? []).map((check, i): Constraint => ({
      key: job.id + ':' + i, title: labels()[String(check.request.kind)] ?? tr('测量', 'Measurement'), state: building ? tr('重建中', 'Rebuilding') : verdicts()[check.status], tone: building ? 'busy' : check.status !== 'unknown' ? check.status : undefined,
      rows: check.request.kind === 'surface_sample' ? [
        [tr('首交距离', 'First hit'), check.actual == null ? null : `${shorten(check.actual)} mm`],
        [tr('交点 (mm)', 'Hit (mm)'), check.point_mm?.map(shorten).join(', ')],
        [tr('外法向', 'Outward normal'), check.normal?.map(shorten).join(', ')],
        [tr('主曲率 (mm⁻¹)', 'Principal curvatures (mm⁻¹)'), check.principal_curvatures_per_mm?.map(shorten).join(', ')],
      ] : check.request.kind === 'side' ? [
        [tr('投影正方向', 'Positive direction'), Array.isArray(check.request.direction) ? check.request.direction.join(', ') : null],
        [tr('面 B 相对面 A', 'Face B from face A'), check.actual == null ? null : `${shorten(check.actual)} mm`],
      ] : [[tr('实测', 'Measured'), check.actual == null ? null : `${shorten(check.actual)} ${check.unit}`, check.status === 'fail' ? 'fail' : undefined],
        [tr('目标', 'Target'), typeof check.request.target === 'number' ? `${shorten(check.request.target)} ${check.unit}` : null],
        [tr('允许公差', 'Tolerance'), typeof check.request.tolerance === 'number' ? `± ${shorten(check.request.tolerance)} ${check.unit}` : tr('待确认', 'To be confirmed')],
        [tr('偏差', 'Deviation'), check.deviation == null ? null : `${shorten(check.deviation)} ${check.unit}`, check.status === 'fail' ? 'fail' : undefined]],
      faces: measuredFacesOf(check).flatMap(index => job.result!.features!.faces[index]?.bbox_mm ?? []),
      evidence: check.request.evidence == null ? undefined : String(check.request.evidence),
      detail: [check.request.kind === 'surface_sample'
        ? check.available
          ? tr('仅代表此处的可见表面。主曲率按外法向计算，凸球面为负。', 'Local observation only. With the outward normal, a convex sphere has negative curvature.')
          : tr('未取得可靠交点。请核对视角、遮挡和模型状态。', 'No reliable hit. Check the view, occlusion and model state.')
        : check.request.kind === 'side'
        ? check.side === 'negative' || check.side === 'positive'
          ? tr('仅测量两面投影中心的相对位置，请对照原图确认方向和形态。', 'Projected face centers only. Check the direction and shape against the drawing.')
          : tr('无法确定侧别，请核对所选面、方向和单位。', 'Side unresolved. Check the faces, direction and units.')
        : check.reason, check.face != null && tr('实测面 ', 'Measured faces ') + measuredFacesOf(check).join(', '),
        `${job.source.path} · ${job.source.sha256.slice(0, 10)}`].filter(Boolean).join(' · '),
    }));
  });
  const declaredValues = sourceParameters(['# ---- params', ...values].join('\n'));
  const notes = features.flatMap(n => n.constraints.map(text => ({ text, source: n.source })));
  const checks = checklist ? [] : sourceChecks(notes.map(n => n.text), confirmedRows);
  const declared: Constraint[] = [];
  const geometric: string[] = [];
  for (const text of checks) {
    const rule = parameterRule(text, declaredValues);
    if (!rule || /^(?:最小净距|中心孔到安装孔)/.test(canonicalRow(text))) {
      geometric.push(text);
      continue;
    }
    const definedIn = notes.find(n => n.text.trim().startsWith(text))?.source;
    const affected = building || loading;
    const status = !matching || rule?.satisfied === undefined ? 'unknown' : rule.satisfied ? 'pass' : 'fail';
    const tone: Tone | undefined = affected ? 'busy' : status === 'unknown' ? undefined : status;
    declared.push({ key: 'declared-' + text, title: text, state: affected ? tr('重建中', 'Rebuilding') : verdicts()[status], tone, definedIn,
      rows: [[tr('对象', 'Object'), rule ? `${partName} · ${rule.subject}` : partName], [tr('要求', 'Required'), rule?.limit ?? text],
        [tr('源码参数', 'Source parameter'), matching && !affected ? rule.actual : null, tone === 'fail' ? tone : undefined]] });
  }
  const { view } = useContext(StageContext);
  const previous = releases[1];
  const { numeric, references } = useMemo(()=>splitConfirmed(confirmedRows),[confirmedRows]);
  const checkRows = [...numeric, ...geometric];
  const priorPath = checkRows.some(text => canonicalRow(text).includes('不变')) && previous?.formats.filter(name => /\.ste?p$/i.test(name)).length === 1
    ? previous.formats.find(name => /\.ste?p$/i.test(name)) : undefined;
  const [baseline, setBaseline] = useState<{ id: string; value?: ReturnType<typeof plate> }>();
  useEffect(() => {
    if (!priorPath || !previous) return;
    const controller = new AbortController(), signal = controller.signal;
    async function measure(id: string, name: string) {
      const response = await fetch(api.revisionFileUrl(project.id, id, name), { signal });
      if (!response.ok) throw new Error(tr('无法读取上一版 STEP', 'Cannot read the previous version STEP'));
      const scene = await importStep(await response.arrayBuffer(), { signal });
      const surfaces: ReturnType<typeof readFaces> = [];
      scene.traverse(mesh => {
        if (!(mesh instanceof Mesh)) return;
        const g = mesh.geometry;
        surfaces.push(...readFaces([{ positions: g.attributes.position.array, normals: g.attributes.normal.array,
          index: g.index.array, faces: mesh.userData.step.faces }]));
        g.dispose();
      });
      if (!signal.aborted) setBaseline({ id, value: plate(surfaces) });
    }
    measure(previous.id, priorPath).catch(() => { if (!signal.aborted) setBaseline({ id: previous.id }); });
    return () => controller.abort();
  }, [project.id, previous?.id, priorPath]);
  const morphing = useMorphing();
  const canRead = Boolean(hash && !loading && !building && !morphing && (!current || matching));
  // Results and selections belong to one model version and one confirmed list.
  const scope = JSON.stringify([project.id, current?.id, path, hash, reviewId, confirmedRows]);
  useLayoutEffect(() => setFocus(''), [scope]);
  const [reviewed,setReviewed] = useState<{scope:string;results:{status:'similar'|'different'|'unknown';label:string;message:string;available:boolean}[]}>();
  const reviews = canRead && reviewed?.scope === scope ? reviewed.results : [];
  const host = document.referrer ? new URL(document.referrer).origin : 'null';
  function reviewRequest() {
    return {type:'castudio:review-regions',projectId:project.parentId ?? project.id,partId:project.partId,rows:confirmedRows,references};
  }
  useEffect(()=>{
    if (!references.length || window.parent===window) return;
    setReviewed(undefined);
    if (!canRead) return;
    const token=crypto.randomUUID();
    const receive=(event:MessageEvent)=>{
      if(event.source!==window.parent || (host!=='null' && event.origin!==host) || event.data?.type!=='castudio:reviewed'
        || event.data.token!==token || !Array.isArray(event.data.results)) return;
      setReviewed({scope,results:event.data.results});
    };
    window.addEventListener('message',receive);
    const views=references.some(r=>r.evidence?.width) ? projections(view.current?.engine()?.faceMeshes() ?? null) : undefined;
    window.parent.postMessage({...reviewRequest(),token,views}, host==='null'?'*':host);
    return ()=>window.removeEventListener('message',receive);
  },[canRead,scope,meshes,host,view]);
  const rowScope = JSON.stringify([project.id, project.partId, reviewId, confirmedRows]);
  const actionable = !!checklist && !!project.partId && window.parent !== window;
  const [editing, setEditing] = useState<{ scope: string; row: number; value: string }>();
  const [notice, setNotice] = useState<{ scope: string; text: string }>();
  const sentAction = useRef<{ token: string; scope: string; row: number } | undefined>(undefined);
  const checkList = useRef<HTMLDivElement>(null);
  const edit = editing?.scope === rowScope ? editing : undefined;
  const closeEdit = (row: number) => {
    setEditing(undefined);
    requestAnimationFrame(() => checkList.current?.querySelector<HTMLElement>(`[data-edit-row="${row}"]`)?.focus());
  };
  // The host checks the row and the edit target, then writes its own draft; nothing here changes a model.
  const requestRow = (row: number, value: string) => {
    const token = crypto.randomUUID();
    sentAction.current = { token, scope: rowScope, row };
    setNotice(undefined);
    window.parent.postMessage({ type: 'castudio:constraint', projectId: project.parentId ?? project.id, partId: project.partId,
      reviewId, rows: confirmedRows, index: row, value, token }, host === 'null' ? '*' : host);
  };
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const sent = sentAction.current;
      if (event.source !== window.parent || (host !== 'null' && event.origin !== host) || event.data?.type !== 'castudio:constraint-result'
        || !sent || event.data.token !== sent.token) return;
      sentAction.current = undefined;
      if (sent.scope !== rowScope) return;
      const applied = event.data.result === 'applied';
      setNotice({ scope: rowScope, text: applied ? tr('修改已写入对话草稿，发送后先分析，确认后才建模', 'The change is in the chat draft. After you send it, it is analyzed first and modeled only once confirmed') : refusals()[event.data.result] ?? tr('未能写入对话草稿', 'Could not write to the chat draft') });
      if (applied) closeEdit(sent.row);
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [host, rowScope]);
  const surfaces = useMemo(() => {
    const model = checkRows.length && canRead && view.current?.engine()?.faceMeshes();
    return model ? readFaces(model) : [];
  }, [canRead, hash, meshes, checkRows.length, view]);
  const geometry = plate(surfaces);
  // Inspection jobs have their own history. They are not additional user requirements.
  const verified = checklist ? [] : [...measured, ...checked, ...declared];
  const pending = checkRows.filter(text => !verified.some(c => c.title === text));
  // With a confirmed checklist, unmeasurable source annotations belong to
  // the feature tree. Keep every user row, including unresolved requirements.
  const sha = hash?.replace(/^sha256:/, '');
  const pin = canRead && matching && current?.inspection?.sha256 === sha ? current?.inspection : undefined;
  // The inspection a publication was gated on decides. Otherwise the newest finished inspection of this
  // exact STEP that quotes confirmed rows decides, such as the automatic re-check below, failures included.
  const ownJobs = canRead && matching ? jobs.filter(j => j.source.sha256 === sha && j.source.path === path &&
    (!j.source.revision || j.source.revision === current?.id)) : [];
  const pinJob = jobs.find(j => j.id === pin?.run);
  const legacy = legacyInspection(pin, pinJob, path, new Set(numeric));
  const pinned = publishedReadings(legacy ? undefined : pin, pinJob);
  const evidenceJob = pinned.size ? pinJob : ownJobs.find(j => j !== legacy &&
    j.result?.features?.checks.some(c => c.request.confirmed === true && numeric.includes(String(c.request.evidence))) && inspectionReadings(j, sha).size);
  const evidenceMap = pinned.size ? pinned : inspectionReadings(evidenceJob, sha);
  const rechecking = ownJobs.some(j => j.state === 'queued' || j.state === 'running');
  const recheck = useMemo(() => automaticChecks(jobs, path, sha, new Set(numeric), legacy), [jobs, path, sha, JSON.stringify(numeric), legacy]);
  const priorRows = useMemo(() => new Set(jobs.flatMap(j => j.state === 'succeeded' && j.source.path === path &&
    j.result?.source.sha256 === j.source.sha256 ? (j.result.features?.checks ?? []).flatMap(c =>
      c.request.confirmed === true && judgedCheck(c) && c.request.evidence === c.request.toleranceSource ? [c.request.evidence] : []) : [])), [jobs, path]);
  const rechecked = useRef(new Set<string>());
  useEffect(() => {
    if (!recheck || !sha || !path || !current || !canRead || (pin && !legacy) || agent || evidenceJob || rechecking || rechecked.current.has(scope)) return;
    rechecked.current.add(scope);
    request<CadInspectionJob>(base + '/cad-inspections', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: { path, revision: current.id }, expected_source_hash: sha, checks: recheck }) })
      .then(job => setJobs(rows => [job, ...rows]))
      .catch(() => { rechecked.current.delete(scope); /* the project was busy; the next refresh tries again */ });
  }, [recheck, sha, path, current?.id, canRead, scope, !!pin, legacy, agent, !!evidenceJob, rechecking, base]);
  const readings = verify(pending, geometry, baseline?.id === previous?.id ? baseline?.value : undefined, surfaces, evidenceMap);
  const failed = [...new Set(readings.filter(row => row.status === 'fail').flatMap(row => row.faces))];
  const failedIds = failed.map(f => f.mesh + ':' + f.face).join(',');
  useEffect(() => {
    if (active && failed.length && !assemblyPanel && !agent) return view.current?.engine()?.showViolations(failed);
  }, [failedIds, meshes, active, agent, !!assemblyPanel, view]);
  // Without a confirmed list both stay empty, so measured and source-declared rows are never editable.
  const numericRows = confirmedRows.flatMap((row, i) => row.includes('【参考】') ? [] : [i]);
  const referenceRows = confirmedRows.flatMap((row, i) => row.includes('【参考】') ? [i] : []);
  const requirements = readings.map(({ title, actual, status, faces, evidence }, index): Constraint => {
    const row = pending[index];
    const inspected = evidenceMap.get(row);
    const checks = inspected && evidenceJob?.result?.features?.checks.filter(c => c.request.evidence === row && c.request.toleranceSource === row);
    const ids = checks?.flatMap(measuredFacesOf) ?? [];
    // An unresolved STEP selection must not fall back to a similarly sized preview feature.
    if ((inspected && inspected.ok === undefined) || (!inspected && ((numeric.includes(row) && priorRows.has(row)) ||
        legacy?.result?.features?.checks.some(c => c.request.evidence === row)))) {
      status = 'unknown';
      faces = [];
      actual = checks?.flatMap(c => c.actual == null ? [] : [`${shorten(c.actual)} ${c.unit}`]).join(' / ') || tr('未取得读数', 'No reading');
    }
    const waiting = loading || morphing || rechecking || (current && graph?.revision !== current.id && !error) || (priorPath && canonicalRow(title).includes('不变') && baseline?.id !== previous?.id);
    const state = building ? tr('重建中', 'Rebuilding') : waiting ? tr('校验中', 'Checking') : !path ? tr('待校验', 'Not checked') : status === 'pass' ? tr('标称吻合', 'Nominal match') : status === 'unknown' ? tr('未验证', 'Unverified') : tr('不满足', 'Not met');
    const ready = !waiting && !building && canRead && !!matching && !assemblyPanel && index < numeric.length;
    const binding = ready && graph?.parameterLinks ? linkDimension(title, graph.parameterLinks) : undefined;
    const measuredBy = ready && evidenceJob && evidenceMap.has(pending[index]) ? (pinned.size ? tr('发布检测 ', 'Publish inspection ') : tr('STEP 检测 ', 'STEP inspection ')) + evidenceJob.id.slice(0, 8)
      : !waiting && !building && status !== 'unknown' ? tr('当前 STEP 几何', 'Current STEP geometry') : undefined;
    return { binding, measuredBy, key: JSON.stringify([project.id, current?.id, path, index, pending[index]]), title, state, row: numericRows[index], tone: building || waiting ? 'busy' : !path || status === 'unknown' ? undefined : status,
      rows: [[tr('实测', 'Measured'), waiting || building || !path ? null : actual],
        [tr('实测面', 'Measured faces'), ready && ids.length ? ids.join(', ') : null],
        [tr('未验证原因', 'Reason unverified'), ready && status === 'unknown' ? inspected?.reason ??
          (!inspected && priorRows.has(row) ? tr('缺少可复用的定位证据，请重新选择测量面', 'No reusable location evidence. Select the measurement faces again.') : null) : null],
        [tr('版本', 'Version'), current && matching ? current.id.slice(0, 8) : tr('当前预览', 'Current preview')]],
      evidence: evidence && tr(`附图 ${evidence.image} · 左上起 X ${evidence.x}% Y ${evidence.y}%`, `Attachment ${evidence.image} · from top left X ${evidence.x}% Y ${evidence.y}%`),
      detail: tr('STEP 标称几何 · 不代替加工公差检验', 'STEP nominal geometry · not a substitute for manufacturing tolerance inspection'),
      faces: ids.length ? ids.flatMap(id => evidenceJob?.result?.features?.faces[id]?.bbox_mm ?? [])
        : faces.map(f => ({ min: f.low, max: f.high, size: f.high.map((v,i) => v - f.low[i]) })) };
  });
  // A contour comparison only helps the eye, so a reference never takes the pass or fail tone.
  const referenced = references.map(({ title, evidence }, index): Constraint => {
    const result = reviews[index];
    return { key: 'reference-' + index, title, row: referenceRows[index], reference: { status: result?.status, open: result?.available ? index : undefined },
      state: building ? tr('重建中', 'Rebuilding') : result?.label ?? tr('待复核', 'Pending review'), tone: building ? 'busy' : undefined,
      evidence: evidence && tr('附图 ', 'Attachment ') + evidence.image,
      detail: result?.message ?? tr('当前版本尚无轮廓对照结果', 'No contour comparison for the current version yet') };
  });
  const constraints = [...requirements, ...verified, ...referenced], focused = constraints.find(c => c.key === focus);
  const count = (test: (c: Constraint) => boolean) => constraints.filter(test).length;
  const review = orientationReview(numeric, geometry);
  const violations = count(c => c.tone === 'fail'), satisfied = count(c => c.tone === 'pass'), busy = count(c => c.tone === 'busy');
  // A similar silhouette cannot confirm the side or relief of a local feature.
  const open = constraints.length - violations - satisfied - busy;
  const problems = [violations && tr(`${violations} 不满足`, `${violations} not met`), open && tr(`${open} 待核对`, `${open} to review`), busy && tr(`${busy} 处理中`, `${busy} in progress`)].filter(Boolean);
  const summary = checklist && satisfied > 0 && !busy && !violations && open > 0
    ? tr(`${satisfied}/${constraints.length} 吻合 · ${open} 待核对`, `${satisfied}/${constraints.length} match · ${open} to review`)
    : (problems.length ? problems : satisfied ? [tr(`${satisfied} 项吻合`, `${satisfied} matched`)] : []).join(' · ');
  const priority = (c: Constraint) => c.tone === 'fail' ? 0 : c.tone === 'pass' ? 4 : c.reference?.status === 'different' ? 1 : c.reference?.status === 'similar' ? 3 : 2;
  constraints.sort((a,b) => priority(a) - priority(b));
  const constraintRow = (c: Constraint) => {
    const drawing = c.reference?.open, row = actionable ? c.row : undefined;
    if (edit && row === edit.row) {
      const value = edit.value.trim(), ready = !!value && value !== c.title && !agent && !building;
      return <form className="pi-constraint-edit" key={c.key} onSubmit={event => { event.preventDefault(); if (ready) requestRow(row, value); }}>
        <textarea autoFocus rows={1} aria-label={tr('修改约束 ', 'Edit constraint ') + c.title} value={edit.value}
          onChange={event => setEditing({ ...edit, value: event.target.value.replace(/[\r\n]+/g, ' ') })}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeEdit(row); }
            if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.form?.requestSubmit(); }
          }}/>
        <small role="status">{agent || building ? tr('正在处理，暂不能提交', 'Processing; cannot submit yet') : tr('发送草稿并确认后生效', 'Takes effect after you send the draft and confirm')}</small>
        <div className="pi-edit-actions">
          <button type="button" className="text-button pi-remove" disabled={agent || building} onClick={() => requestRow(row,'')}>{tr('移除约束', 'Remove constraint')}</button>
          <button type="button" className="text-button" onClick={() => closeEdit(row)}>{tr('取消', 'Cancel')}</button>
          <button type="submit" className="button primary" disabled={!ready}>{tr('写入草稿', 'Write to draft')}</button>
        </div>
      </form>;
    }
    const line = <button type="button" className="pi-row" key={c.key} data-tone={c.tone} data-state={c.tone} data-review={c.tone ? undefined : c.reference?.status}
      aria-pressed={drawing === undefined ? focus === c.key : undefined}
      onClick={() => {
        setFocus(drawing !== undefined || focus === c.key ? '' : c.key);
        if (drawing !== undefined) window.parent.postMessage({...reviewRequest(),open:drawing},host==='null'?'*':host);
      }}>
      <i className="pi-kind">{c.reference ? tr('参考', 'Reference') : tr('数值', 'Measure')}</i><span title={c.reference ? [c.title, c.evidence, c.detail].filter(Boolean).join(' · ') : c.title}>{constraintSymbols(c.title)}</span><small data-verdict={c.state}>{c.state}</small></button>;
    return row === undefined ? line : <div className="pi-constraint" key={c.key} data-tone={c.tone} data-pressed={focus === c.key || undefined}>{line}
      <span className="pi-constraint-actions">
        <button type="button" title={tr('修改约束', 'Edit constraint')} aria-label={tr('修改约束 ', 'Edit constraint ') + c.title} data-edit-row={row} disabled={agent || building}
          onClick={() => { setNotice(undefined); setFocus(''); setEditing({ scope: rowScope, row, value: c.title }); }}><Pencil/></button>
      </span></div>;
  };
  // Locate the measured faces without changing their material.
  const measuredFaces = active && !building && (focused?.tone === 'pass' || focused?.tone === 'fail') && focused.faces?.length ? focused : undefined;
  useEffect(() => {
    const engine = view.current?.engine(), model = measuredFaces && engine?.faceMeshes();
    if (!engine || !measuredFaces || !model) return;
    const all = readFaces(model);
    engine.focusFaces(measuredFaces.faces!.flatMap(box => faceInBox(all, box) ?? []));
  }, [measuredFaces?.key, measuredFaces?.tone, meshes]);
  const locked = building ? tr('参数已锁定', 'Parameters locked') : agent ? tr('AI 处理中', 'AI working') : blocked ? tr('源码未保存，暂不可改', 'Source not saved; editing unavailable') : '';
  const { selection, onHint } = useContext(StageContext);
  const [trace, setTrace] = useState<BuildRun>();
  const expanded = !assemblyPanel && ((sections.features && active) || !!selection?.cadFace || !!selection?.feature) && !loading && !morphing;
  useEffect(() => {
    if (!expanded || !hash || assemblyPanel || !meshes.some(m => m.faceCount)) return;
    const controller = new AbortController();
    request<BuildRun[]>(base + '/builds', { signal: controller.signal }).then(runs => {
      if (!controller.signal.aborted) setTrace(runs.find(r => r.featureRegions?.length && r.artifacts.some(a =>
        /\.ste?p$/i.test(a.path) && a.hash === hash.replace(/^sha256:/, ''))));
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => { controller.abort(); setTrace(undefined); };
  }, [base, hash, expanded, meshes]);
  const regions = useMemo(() => {
    const model = expanded && view.current?.engine()?.faceMeshes();
    return featureRegions(model ? readFaces(model) : [], trace?.featureRegions);
  }, [expanded, view, meshes, trace, path]);
  const rows = useMemo(() => featureTree(operations, regions), [operations, regions]);
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const visibleRows = rows.filter(row => !term || row.name.toLowerCase().includes(term) || row.faces.some(f => f.label.includes(term)));
  const selectedFaces = useMemo(() => {
    const keys = new Set(selection?.feature?.faces.map(f => f.mesh + ':' + f.face));
    if (selection?.cadFace) keys.add(meshes.findIndex(m => m.id === selection.meshId) + ':' + selection.cadFace.index);
    return keys;
  }, [selection, meshes]);
  const selectedRows = useMemo(() => rows.filter(row => row.faces.some(f => selectedFaces.has(f.mesh + ':' + f.face))), [rows, selectedFaces]);
  const selectedRow = selectedRows[0];
  useLayoutEffect(() => {
    if (!selection || !selectedRow) { onHint?.(); return; }
    const regionContext = localFeatures(selectedRows, matching && graph ? graph.nodes : [], selectedFaces, matching ? graph?.revision : undefined);
    const cadFace = selection?.cadFace;
    if (!cadFace) {
      onHint?.({ picked: selection, enriched: { ...selection, regionContext } });
      return;
    }
    const face = selectedRow.faces.find(f => selectedFaces.has(f.mesh + ':' + f.face))!;
    const { radiusMm, diameterMm, centerMm, axis } = face;
    const hint = { region: selectedRow.name, source: selectedRow.node?.source, line: selectedRow.node?.line,
      radiusMm, diameterMm, centerMm, axis, method: 'tessellation' as const };
    onHint?.({ picked: selection, enriched: { ...selection, regionContext, cadFace: { ...cadFace, hint } } });
  }, [selection, selectedRows, selectedFaces, matching, graph, onHint]);
  const treeList = useRef<HTMLDivElement>(null);
  const locateInput = (source: string, line: number) => {
    setSearch('');
    setSections(old => ({ ...old, features: true }));
    requestAnimationFrame(() => {
      const item = Array.from(treeList.current?.querySelectorAll<HTMLDetailsElement>('[data-feature-id]') ?? [])
        .find(element => element.dataset.featureId === source + ':' + line);
      if (!item) return;
      item.open = true;
      item.scrollIntoView({ block: 'nearest' });
      item.querySelector('summary')?.focus({ preventScroll: true });
    });
  };
  useLayoutEffect(() => {
    if (!treeRequest || assemblyPanel || !selected) return;
    setSearch(''); setMeshSearch('');
    const frame = requestAnimationFrame(() => {
      const tree = selectedRow ? treeList.current : root.current;
      const item = tree?.querySelector<HTMLElement>('[data-selected]');
      if (selectedRow && item instanceof HTMLDetailsElement) item.open = true;
      (item?.querySelector('[aria-pressed=true]') ?? item)?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [treeRequest, selectedRow?.id, selection?.cadFace?.index]);
  const [packing, setPacking] = useState(false);
  const treeJson = () => JSON.stringify({ version: 1, path, hash, revision: matching ? current.id : null,
    meshes: meshes.map(({ name, componentId, group, stepHash }) => ({ name, componentId, group, stepHash })), rows,
    parameters: matching ? features.filter(n => n.kind === 'params') : [] }, null, 2);
  const downloadTree = () => {
    downloadBlob(new Blob([treeJson()], { type: 'application/json' }), (path?.split('/').pop() ?? 'model') + '.features.json');
  };
  const downloadRevision = async () => {
    if (!matching || !current || !path) return;
    setPacking(true);
    try {
      const name = path.split('/').pop()!;
      const files: Record<string, Uint8Array> = { [name + '.features.json']: strToU8(treeJson()) };
      for (const file of new Set([path, current.primarySource, ...(current.sources ?? [])])) {
        if (!file || (file !== path && !/\.py$/i.test(file))) continue;
        const response = await fetch(api.revisionFileUrl(project.id, current.id, file));
        if (!response.ok) throw new Error(tr('无法读取该版本的 ', 'Cannot read this version of ') + file);
        files[file === path ? name : 'source/' + file] = new Uint8Array(await response.arrayBuffer());
      }
      const lines = rows.map(r => [r.order ?? '几何', r.name, r.node ? r.node.source + ':' + r.node.line : '',
        r.node?.inputs.join('、'), r.faces.map(f => f.label).join('、')].join('\t'));
      files['features.txt'] = strToU8(['\uFEFF' + partName + ' · ' + current.id, '顺序\t特征\t源码位置\t参数\t面（当前预览）', ...lines].join('\r\n'));
      const zip = zipSync(files, {level:0});
      downloadBlob(new Blob([new Uint8Array(zip)], {type:'application/zip'}), name + '.zip');
    } catch (e) { setError((e as Error).message); }
    finally { setPacking(false); }
  };
  const missing = <p>{current ? tr('源码没有特征标注', 'The source has no feature annotations') : tr('还没有发布版本', 'No published versions yet')}</p>;
  const toggles = (['structural', 'thermal'] as const).flatMap(mode => part?.[mode] ? [{ name: mode === 'thermal' ? tr('热', 'Thermal') : tr('结构', 'Structural'), mode, text: runs()[part[mode]][0], tone: runs()[part[mode]][1] }] : []);
  const ran = toggles.find(run => run.tone === 'fail') ?? toggles.find(run => run.tone === 'busy') ?? toggles[0];
  return <div className="part-inspector" ref={root}>
    {error && <p className="pi-note" role="alert">{error}</p>}
    {active && focused && <StageCard icon={<Link2/>} title={focused.title} badge={focused.state} tone={focused.tone} aside={<button className="icon-button" aria-label={tr('关闭约束详情', 'Close constraint details')} onClick={() => setFocus('')}><X/></button>}>
      {focused.rows && <StageRows rows={focused.rows}/>}
      {focused.measuredBy && <p>{tr('校验依据', 'Checked by')} · {focused.measuredBy}</p>}
      {focused.binding && <StageRows rows={[
        [tr('确认目标', 'Confirmed target'), [focused.binding.target, focused.binding.tolerance === undefined ? '' : '± ' + focused.binding.tolerance, focused.binding.unit].filter(v => v !== '').join(' ')],
        [tr('源码参数', 'Source parameter'), [focused.binding.parameter.name, '=', focused.binding.parameter.value, focused.binding.parameter.unit].join(' ')],
      ]}/>}
      {focused.binding?.parameter.features.map(feature =>
        <button type="button" className="text-button" key={feature.line}
          title={focused.binding!.parameter.source + ':' + feature.line}
          onClick={() => locateInput(focused.binding!.parameter.source, feature.line)}>
          {tr(`定位特征 · ${feature.name}（第 ${feature.line} 行）`, `Locate feature · ${feature.name} (line ${feature.line})`)}</button>)}
      {focused.evidence && <p>{tr('依据', 'Evidence')} · {focused.evidence}</p>}
      {focused.detail && <p>{focused.detail}</p>}
      {focused.definedIn && <button className="text-button" onClick={() => openSource(focused.definedIn!)}>{tr('查看约束定义', 'View constraint definition')}</button>}
    </StageCard>}

    {assemblyPanel}
    {(!assemblyPanel || constraints.length > 0) && <Section {...section('tree')} icon={<Box/>} title={assemblyPanel ? tr('约束', 'Constraints') : tr('部件与约束', 'Parts and constraints')} count={loading ? tr('读取中…', 'Loading…') : assemblyPanel ? summary : tr(meshes.length + ' 个部件', meshes.length + (meshes.length === 1 ? ' part' : ' parts'))}>
      {!assemblyPanel && <>
      {(meshes.length > visibleMeshes || meshSearch) && <input type="search" aria-label={tr('搜索部件', 'Search parts')} placeholder={tr('搜索部件', 'Search parts')} value={meshSearch} onChange={e => setMeshSearch(e.target.value)}/>}
      <div className="tree-scroll">{filtered.map(mesh => <div className="pi-row" key={mesh.id} data-selected={selected === mesh.id || undefined} data-hidden={!mesh.visible || undefined}>
        <Box/><span title={mesh.name}>{mesh.name}</span>
        <button className="pi-eye" aria-label={`${mesh.visible ? tr('隐藏', 'Hide') : tr('显示', 'Show')} ${mesh.name}`} onClick={() => visibility([mesh.id], !mesh.visible)}>{mesh.visible ? <Eye/> : <EyeOff/>}</button>
      </div>)}{meshSearch && !filtered.length && <p>{tr('没有匹配的部件', 'No matching parts')}</p>}</div>
      {hasAssembly && <button className="pi-row" onClick={assembly}><MoveHorizontal/><span>{tr('打开总成', 'Open assembly')}</span><ChevronRight className="pi-go"/></button>}
      </>}
      {constraints.length > 0 && <div className="pi-checks">
      <div className="pi-row pi-subhead" title={summary}><Link2/><strong>{tr('约束', 'Constraints')}</strong>
        <small data-tone={violations ? 'fail' : busy ? 'busy' : undefined}>{violations ? tr(`${violations} 不满足`, `${violations} not met`) : busy ? tr(`${busy} 处理中`, `${busy} in progress`) : constraints.length}</small></div>
      <div className="pi-check-list" ref={checkList}>
      {actionable && <p className="pi-constraint-note" role="status">{notice?.scope === rowScope ? notice.text : ''}</p>}
      {review && <p className="pi-note">{review}</p>}
      {constraints.map(constraintRow)}
      </div></div>}
    </Section>}

    {!assemblyPanel && <div data-section="parameters"><Section {...section('parameters')} icon={<SlidersHorizontal/>} title={tr('参数', 'Parameters')} count={locked || (source && !source.startsWith('parametric/') ? parameterCount ?? '' : values.length || '')} tone={building || agent ? 'busy' : undefined}>
      {!source && !changing ? <p>{path ? tr('未关联参数源码', 'No linked parameter source') : tr('暂无模型', 'No model yet')}</p>
        : source?.startsWith('parametric/') ? <>
          <StageValues rows={declaredValues.map(p => ({ label: parameterLabel(p), value: [p.value, p.unit].filter(v => v != null).join(' ') }))}/>
          <dl>{values.filter(line=>!declaredValues.some(p=>p.name===assignment(line).name)).map((line, i) => { const { name, value, note } = assignment(line); return [<dt key={'t' + i} title={line}>{name}{note && !note.startsWith('ui:') && <small>{note}</small>}</dt>, <dd key={'d' + i}>{value}</dd>]; })}</dl>
        </> : <ParameterControls key={source} projectId={project.id} source={source ?? ''} version={`${current?.id}/${files.find(f => f.path === source)?.modified}/${files.find(f => f.path === source?.replace(/\.py$/i, '.parameters.json'))?.modified}`}
          locked={!!locked} onCount={setParameterCount} edits={edits ?? []} rebuild={rebuild} onEdit={onEdit}/>}
      {(!source && !changing || source?.startsWith('parametric/')) && <nav><button className={source ? 'pi-primary' : undefined} onClick={() => analyze('parametric')}>{source ? tr('打开参数程序', 'Open parametric program') : tr('参数化建模', 'Parametric modeling')}</button></nav>}
    </Section></div>}

    {!assemblyPanel && <Section {...section('features')} icon={<ListTree/>} title={tr('特征树', 'Feature tree')} count={operations.length || ''}>
      {!!rows.length && <>
        <div className="tree-tools">{(rows.length > 6 || regions.size || search) && <input type="search" aria-label={tr('查找特征', 'Find feature')} placeholder={tr('特征、孔径或面号', 'Feature, hole size or face number')} value={search} onChange={e => setSearch(e.target.value)}/>}
          {matching && path && /\.ste?p$/i.test(path) && <button className="text-button" disabled={packing} onClick={downloadRevision} title={tr('包含同一发布版本的 STEP、特征清单及关联 Python 源码', 'Includes the STEP, feature list and linked Python source of the same published version')}>{packing ? tr('打包中', 'Packing') : tr('STEP 与特征树', 'STEP and feature tree')}</button>}
          <button className="text-button" onClick={downloadTree} title={tr('保存完整特征清单（JSON），面号对应当前模型', 'Save the full feature list (JSON); face numbers refer to the current model')}>{tr('导出清单', 'Export list')}</button></div>
        <div className="tree-scroll" ref={treeList}>
          {visibleRows.map(row =>
            <details className="pi-item" key={row.id} data-feature-id={row.id} data-selected={selectedRows.includes(row) || undefined}>
            <summary className="pi-row">{row.order ? <small>{String(row.order).padStart(2, '0')}</small> : <Shapes/>}<span title={regionLabel(row.name)}>{regionLabel(row.name)}</span>
              {row.faces.length && (row.node || !['平面', '圆柱面', '其他曲面'].includes(row.name)) ?
                <button className="text-button" disabled={row.faces.some(f => !meshes[f.mesh].visible)}
                  onClick={e => { e.preventDefault(); view.current?.engine()?.selectFeature(row.name, row.faces); }}>
                  {tr(`选中 ${row.faces.length} 面`, `Select ${row.faces.length} ${row.faces.length === 1 ? 'face' : 'faces'}`)}</button> :
                <small>{row.faces.length ? tr(row.faces.length + ' 面', row.faces.length + (row.faces.length === 1 ? ' face' : ' faces')) : tr('源码', 'Source')}</small>}<ChevronRight className="pi-chevron"/></summary>
            {!!row.faces.length && <div className="feature-faces">{row.faces.filter(f => !term || row.name.toLowerCase().includes(term) || f.label.includes(term)).map(({ mesh, face, label, centerMm }) =>
              <button key={mesh + ':' + face} disabled={!meshes[mesh].visible}
                title={centerMm && tr('局部中心 XYZ（mm） ', 'Local center XYZ (mm) ') + centerMm.join(' / ')}
                aria-pressed={selectedFaces.has(mesh + ':' + face) || (selected === meshes[mesh].id && selection?.cadFace?.index === face)}
                onClick={() => view.current?.selectFace(meshes[mesh].id, face)}>
                {meshes.length > 1 && meshes[mesh].name + ' · '}{label}</button>)}</div>}
            {row.node && <Snapshot project={project.id} revision={current.id} node={row.node} icon={<Shapes/>} title={tr('输入、约束与源码', 'Inputs, constraints and source')}/>}
          </details>)}
          {!visibleRows.length && <p>{tr('没有匹配的特征', 'No matching features')}</p>}
        </div>
      </>}
      {!operations.length && !regions.size && !meshes.some(m => m.faceCount) && missing}
    </Section>}

    <Section {...section('analysis')} icon={<FlaskConical/>} title={tr('分析', 'Analysis')} count={sections.analysis ? '' : ran?.tone === 'pass' ? tr(`${toggles.length} 项完成`, `${toggles.length} completed`) : ran ? tr(`${ran.name}${ran.text}`, `${ran.name}: ${ran.text}`) : ''} tone={ran?.tone}>
      {(['structural', 'thermal'] as const).map(mode => {
        const [text, tone] = part?.[mode] ? runs()[part[mode]] : [tr('未运行', 'Not run'), undefined];
        return <div key={mode} className="analysis-branch">
          <button className="pi-row" aria-expanded={analysisMode === mode} data-tone={tone} data-state={tone === 'busy' ? tone : undefined} onClick={() => analyze(analysisMode === mode ? 'model' : mode)}>
          {mode === 'thermal' ? <Thermometer/> : <FlaskConical/>}<span>{mode === 'thermal' ? tr('热分析', 'Thermal analysis') : tr('结构分析', 'Structural analysis')}</span>
          <small>{text}</small><ChevronRight className="pi-go"/>
          </button>
          {panels[mode]}
        </div>;
      })}
      <button className="pi-row" onClick={inspect}><ScanLine/><span>{tr('几何检查', 'Geometry check')}</span><small>{matchingJobs.length ? tr(`${matchingJobs.length} 条记录`, `${matchingJobs.length} ${matchingJobs.length === 1 ? 'record' : 'records'}`) : tr('未运行', 'Not run')}</small><ChevronRight className="pi-go"/></button>
    </Section>

    <Section {...section('history')} icon={<History/>} title={tr('发布历史', 'Publish history')} count={releases.length ? tr(releases.length + ' 版', releases.length + (releases.length === 1 ? ' version' : ' versions')) : ''}>
      {!releases.length && <p>{tr('还没有发布版本', 'No published versions yet')}</p>}
      {blocked && releases.length > 1 && <p className="pi-note"><Lock/>{tr('处理中或未保存，暂不可恢复', 'Busy or unsaved; restore unavailable')}</p>}
      <ol className="pi-timeline">{releases.map((r, i) => {
        const label = tr('第 ' + (releases.length - i) + ' 版', 'Version ' + (releases.length - i));
        const model = r.formats.find(f => f === path) ?? r.formats.find(f => /\.(step|stp|glb|stl|obj)$/i.test(f));
        return <li key={r.id} data-current={i === 0 || undefined}>
          <header><strong title={r.id}>{label}</strong>{i === 0 && <span className="pi-badge" data-tone={building ? 'busy' : 'pass'}>{building ? tr('重建中', 'Rebuilding') : tr('当前', 'Current')}</span>}{r.restoredFrom && <span className="pi-badge">{tr('恢复', 'Restored')}</span>}
            <time dateTime={r.createdAt} title={new Date(r.createdAt).toLocaleString()}>{new Date(r.createdAt).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time></header>
          <a href={api.revisionFileUrl(project.id, r.id, r.primarySource)} download>{r.primarySource}</a>
          {i > 0 && (confirm?.id === r.id && confirm.base === current.id ? <>
            <p>{tr(`将${label}的源码和模型恢复为新版，当前版保留在历史中。`, `Restore the source and model of ${label} as a new version. The current version stays in the history.`)}</p>
            <nav><button className="pi-primary" disabled={saving || blocked} onClick={() => restore(r.id)}>{tr('确认恢复', 'Confirm restore')}</button>
              <button disabled={saving} onClick={() => setConfirm(undefined)}>{tr('取消', 'Cancel')}</button></nav>
          </> : <nav>{model && <button onClick={() => compare(r.id, model, label)}>{tr('对比', 'Compare')}</button>}
            <button disabled={saving || blocked || !project.partId} onClick={() => setConfirm({ id: r.id, base: current.id })}>{tr('恢复为新版', 'Restore as new version')}</button></nav>)}
        </li>;
      })}</ol>
    </Section>
    {current && !current3d && path && <p className="pi-note">{tr(`${path.split('/').pop()} 非当前版本`, `${path.split('/').pop()} is not the current version`)}</p>}
  </div>;
}
