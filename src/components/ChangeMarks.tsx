import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Ruler, Shapes } from 'lucide-react';
import type { ParameterEdit } from '../../shared/source-parameters';
import { parameterLabel } from './parameter-label';
import { changedFaces, facesOfEdit, facesToEdit, modelTolerance, readFaces, type Face } from '../scene/changes';
import { coveredArea } from '../scene/free-area';
import { useMorph, useMorphing } from '../scene/morph';
import { placeCard, type Area } from '../scene/place-card';
import type { CadRenderer, MeshInfo } from '../scene/renderer';
import { editValue } from './ChangePill';
import { StageContext, StageRows, type Tone } from './Stage';
import { pickedFace, sameFace } from './face-feedback';
import { tr } from '../../shared/i18n';

const shorten = (value: number) => String(Number(value.toPrecision(6)));
const sizeText = (size: number[]) => size.map(v => shorten(Number(v.toFixed(1)))).join(' × ') + ' mm';
const most = 4, hold = 3600;

/** The temporary card; `at` is the place it belongs to, as canvas fractions. */
type Shown = { phase: 'rebuilding' | 'changed'; edits: ParameterEdit[]; targets: Face[]; at?: { x: number; y: number }; shape?: { faces: number; after: string } };
const editColor = (edits: ParameterEdit[]) => edits.some(edit => outside(edit, edit.to)) ? '#bd522e' : '#d87942';
const outside = ({ min, max }: ParameterEdit, value: number) => min !== undefined && value < min ? min - value : max !== undefined && value > max ? value - max : 0;

/** One row per value, counting with the model; the allowed range when there is a single value, and what exceeds it. */
function Values({ edits, applied }: { edits: ParameterEdit[]; applied: boolean }) {
  const morph = useMorph(), only = edits.length === 1 ? edits[0] : undefined;
  return <StageRows rows={edits.slice(0, most).flatMap((edit): [string, string, Tone?][] => {
    const unit = edit.unit ? ` ${edit.unit}` : '', now = applied && morph !== null ? editValue(edit, morph) : { value: edit.to, text: shorten(edit.to) }, over = outside(edit, now.value);
    const range = edit.min !== undefined && edit.max !== undefined ? `${edit.min} – ${edit.max}` : edit.min !== undefined ? `≥ ${edit.min}` : edit.max !== undefined ? `≤ ${edit.max}` : '';
    return [[only ? tr('修改', 'Change') : parameterLabel(edit), `${edit.from === undefined ? '' : shorten(edit.from) + ' → '}${now.text}${unit}`, over ? 'fail' : undefined],
      ...(range && (only || over) ? [[tr('允许范围', 'Allowed range'), range + unit] as [string, string]] : []), ...(over ? [[tr('超出', 'Over by'), shorten(over) + unit, 'fail'] as [string, string, Tone]] : [])];
  })}/>;
}

/**
 * Shows on the model what a rebuild changes: the affected faces and the volume they move through are tinted, the rest
 * fades, and one card beside them counts the values. `edits` are the values being applied, `live` says that the
 * build still runs; the geometry itself decides what changed once the new version is on screen.
 */
