import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { PreviewState } from '../scene/review-selection';
import type { StepQuality } from '../scene/step';
import { changedFaces, modelTolerance, readFaces, type Face } from '../scene/changes';
import type { MeshInfo, Selection, ViewOptions } from '../scene/renderer';
import { pickedColor, pickedFace, sameFace, surfaceLegend } from './face-feedback';
import { Viewport, type ViewportHandle } from './Viewport';
import { plate } from '../scene/requirements';
import { tr } from '../../shared/i18n';

type Side = { url: string; name: string; label: string };
export const changeColor = '#d87942';
const sides = ['before', 'after'] as const;
export const patternColor = '#208b97';
type Plate = ReturnType<typeof plate>;
function Guides({ model, other, view, moving }: { model: Plate; other: Plate; view: RefObject<ViewportHandle | null>; moving: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [labels, setLabels] = useState<{x:number; y:number; text:string; ring:boolean}[]>([]);
  useEffect(() => {
    const engine = view.current?.engine();
    if (!model || !other || !engine) return;
    if (moving) return;
    const draw = () => {
      const next = [];
      if (model.bore && other.bore && Math.abs(model.bore.diameter - other.bore.diameter) > 0.0001) {
        const face = model.bore.face, pos = engine.spot(face.mesh, face.face);
        if (pos) next.push({ ...pos, text: tr('中心孔  Ø', 'Center bore  Ø') + Number(model.bore.diameter.toFixed(3)) + ' mm', ring: false });
      }
      if (model.circle && model.ring.length !== other.ring.length) {
        const spots = model.ring.slice(0, 16).flatMap(({ face }) => engine.spot(face.mesh, face.face) ?? []).sort((a,b) => b.y - a.y);
        if (spots.length) next.push({ ...spots[0], text: tr('安装孔  × ', 'Mounting holes  × ') + model.ring.length, ring: true });
      }
      setLabels(next);
    };
    const resize = new ResizeObserver(draw);
    if (host.current) resize.observe(host.current);
    return () => resize.disconnect();
  }, [model, other, view, moving]);
  return <div ref={host} className="dimension-guides">{!moving && labels.map(({x,y,text,ring}) => {
    const color = ring ? patternColor : changeColor, left = ring ? '66%' : '36%', top = ring ? '79%' : '23%';
    return <div key={text}><svg><line x1={left} y1={top} x2={x*100+'%'} y2={y*100+'%'} stroke={color}/>
      <circle cx={x*100+'%'} cy={y*100+'%'} r="4" fill={color} stroke="white"/></svg>
      <span style={{left, top}}><i style={{background:color}}/>{text}</span></div>;
  })}</div>;
}
type Version = typeof sides[number];
type Difference = Record<Version, Face[]>;

/** Two published versions side by side under one camera, with the faces that differ lit on both. */
type Workspace = { view: RefObject<ViewportHandle | null>; quality: StepQuality; preview(state: PreviewState): void; meshes(rows: MeshInfo[]): void; selection(value: Selection | null): void };
export function PinnedComparison({ before, after, options, appearance, shown, workspace }: { before: Side; after: Side; options: ViewOptions; appearance: { background: string; dark: boolean }; shown?: (error?: string) => void; workspace?: Workspace }) {
  const left = useRef<ViewportHandle>(null), local = useRef<ViewportHandle>(null), right = workspace?.view ?? local, ready = useRef(new Set<string>());
  const meshes = useRef<Record<Version, MeshInfo[]>>({ before: [], after: [] });
  const plates = useRef<Record<Version, Plate>>({ before: undefined, after: undefined });
  const [moving, setMoving] = useState(false), timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const moved = () => {
    setMoving(true);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMoving(false), 120);
  };
  const faceOptions = useMemo<ViewOptions>(() => ({ ...options, mode: 'face' }), [options]);
  const [diff, setDiff] = useState<Difference | null>(), [visible, setVisible] = useState(true);
  const [picked, setPicked] = useState<{ side: Version; mesh: number; face: number }>();
  const select = (side: Version, value: Selection | null) => {
    const face = pickedFace(meshes.current[side], value);
    if (face) (side === 'before' ? right : left).current?.select(null);
    setPicked(old => face ? { side, ...face } : old?.side === side ? undefined : old);
  };
  useEffect(() => {
    if (!diff) return;
    for (const side of sides) {
      const engine = (side === 'before' ? left : right).current?.engine();
      engine?.mark(visible ? diff[side].map(row => ({
        mesh: row.mesh, face: row.face, color: plates.current[side]?.ring.some(h => h.face === row) ? patternColor : changeColor,
      })) : []);
    }
  }, [diff, visible, picked]);
  const loaded = (side: string) => {
    ready.current.add(side);
    const a = left.current?.engine(), b = right.current?.engine();
    if (ready.current.size < 2 || !a || !b) return;
    a.onMove = () => { b.look(a); moved(); }; b.onMove = () => { a.look(b); moved(); };
    const large = Math.hypot(...a.size()!) > Math.hypot(...b.size()!) ? a : b;
    large.fit();
    const pose = large.stance();
    if (pose && !workspace) large.fit({ ...pose, zoom: pose.zoom * 0.81 });
    (large === a ? b : a).look(large);
    const meshes = [a.faceMeshes(), b.faceMeshes()] as const;
    if (meshes[0] && meshes[1]) {
      const tolerance = Math.max(modelTolerance(meshes[0]), modelTolerance(meshes[1])), old = readFaces(meshes[0], tolerance), next = readFaces(meshes[1], tolerance);
      plates.current = { before: plate(old), after: plate(next) };
      setDiff({ before: changedFaces(old, next, tolerance), after: changedFaces(next, old, tolerance) });
    } else setDiff(null);
    shown?.();
  };
  const current = picked && diff?.[picked.side].find(row => sameFace(row, picked));
  const cycle = (side: Version) => {
    const rows = diff![side], i = picked?.side === side ? rows.findIndex(row => sameFace(row, picked)) : -1;
    const next = rows[(i + 1) % rows.length];
    setVisible(true);
    const viewport = (side === 'before' ? left : right).current;
    viewport?.selectFace(meshes.current[side][next.mesh].id, next.face);
  };
  return <div className="viewports compare">{([['before', before, left], ['after', after, right]] as const).map(([side, model, ref]) =>
    <Viewport key={side} ref={ref} url={model.url} name={model.name} label={model.label} options={workspace ? options : faceOptions} appearance={appearance} quality={workspace?.quality}
      onMeshes={rows => { meshes.current[side] = rows; if (side === 'after') workspace?.meshes(rows); }}
      onSelection={value => { select(side, value); if (side === 'after') workspace?.selection(value); }}
      onPreview={state => {
        if (side === 'after') workspace?.preview(state);
        if (state.status === 'ready') loaded(side);
        else { ready.current.delete(side); setDiff(undefined); if (state.status === 'error') shown?.(state.error || tr('版本预览失败', 'Version preview failed')); }
      }}>{diff && visible && <Guides moving={moving} view={ref} model={plates.current[side]} other={plates.current[side === 'before' ? 'after' : 'before']}/>}</Viewport>)}
    {diff !== undefined && <div className="face-legend face-diff" aria-label={tr('版本曲面差异', 'Surface differences between versions')}>
      {diff ? <>{sides.map(side => <button key={side} title={tr('依次选择该版本特有的曲面，不代表材料体积变化', 'Select the surfaces unique to this version one by one; this does not indicate a change in material volume')} disabled={!diff[side].length}
        aria-pressed={picked?.side === side && !!current} onClick={() => cycle(side)}>
        <i style={{background:changeColor}}/>{diff[side].some(f => plates.current[side]?.ring.some(h => h.face === f)) && <i style={{background:patternColor}}/>}
        {tr(`${side === 'before' ? '旧版' : '新版'}变化面 ${diff[side].length}`, `${side === 'before' ? 'Previous' : 'New'} version · changed faces ${diff[side].length}`)}</button>)}
        <button aria-pressed={visible} onClick={() => setVisible(!visible)}>{visible ? tr('隐藏着色', 'Hide shading') : tr('显示着色', 'Show shading')}</button>
        {picked && <output className="face-key"><i style={{ background: pickedColor }}/>{picked.side === 'before' ? before.label : after.label} · #{picked.face} · {current ? surfaceLegend[current.surface.kind].label : tr('未检出曲面变化', 'No surface change detected')}</output>}
      </> : <output>{tr('缺少 STEP 面数据，无法比较曲面', 'No STEP face data; surfaces cannot be compared')}</output>}
    </div>}
  </div>;
}
