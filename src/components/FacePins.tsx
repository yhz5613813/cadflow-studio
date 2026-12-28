import { useContext, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { MapPin, X } from 'lucide-react';
import { StageContext } from './Stage';
import { Popover } from './Popover';
import { tr } from '../../shared/i18n';

type Pin = { id?: string; number: number; mesh: number; face: number; triangle: number; instance?: string };
export type PinLink = { ensure(): string | undefined };

export function unlinkPin(viewKey: string, id: string) {
  const prefix = JSON.stringify(['face-pins', viewKey]).slice(0, -1) + ',';
  for (const key of Object.keys(sessionStorage)) {
    if (!key.startsWith(prefix)) continue;
    const pins: Pin[] = JSON.parse(sessionStorage.getItem(key)!);
    if (!pins.some(p => p.id === id)) continue;
    sessionStorage.setItem(key, JSON.stringify(pins.filter(p => p.id !== id)));
    window.dispatchEvent(new CustomEvent('cad-pins-changed', { detail: key }));
    break;
  }
}

/** Face and triangle numbers are local to one file and import profile. */
export function FacePins({ storage, slot, previous, link }: { storage: string; slot: HTMLElement | null; previous?: string; link: Ref<PinLink> }) {
  const { meshes = [], selection, layer, view } = useContext(StageContext);
  const instances = useMemo(() => {
    const counts = new Map<string, number>();
    return meshes.map(m => {
      if (!m.componentId) return;
      const index = counts.get(m.componentId) ?? 0;
      counts.set(m.componentId, index + 1);
      return JSON.stringify([m.componentId, m.stepHash, index]);
    });
  }, [meshes]);
  const [saved, setPins] = useState<Pin[]>(() => {
    const current = sessionStorage.getItem(storage);
    if (current || !previous) return JSON.parse(current ?? '[]');
    const prior: Pin[] = JSON.parse(sessionStorage.getItem(previous) ?? '[]');
    return prior.map(p => ({ ...p, instance: instances[p.mesh] }));
  });
  useLayoutEffect(() => { sessionStorage.setItem(storage, JSON.stringify(saved)); }, [storage, saved]);
  useLayoutEffect(() => {
    const refresh = (event: Event) => {
      if ((event as CustomEvent).detail === storage) setPins(JSON.parse(sessionStorage.getItem(storage)!));
    };
    window.addEventListener('cad-pins-changed', refresh);
    return () => window.removeEventListener('cad-pins-changed', refresh);
  }, [storage]);
  const pins = useMemo(() => saved.map(p => p.instance ? { ...p, mesh: instances.indexOf(p.instance) } : p).filter(p => p.mesh >= 0), [instances, saved]);
  const overlay = useRef<HTMLDivElement>(null);
  const mesh = meshes.findIndex(m => m.id === selection?.meshId), face = selection?.cadFace;
  const current = pins.find(p => p.mesh === mesh && p.face === face?.index);
  function add() {
    if (current?.id) return current.id;
    const id = crypto.randomUUID();
    if (current) {
      setPins(saved.map(p => p.number === current.number ? { ...p, id } : p));
      return id;
    }
    const engine = view.current?.engine();
    if (!engine || !face || mesh < 0) return;
    const triangle = selection?.point ? selection.triangle! : engine.visibleTriangle(mesh, face.index) ?? face.firstTriangle;
    setPins([...saved, { id, number: (saved.at(-1)?.number ?? 0) + 1, mesh, instance: instances[mesh], face: face.index, triangle }]);
    return id;
  }
  useImperativeHandle(link, () => ({ ensure: add }));
  useLayoutEffect(() => {
    const engine = view.current?.engine();
    if (!engine || !layer || !pins.length) return;
    const project = (checkDepth: boolean) => pins.forEach((p, i) => {
      const el = overlay.current?.children[i] as HTMLElement | undefined;
      if (!el) return;
      const point = engine.pinPosition(meshes[p.mesh]?.id, p.face, p.triangle, checkDepth);
      el.hidden = !point;
      if (point) {
        if ('occluded' in point) {
          el.toggleAttribute('data-occluded', Boolean(point.occluded));
          el.title = tr('面 ', 'Face ') + p.face + (point.occluded ? tr(' · 当前视角被遮挡', ' · hidden from this view') : '');
        }
        el.style.left = point.x * 100 + '%';
        el.style.top = point.y * 100 + '%';
      }
    });
    // Raycast once at rest, not for every frame during orbit or zoom.
    let settled: ReturnType<typeof setTimeout>;
    engine.onProjectPins = () => {
      project(false);
      clearTimeout(settled);
      settled = setTimeout(() => project(true), 100);
    };
    project(true);
    return () => { clearTimeout(settled); engine.onProjectPins = undefined; };
  }, [pins, layer, meshes, view]);
  const locate = (p: Pin) => view.current?.selectFace(meshes[p.mesh].id, p.face);
  if (!pins.length && !face) return null;
  const remove = (p: Pin) => setPins(saved.filter(v => v.number !== p.number));
  return <>
    {face && slot && createPortal(<button className="text-button pin-face" aria-pressed={!!current}
      aria-label={current ? tr('移除标记 ', 'Remove mark ') + current.number : tr('标记此面', 'Mark this face')}
      title={current ? tr('再次点击移除标记', 'Click again to remove the mark') : tr('在模型上标记此面', 'Mark this face on the model')} onClick={() => current ? remove(current) : add()}>
      <MapPin/><span>{current ? <>{tr('已标记 #', 'Marked #')}{current.number}<X/></> : tr('标记此面', 'Mark this face')}</span></button>, slot)}
    {pins.length > 0 && <Popover label={tr('我的标记 · ', 'My marks · ') + pins.length} icon={<MapPin/>} kind="dialog" width={260} className="tool-button"><div className="face-pins">
    <button className="text-button" onClick={() => setPins([])}>{tr('清除当前文件所有标记', 'Clear all marks in this file')}</button>
    {pins.map(p => <span key={p.number} data-current={p === current || undefined}>
      <button disabled={!meshes[p.mesh]?.visible} onClick={() => locate(p)}>#{p.number} · {meshes[p.mesh]?.componentId && meshes[p.mesh].group + ' · '}{tr('面 ', 'Face ')}{p.face}</button>
      <button aria-label={tr('移除标记 ', 'Remove mark ') + p.number} onClick={() => remove(p)}><X size={13}/></button>
    </span>)}
    </div></Popover>}
    {layer && createPortal(<div ref={overlay} className="pin-overlay">{pins.map(p =>
      <button key={p.number} aria-label={tr('定位标记 ', 'Locate mark ') + p.number} onClick={() => locate(p)}>{p.number}</button>
    )}</div>, layer)}
  </>;
}
