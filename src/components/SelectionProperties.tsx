import { useEffect, useState } from 'react';
import { ListTree, MessageSquarePlus, MoreHorizontal, X } from 'lucide-react';
import type { Selection } from '../scene/renderer';
import { regionLabel } from '../scene/feature-regions';
import { StageRows } from './Stage';
import { Popover } from './Popover';
import { tr } from '../../shared/i18n';

/** The picked part or face beside the model. `quote` adds it to the conversation draft. */
export function SelectionProperties({ selection, selectFace, pinSlot, reveal, quote, close }: { selection: Selection; selectFace: (id: string, face: number) => boolean; pinSlot(el: HTMLDivElement | null): void; reveal(): void; quote?: () => void; close: () => void }) {
  const [face, setFace] = useState(0);
  const [message, setMessage] = useState('');
  useEffect(() => { setFace(selection.cadFace?.index ?? 0); setMessage(''); }, [selection.meshId, selection.cadFace?.index]);
  const hint = selection.cadFace?.hint;
  const context = selection.regionContext, group = context?.groupCount === 1 ? context.groups[0] : undefined;
  const radius = hint?.radiusMm ?? (group?.selected === 1 ? group.faces[0]?.radiusMm : undefined);
  const kind = selection.cadFace ? tr(`面 ${selection.cadFace.index}`, `Face ${selection.cadFace.index}`) : selection.triangle !== undefined ? tr(`三角面 ${selection.triangle}`, `Triangle ${selection.triangle}`) : tr('部件', 'Part');
  return <div className="stage-pill selection-actions" role="group" aria-label={tr('当前选择', 'Current selection')}>
      <button className="text-button locate-tree" title={hint?.source ? tr(`${hint.source}:${hint.line} · 核对源码尺寸`, `${hint.source}:${hint.line} · check the dimension in source`) : tr('在工作树中定位 ', 'Locate in the feature tree: ') + selection.name} onClick={reveal}>
        <ListTree/><span>{group ? regionLabel(group.region) : selection.name}</span>{selection.triangle !== undefined ? <b>{kind}</b> : group && <b>{tr(`${group.selected} 面`, `${group.selected} ${group.selected === 1 ? 'face' : 'faces'}`)}</b>}{radius != null && <b title={tr('根据预览网格估算', 'Estimated from the preview mesh')}>R ≈ {radius} mm</b>}
      </button>
      {selection.cadFace && <div ref={pinSlot}/>}
      {quote && <button className="text-button quote-pick" title={tr('引用到对话', 'Quote in chat')} aria-label={tr('引用到对话', 'Quote in chat')} onClick={quote}><MessageSquarePlus/><span>{tr('引用到对话', 'Quote in chat')}</span></button>}
    <Popover label={tr('选择详情与面号定位', 'Selection details and face lookup')} icon={<MoreHorizontal/>} kind="dialog" width={292}>
    <div className="pick-detail">
    {context?.groups.map((g,i) => <div key={i}>
      <strong>{regionLabel(g.region)} · {g.selected} / {g.total}{tr(' 面', ' faces')}</strong>
      {g.source && <p>{g.source}:{g.line}</p>}
      {g.parameters.length > 0 && <StageRows rows={g.parameters.map(p => [p.label, `${p.value} ${p.unit ?? ''}${p.otherUses ? tr(' · 共享', ' · shared') : ''}`])}/>}
      {g.parameters.length > 0 && g.selected < g.total && <p>{tr('仅选中部分面，修改特征参数可能影响其余面。', 'Only some faces are selected; changing feature parameters may affect the others.')}</p>}
    </div>)}
    <StageRows rows={[
      [`${tr('包围盒', 'Bounding box')}${selection.units ? ` · ${selection.units}` : ''}`, selection.bounds.map(n => Number(n.toPrecision(4)).toString()).join(' × ')],
      ...(selection.faceCount === undefined ? [[tr('三角面', 'Triangles'), Math.round(selection.triangles).toLocaleString()] as const] : []),
    ]}/>
    {selection.faceCount !== undefined && <label className="stage-face" title={tr(`共 ${selection.faceCount} 个面，从 0 开始；仅对应本文件此次导入的面`, `${selection.faceCount} faces, numbered from 0; valid only for this import of this file`)}>{tr('按编号选面', 'Select face by number')}
      <input type="number" aria-label={tr('STEP 面编号', 'STEP face number')} min="0" max={selection.faceCount - 1} value={face} onChange={e => {
        const next = Number(e.target.value); setFace(next);
        setMessage(Number.isSafeInteger(next) && next >= 0 && next < selection.faceCount! && selectFace(selection.meshId, next) ? '' : tr('此编号没有可显示的面', 'No displayable face has this number'));
      }}/><small>0–{selection.faceCount - 1}</small></label>}
    {message && <p role="alert">{message}</p>}
    </div></Popover>
    <button className="icon-button" aria-label={tr('取消选择', 'Clear selection')} title={tr('取消选择，保留标记', 'Clear selection and keep marks')} onClick={close}><X/></button>
  </div>;
}
