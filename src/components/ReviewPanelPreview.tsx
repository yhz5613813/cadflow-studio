import { useRef, useState } from 'react';
import type { ReviewAnchor, ReviewNote } from '../../shared/types';
import { api } from '../api';
import type { PreviewIdentity } from '../scene/review-selection';
import { faceOptions } from './CadInspectionPanelPreview';
import { sameTarget } from './face-feedback';
import { Viewport, type ViewportHandle } from './Viewport';
import { tr } from '../../shared/i18n';

const priority = { important: '#da5141', normal: '#e89a23', resolved: '#15956c' };
const category = (n: ReviewNote) => n.status === 'resolved' ? 'resolved' : n.priority;

/** Preview only annotations authored against this exact STEP import. */
export function ReviewPreview({ project, file, notes, target, choose }: {
  project: string; file: string; notes: ReviewNote[]; target?: ReviewAnchor | null; choose: (anchor: ReviewAnchor | null) => void;
}) {
  const view = useRef<ViewportHandle>(null), [identity, setIdentity] = useState<PreviewIdentity>();
  const profile = target?.profile ?? notes.find(n => n.anchor.file === file)?.anchor.profile;
  const quality = profile?.endsWith('/fine') ? 'fine' : profile?.endsWith('/draft') ? 'draft' : 'standard';
  const matching = notes.filter(({ anchor: a }) => a.file === file && a.kind === 'step-face' && a.profile === identity?.profile && a.sourceHash === identity.sourceHash);
  return <>
    <div className="face-preview"><Viewport ref={view} name={file} url={api.fileUrl(project, file)} quality={quality} options={faceOptions}
      onPreview={s => setIdentity(s.status === 'ready' ? s.identity : undefined)}
      onSelection={s => { if (s?.review) choose({ ...s.review, file }); }}/></div>
    <div className="face-legend">{(['important', 'normal', 'resolved'] as const).map(kind => {
      const rows = matching.filter(n => category(n) === kind);
      const targets = [...new Map(rows.map(n => [n.anchor.meshKey + '/' + n.anchor.faceIndex, n.anchor])).values()];
      const index = targets.findIndex(a => sameTarget(a, target));
      return <button key={kind} disabled={!rows.length} aria-pressed={index >= 0} onClick={() => {
        const next = targets[(index + 1) % targets.length];
        if (view.current?.locateReview(next).meshId) view.current.engine()?.focusFaces([{ mesh: Number(next.meshKey.slice(5)), face: next.faceIndex! }]);
      }}><i style={{ background: priority[kind] }}/>{{ important: tr('重要', 'Important'), normal: tr('待处理', 'Open'), resolved: tr('已解决', 'Resolved') }[kind]} {rows.length}</button>;
    })}<button onClick={() => { view.current?.select(null); choose(null); }}>{tr('清除选择', 'Clear selection')}</button></div>
    <small>{tr('点状态定位，点模型切换', 'Click a status to locate; click the model to switch')}</small>
  </>;
}