export function ChangeMarks({ edits, live, meshes, enabled }: { edits?: ParameterEdit[]; live: boolean; meshes: MeshInfo[]; enabled: boolean }) {
  const { view, layer, selection } = useContext(StageContext), morphing = useMorphing();
  const cursor = useRef(-1);
  const [shown, setShown] = useState<Shown | null>(null), [leaving, setLeaving] = useState(false);
  const pending = useRef<ParameterEdit[]>([]), seen = useRef<CadRenderer['replaced']>(undefined);
  const root = useRef<HTMLDivElement>(null);
  if (edits?.length) pending.current = edits;
  const show = (next: Shown) => { cursor.current = -1; setLeaving(false); setShown(next); };
  const dismiss = () => { view.current?.engine()?.mark([]); setLeaving(true); };

  const running = live && edits?.length ? edits.map(edit => `${edit.name}=${edit.to}`).join() : '', ready = meshes.length > 0;
  useEffect(() => {
    const engine = view.current?.engine(), rows = enabled && running && ready ? engine?.faceMeshes() : null;
    if (!engine || !enabled || !running || !ready) return;
    const tolerance = rows ? modelTolerance(rows) : 0, faces = rows ? readFaces(rows, tolerance) : [];
    const found = [...new Set(pending.current.flatMap(edit => facesToEdit(edit, faces, tolerance)))];
    engine.mark(found.map(({ mesh, face }) => ({ mesh, face, color: editColor(pending.current), opacity: 0.75 })));
    show({ phase: 'rebuilding', edits: pending.current, targets: found, at: anchor(engine, found) });
  }, [running, ready, enabled]);

  useEffect(() => {
    const engine = view.current?.engine(), change = engine?.replaced;
    if (!engine || !change || change === seen.current) return;
    seen.current = change;
    const known = pending.current; pending.current = [];
    if (!enabled) return;
    const tolerance = Math.max(modelTolerance(change.before), modelTolerance(change.after));
    const before = readFaces(change.before, tolerance), after = readFaces(change.after, tolerance);
    const fresh = changedFaces(after, before, tolerance), gone = changedFaces(before, after, tolerance);
    if (!fresh.length && !gone.length) { dismiss(); return; }
    const named = new Set(known.flatMap(edit => facesOfEdit(edit, fresh, after, before, tolerance)));
    if (known.some(edit => /孔数|hole_count/i.test(edit.label + ' ' + edit.name))) {
      for (const face of fresh) if (face.surface.kind === 'cylinder') named.add(face);
    }
    const changed = named.size ? [...named] : fresh;
    engine.mark(changed.map(row => ({ mesh: row.mesh, face: row.face, color: editColor(known), opacity: 0.86, swept: true })), true);
    show({ phase: 'changed', edits: known, targets: named.size ? [...named] : fresh, at: anchor(engine, named.size ? [...named] : fresh), shape: { faces: Math.max(fresh.length, gone.length), after: extent(after) } });
  }, [meshes]);

  // A build that ended without a new model leaves nothing to show.
  useEffect(() => {
    if (edits || shown?.phase !== 'rebuilding') return;
    const timer = setTimeout(dismiss, 800); return () => clearTimeout(timer);
  }, [!edits, shown?.phase]);
  useEffect(() => {
    if (shown?.phase !== 'changed' || morphing || leaving) return;
    const timer = setTimeout(dismiss, hold); return () => clearTimeout(timer);
  }, [shown, morphing, leaving]);
  useEffect(() => { if (!leaving) return; const timer = setTimeout(() => { setShown(null); setLeaving(false); }, 240); return () => clearTimeout(timer); }, [leaving]);
  useEffect(() => { if (!enabled && shown) dismiss(); }, [enabled]);

  const lines = shown && (shown.edits.length || 1);
  useLayoutEffect(() => {
    const engine = view.current?.engine(), box = root.current, stage = box?.closest<HTMLElement>('.studio-stage');
    if (!engine || !box || !stage || !shown) return;
    const card = box.firstElementChild as HTMLElement;
    const place = () => {
      const origin = box.getBoundingClientRect(), { width, height } = origin, { left, right, bottom } = coveredArea(box), extent = engine.extent();
      const area: Area = { left: left + 14, top: 14, right: width - right - 14, bottom: height - Math.max(bottom, 112) - 14 };
      const obstacles = [...stage.querySelectorAll('.stage-side>*,.studio-card,.axis-widget')].map(node => node.getBoundingClientRect()).filter(rect => rect.width && rect.height)
        .map(rect => ({ left: rect.left - origin.left, top: rect.top - origin.top, right: rect.right - origin.left, bottom: rect.bottom - origin.top }));
      const body = { left: extent.left * width, top: extent.top * height, right: extent.right * width, bottom: extent.bottom * height };
      const now: Area = { left: card.offsetLeft, top: card.offsetTop, right: card.offsetLeft + card.offsetWidth, bottom: card.offsetTop + card.offsetHeight };
      const inside = now.left >= area.left && now.top >= area.top && now.right <= area.right && now.bottom <= area.bottom;
      if (card.style.left && inside && ![body, ...obstacles].some(other => now.left < other.right && other.left < now.right && now.top < other.bottom && other.top < now.bottom)) return;
      const { x, y } = placeCard(area, { width: card.offsetWidth, height: card.offsetHeight, at: shown.at && { x: shown.at.x * width, y: shown.at.y * height } }, obstacles, body);
      card.style.left = x + 'px'; card.style.top = y + 'px';
    };
    place();
    // The model moves to the middle of the free area after a panel changed size; the card settles once it has.
    let timer = setTimeout(place, 480);
    const resized = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(place, 480); }); resized.observe(box);
    const panel = stage.querySelector('.studio-card'); if (panel) resized.observe(panel);
    return () => { clearTimeout(timer); resized.disconnect(); };
  }, [lines, shown?.phase, morphing, layer]);

  if (!layer || !shown || !enabled) return null;
  const { edits: values, shape } = shown, done = shown.phase === 'changed' && !morphing, over = values.some(edit => outside(edit, edit.to));
  const [state, tone] = !done ? [tr('正在重建', 'Rebuilding'), 'busy'] : over ? [tr('超出范围', 'Out of range'), 'fail'] : [tr('已更新', 'Updated'), 'pass'];
  const selected = pickedFace(meshes, selection), index = shown.targets.findIndex(face => sameFace(face, selected));
  const cycle = () => {
    cursor.current = ((selection === undefined ? cursor.current : index) + 1) % shown.targets.length;
    const next = shown.targets[cursor.current], id = meshes[next.mesh]?.id;
    if (id) view.current?.selectFace(id, next.face);
  };
  return createPortal(<div ref={root} className="change-marks" data-leaving={leaving || undefined}>
    <section className="stage-card change-card" role="status">
      <header>{values.length ? <Ruler/> : <Shapes/>}<strong>{values.length > 1 ? tr(`${values.length} 项尺寸`, `${values.length} dimensions`) : values[0] ? parameterLabel(values[0]) : tr('形状已修改', 'Shape changed')}</strong><span className="pi-badge" data-tone={tone}>{state}</span></header>
      {values.length ? <Values edits={values} applied={shown.phase === 'changed'}/>
        : shape && <StageRows rows={[[tr('变化的面', 'Changed faces'), tr(`${shape.faces} 个`, `${shape.faces}`)], [tr('外形', 'Envelope'), shape.after]]}/>}
      {shown.targets.length > 0 && <div className="face-legend"><button disabled={!done || leaving} onClick={cycle} title={tr('依次定位受影响的面', 'Locate affected faces one by one')}>
        <i style={{ background: editColor(values) }}/>{done ? tr(`定位变化面 ${index >= 0 ? (index + 1) + ' / ' : ''}${shown.targets.length}`, `Locate changed faces ${index >= 0 ? (index + 1) + ' / ' : ''}${shown.targets.length}`) : tr('预计变化区域', 'Expected change area')}
      </button></div>}
    </section>
  </div>, layer);
}

/** The first of `faces` that can be seen, as canvas fractions. */
function anchor(engine: CadRenderer, faces: Face[]) {
  for (const { mesh, face } of faces) { const spot = engine.spot(mesh, face); if (spot) return spot; }
}
function extent(faces: Face[]) {
  return sizeText([0, 1, 2].map(k => faces.reduce((high, face) => Math.max(high, face.high[k]), -Infinity) - faces.reduce((low, face) => Math.min(low, face.low[k]), Infinity)));
}
