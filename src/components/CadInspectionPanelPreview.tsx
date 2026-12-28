import { useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { readFaces, type Face } from '../scene/changes';
import type { MeshInfo, Selection, ViewOptions } from '../scene/renderer';
import { Viewport, type ViewportHandle } from './Viewport';
import { pickedColor, pickedFace, sameFace, surfaceLegend } from './face-feedback';
import { tr } from '../../shared/i18n';

export const faceOptions: ViewOptions = { edges: true, grid: false, ortho: false, section: 100, explode: 0, mode: 'face' };
type Kind = Face['surface']['kind'];
const kinds = Object.keys(surfaceLegend) as Kind[];

/** The frozen inspection input owns its own face numbering and camera. */
export function InspectionPreview({ project, path, hash }: { project: string; path: string; hash: string }) {
  const view = useRef<ViewportHandle>(null), meshes = useRef<MeshInfo[]>([]);
  const [faces, setFaces] = useState<Face[]>(), [filter, setFilter] = useState<Kind>();
  const [picked, setPicked] = useState<Face>(), [error, setError] = useState('');
  const groups = useMemo(() => kinds.map(kind => ({ kind, rows: faces?.filter(f => f.surface.kind === kind) ?? [] })), [faces]);
  const select = (selection: Selection | null) => {
    const target = pickedFace(meshes.current, selection), face = faces?.find(f => sameFace(f, target));
    setPicked(face);
    if (filter) setFilter(face?.surface.kind);
  };
  return <section>
    <h4>{tr('曲面分类 · STEP 显示网格', 'Surface classes · STEP display mesh')}</h4>
    <div className="face-legend">
      <button aria-pressed={!filter} onClick={() => { setFilter(undefined); view.current?.select(null); view.current?.fit(); }}>{tr('全部', 'All')} {faces?.length}</button>
      {groups.map(({ kind, rows }) => <button key={kind} aria-pressed={filter === kind} disabled={!rows.length} onClick={() => {
        const i = rows.findIndex(row => sameFace(row, picked)), next = rows[(i + 1) % rows.length];
        setFilter(kind); view.current?.selectFace(meshes.current[next.mesh].id, next.face);
      }}>{surfaceLegend[kind].label} {rows.length}</button>)}
    </div>
    <div className="face-preview"><Viewport ref={view} options={faceOptions} name="source.step" url={api.fileUrl(project, path)}
      onMeshes={rows => { meshes.current = rows; }} onSelection={select} onPreview={state => {
        if (state.status !== 'ready') return;
        if (state.identity?.sourceHash !== 'sha256:' + hash) { setError(tr('模型摘要与检查记录不符，未标记曲面', 'Model hash does not match the inspection record; surfaces not marked')); return; }
        const model = view.current?.engine()?.faceMeshes();
        if (model) setFaces(readFaces(model)); else setError(tr('没有可分类的 STEP 面', 'No STEP faces to classify'));
      }}/></div>
    {picked ? <output className="face-key"><i style={{ background: pickedColor }}/>{meshes.current[picked.mesh].name} · {tr('面', 'Face')} #{picked.face} · {surfaceLegend[picked.surface.kind].label}
      {picked.surface.kind === 'cylinder' && tr(' · 拟合直径 ', ' · Fitted diameter ') + (picked.surface.radius * 2).toFixed(3) + ' mm'}</output>
      : <small>{error || tr('点选模型查看曲面，重复点击分类可逐面查看。分类和拟合值来自显示网格。', 'Click the model to inspect a surface; click a class repeatedly to step through its faces. Classes and fitted values come from the display mesh.')}</small>}
  </section>;
}
