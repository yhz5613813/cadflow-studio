import { useContext, useEffect, useRef, useState } from 'react';
import { StageContext } from './Stage';
import type { Artifact, AssemblyComponent, AssemblyView, Part } from '../../shared/types';
import { api } from '../api';
import { Numeric } from './Numeric';
import { fileLabel } from './FilePanel';
import { Box, ChevronRight, Plus, Pencil, Check, Play, SkipForward } from 'lucide-react';
import { tr } from '../../shared/i18n';

const axes = ['X', 'Y', 'Z'] as const;
const displayCoordinate = (n: number) => Number(n.toFixed(8));
const componentFile = (f: Artifact) => f.category === 'cad' && /\.(step|stp|glb|stl)$/i.test(f.name);

/** Component list of the current part's assembly.json. Every edit is saved at once (PUT with the last etag); `revision` reloads the list after the file changed. */
export function AssemblyPanel({ projectId, parts, revision, ready, active, treeRequest }: { projectId: string; parts: Part[]; revision: number; ready: boolean; active: boolean; treeRequest: number }) {
  const { view: viewport, meshes, selection } = useContext(StageContext);
  const selected = meshes?.find(m => m.id === selection?.meshId)?.componentId;
  const [query, setQuery] = useState(''), [fileQuery, setFileQuery] = useState('');
  const [opened, setOpened] = useState('');
  const [editing, setEditing] = useState('');
  const [expanded, setExpanded] = useState(true);
  const [adding, setAdding] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 2400);
    return () => clearTimeout(timer);
  }, [saved]);
  const [playing, setPlaying] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (treeRequest && selected && !editing && !adding) { setQuery(''); setExpanded(true); }
  }, [treeRequest]);
  useEffect(() => { if (opened !== editing) setEditing(''); }, [opened]);
  useEffect(() => {
    if (!playing && (!treeRequest || editing || adding)) return;
    const item = list.current?.querySelector<HTMLElement>(playing ? '[data-playing]' : '[data-selected]');
    const card = list.current?.closest<HTMLElement>('.studio-card-body');
    if (item && card && card.scrollHeight > card.clientHeight) {
      const bounds = card.getBoundingClientRect(), row = item.getBoundingClientRect();
      if (row.top < bounds.top || row.bottom > bounds.bottom) card.scrollTop += row.top - bounds.top;
    }
  }, [treeRequest, playing, expanded, query]);
  const stop = useRef<(() => void) | undefined>(undefined);
  const play = () => { stop.current = viewport.current?.engine()?.playAssembly(setPlaying); };
  const [view, setView] = useState<AssemblyView | null>(null), [error, setError] = useState(''), [working, setWorking] = useState(false);
  const seen = useRef('');
  const order = view?.components.filter(c => c.visible !== false && !c.missing).map(c => c.id).join('/') ?? '';
  useEffect(() => {
    if (active && ready && order && seen.current !== order) { seen.current = order; play(); }
    return () => stop.current?.();
  }, [active, ready, order]);
  const [addPart, setAddPart] = useState('default'), [candidates, setCandidates] = useState<Artifact[]>([]), [addPath, setAddPath] = useState('');
  useEffect(() => { let live = true; void api.assembly(projectId).then(v => { if (live) setView(v); }, e => { if (live) setError((e as Error).message); }); return () => { live = false; }; }, [projectId, revision]);
  const target = parts.find(p => p.slug === addPart);
  useEffect(() => {
    if (!target) return;
    setCandidates([]); setAddPath(''); setFileQuery('');
    let live = true;
    void api.files(target.id).then(list => { if (!live) return; const models = list.filter(componentFile); setCandidates(models); setAddPath(models[0]?.path ?? ''); }, e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [target?.id]);
  const save = async (components: AssemblyComponent[]) => {
    if (!view) return;
    setWorking(true); setSaved(false); setError('');
    try { setView(await api.saveAssembly(projectId, view.etag, { version: 1, components: components.map(({ id, part, partId, revision, path, name, position, rotation, visible }) => ({ id, part, partId, revision, path, name, position, rotation, visible })) })); setSaved(true); if (components.length > view.components.length) setAdding(false); }
    catch (e) { setError((e as Error).message); setView(await api.assembly(projectId).catch(() => view)); }
    finally { setWorking(false); }
  };
  const components = view?.components ?? [];
  const shown = components.filter(c => [c.name, c.path, c.part, c.id].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const matches = candidates.filter(f => f.path.toLowerCase().includes(fileQuery.trim().toLowerCase()));
  const chosen = matches.find(f => f.path === addPath)?.path ?? matches[0]?.path;
  const change = (id: string, patch: Partial<AssemblyComponent>) => void save(components.map(c => c.id === id ? { ...c, ...patch } : c));
  const add = () => {
    if (!chosen || !target) return;
    const used=new Set(components.flatMap(c=>[c.id,...(c.groupPath ?? [])]).map(id=>id.toLowerCase()));
    let n = components.length + 1; while (used.has(`c${n}`)) n++;
    const same = components.filter(c => c.part === addPart).length;
    const pin = target.partId && target.currentRevision && target.formats?.includes(chosen)
      ? { partId: target.partId, revision: target.currentRevision } : {};
    void save([...components, { id: `c${n}`, part: addPart, ...pin, path: chosen, name: same ? `${target.name} ${same + 1}` : target.name, position: [0, 0, 0], rotation: [0, 0, 0] }]);
  };
  return <div className="assembly-root">
    <div className="assembly-tools">
      {working ? <small role="status">{tr('保存中', 'Saving')}</small> : saved && <small role="status" data-tone="pass"><Check/>{tr('已保存', 'Saved')}</small>}
      {components.filter(c => c.visible !== false && !c.missing).length > 1 && !matchMedia('(prefers-reduced-motion: reduce)').matches &&
        <button className="text-button" aria-label={playing ? tr('跳过', 'Skip') : tr('回放装配', 'Replay assembly')} disabled={!ready} onClick={playing ? () => stop.current?.() : play}>{playing ? <><SkipForward/>{tr('跳过', 'Skip')}</> : <><Play/>{tr('回放', 'Replay')}</>}</button>}
      <button className="text-button" aria-label={tr('添加组件', 'Add component')} aria-expanded={adding || !components.length} onClick={() => { setExpanded(true); setAdding(!adding); }}><Plus/>{tr('添加', 'Add')}</button>
    </div>
    <details className="pi-section" open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary><ChevronRight className="pi-chevron"/><Box/><strong>{tr('装配树', 'Assembly tree')}</strong><small>{components.length}</small></summary>
      <div className="assembly-panel ui-stack">
    {error && <p role="alert" className="form-error">{error}</p>}
    {(components.length > 6 || query) && <input type="search" aria-label={tr('搜索组件', 'Search components')} placeholder={tr('组件名、零件或路径', 'Component name, part or path')} value={query} onChange={e => setQuery(e.target.value)}/>}
    <div className="component-tree" ref={list}>
    {shown.map(c => <details key={c.id} className="pi-item" data-selected={c.id === selected || undefined} data-playing={playing === c.id || undefined} open={opened === c.id}>
      <summary className="pi-row" onClick={e => {
        e.preventDefault();
        setOpened(opened === c.id ? '' : c.id);
      }}><ChevronRight className="pi-chevron"/><span title={c.path}>{c.name || c.path.split('/').pop()}</span><small data-tone={c.missing ? 'fail' : undefined}>{c.missing ? tr('缺失', 'Missing') : c.visible === false ? tr('隐藏', 'Hidden') : !c.revision ? tr('工作区', 'Workspace') : ''}</small></summary>
      {opened === c.id && <div className="ui-stack component-fields">
        {c.groupPath && <small>{tr('所属装配','Parent assembly')} · {c.groupPath.join(' / ')} · {tr('按世界坐标编辑','Edit in world coordinates')}</small>}
        {meshes?.filter(m => m.componentId === c.id && m.visible && m.faceCount).map(m =>
          <details key={m.id}><summary>{m.name} · {m.faceCount}{tr(' 面', ' faces')}</summary>
            <div className="feature-faces">{Array.from({ length: m.faceCount! }, (_, face) =>
              <button key={face} aria-pressed={selection?.meshId === m.id && selection.cadFace?.index === face}
                onClick={() => viewport.current?.selectFace(m.id, face)}>{tr('面 ', 'Face ')}{face}</button>)}</div>
          </details>)}
        <div className="placement-summary">
          {editing === c.id ? <span>{tr('位置与旋转 · 自动保存', 'Position and rotation · saved automatically')}</span> :
            <span title={tr('X / Y / Z · 旋转 ', 'X / Y / Z · rotation ') + c.rotation.map(displayCoordinate).join(', ') + '°'}>{tr('位置 ', 'Position ')}{c.position.map(displayCoordinate).join(' / ')} mm{c.rotation.some(Boolean) ? tr(' · 已旋转', ' · rotated') : ''}</span>}
          <button className="text-button" aria-expanded={editing === c.id} onClick={() => setEditing(editing === c.id ? '' : c.id)}>
            {editing === c.id ? <><Check/>{tr('完成', 'Done')}</> : <><Pencil/>{tr('编辑位置', 'Edit position')}</>}
          </button>
        </div>
        {editing === c.id && <div className="ui-stack transform-inputs">
        {c.revision && parts.find(p => p.partId === c.partId)?.currentRevision && parts.find(p => p.partId === c.partId)?.currentRevision !== c.revision && <span className="ui-chip">{tr('有新版本，仍使用原版本', 'A newer version exists; still using the pinned version')}</span>}
        <div className="assembly-vector">{axes.map((axis, i) => <Numeric key={axis} required label={`${axis}（mm）`} disabled={working} value={c.position[i]} onCommit={v => { if (v !== undefined && v !== c.position[i]) change(c.id, { position: c.position.map((old, j) => j === i ? v : old) as AssemblyComponent['position'] }); }}/>)}</div>
        <div className="assembly-vector">{axes.map((axis, i) => <Numeric key={axis} required label={tr(`绕 ${axis}（°）`, `About ${axis} (°)`)} disabled={working} value={c.rotation[i]} onCommit={v => { if (v !== undefined && v !== c.rotation[i]) change(c.id, { rotation: c.rotation.map((old, j) => j === i ? v : old) as AssemblyComponent['rotation'] }); }}/>)}</div>
        </div>}
        {c.missing && <p className="ui-hint warn">{c.missing}</p>}
        <details className="pi-item component-info"><summary className="pi-row"><ChevronRight className="pi-chevron"/>{tr('来源与管理', 'Source and management')}</summary>
          <p>{c.path} · {c.revision ? tr('固定版本 ', 'Pinned version ') + c.revision.slice(0, 8) : tr('工作区文件', 'Workspace file')}</p>
          <div className="ui-actions"><label className="ui-check"><input type="checkbox" checked={c.visible !== false} disabled={working} onChange={e => change(c.id, { visible: e.target.checked ? undefined : false })}/>{tr('显示', 'Show')}</label><span className="ui-spacer"/><button className="text-button" disabled={working} onClick={() => void save(components.filter(item => item.id !== c.id))}>{tr('移除', 'Remove')}</button></div>
        </details>
      </div>}
    </details>)}
    {query && !shown.length && <p>{tr('没有匹配的组件', 'No matching components')}</p>}
    </div>
    {(adding || !components.length) && <div className="add-component">
      <div className="ui-stack component-fields">
      <label className="ui-field">{tr('零件', 'Part')}<select value={addPart} onChange={e => setAddPart(e.target.value)}>{parts.map(p => <option key={p.slug} value={p.slug}>{p.name}</option>)}</select></label>
      {candidates.length > 6 && <input type="search" aria-label={tr('搜索 CAD 文件', 'Search CAD files')} placeholder={tr('文件名或路径', 'File name or path')} value={fileQuery} onChange={e => setFileQuery(e.target.value)}/>}
      <label className="ui-field">{tr('CAD 文件', 'CAD file')}<select value={chosen ?? ''} disabled={!matches.length} onChange={e => setAddPath(e.target.value)}>{matches.length ? matches.map(f => <option key={f.path} value={f.path} title={f.path}>{fileLabel(f)}</option>) : <option value="">{fileQuery ? tr('没有匹配的文件', 'No matching files') : tr('该零件没有 STEP、GLB 或 STL', 'This part has no STEP, GLB or STL')}</option>}</select></label>
      <div className="ui-actions"><button className="button" disabled={!view || !chosen || working} onClick={add}>{tr('添加到总成', 'Add to assembly')}</button></div>
      </div>
    </div>}
    </div>
    </details>
  </div>;
}
