import { useEffect, useRef, useState } from 'react';
import { Check, Columns2, Download, LoaderCircle, Plus, RefreshCw, RotateCcw } from 'lucide-react';
import type { Revision, RevisionComparison, RevisionDesignDiff, RevisionFileDiff, RevisionParameterValue } from '../../shared/types';
import { api } from '../api';
import { Dialog } from './Dialogs';
import { tr } from '../../shared/i18n';
import { parameterLabel } from './parameter-label';

const bytes = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;
const kind = (value: string) => ({ manual: tr('手动', 'Manual'), 'before-save': tr('保存前', 'Before save'), 'after-save': tr('保存后', 'After save'), 'before-agent': tr('Agent 前', 'Before agent'), 'after-agent': tr('Agent 后', 'After agent'), 'before-import': tr('导入前', 'Before import'), 'after-import': tr('导入后', 'After import'), 'before-restore': tr('恢复前', 'Before restore'), 'after-restore': tr('已恢复', 'Restored') } as Record<string, string>)[value];
function DiffText({ value, other, side }: { value: string | null; other: string | null; side: 'before' | 'after' }) {
  if (value === null) return <div className="small-empty">{tr('此版本无此文件', 'This file is not in this version')}</div>;
  const lines = value.split('\n'), opposite = (other ?? '').split('\n');
  let first = 0, suffix = 0;
  while (first < Math.min(lines.length, opposite.length) && lines[first] === opposite[first]) first++;
  while (suffix < Math.min(lines.length, opposite.length) - first && lines[lines.length - suffix - 1] === opposite[opposite.length - suffix - 1]) suffix++;
  return <pre className="revision-code">{lines.map((line, index) => <span key={index} className={index >= first && index < lines.length - suffix ? `changed ${side}` : ''}><i>{index + 1}</i>{line || ' '}</span>)}</pre>;
}
function parameterValue(p?: RevisionParameterValue) {
  if (!p) return '—';
  return p.unit && p.unit !== 'unitless' ? String(p.value) + ' ' + p.unit : String(p.value);
}

function DesignChanges({ change }: { change: RevisionDesignDiff }) {
  const {source, published, parameters, features} = change;
  const status = { added: tr('新增', 'Added'), removed: tr('删除', 'Removed'), modified: tr('修改', 'Modified'), affected: tr('受影响', 'Affected'), renamed: tr('重命名', 'Renamed') };
  return <section className="revision-design">
    <h3>{published ? tr('发布版本对比', 'Published revisions') : tr('工作区参数', 'Workspace parameters')} · {source}</h3>
    {published && <small title={published.before + ' → ' + published.after}>{published.before.slice(0, 8)} → {published.after.slice(0, 8)}</small>}
    {!!parameters.length && <table>
      <thead><tr><th>{tr('参数', 'Parameter')}</th><th>{tr('所选版本', 'Selected version')}</th><th>{published ? tr('最新发布', 'Latest release') : tr('当前工作区', 'Workspace')}</th></tr></thead>
      <tbody>{parameters.map(({name, before, after}) => {
        const old = before && parameterLabel({name, label: before.label ?? name});
        const current = after && parameterLabel({name, label: after.label ?? name});
        const label = old && current && old !== current ? old + ' → ' + current : current ?? old;
        return <tr key={name}><th scope="row">{label}{label !== name && <code>{name}</code>}</th><td>{parameterValue(before)}</td><td>{parameterValue(after)}</td></tr>;
      })}</tbody>
    </table>}
    {!!features.length && <details open={features.length <= 8}>
      <summary>{published ? tr('特征变化与影响', 'Feature changes and impact') : tr('所选版本中依赖这些参数的特征', 'Dependent features in the selected version')} ({features.length})</summary>
      <ul>{features.map(feature => <li key={feature.id}>
        <span>{status[feature.status]}</span>
        <span title={feature.id}>{feature.previousLabel && feature.previousLabel + ' → '}{feature.label} <code>{feature.op}</code></span>
      </li>)}</ul>
    </details>}
  </section>;
}

export function HistoryDialog({ projectId, busy, close, restored, preview }: { projectId: string; busy: boolean; close: () => void; restored: () => Promise<void>; preview: (revision: Revision, file: { path: string; size: number }) => void }) {
  const [revisions, setRevisions] = useState<Revision[]>([]), [listed, setListed] = useState(false), [selected, setSelected] = useState(''), [label, setLabel] = useState('');
  const [comparison, setComparison] = useState<RevisionComparison | null>(null), [diff, setDiff] = useState<RevisionFileDiff | null>(null), [file, setFile] = useState('');
  const [loading, setLoading] = useState(false), [working, setWorking] = useState(false), [confirm, setConfirm] = useState(false), [error, setError] = useState(''), [success, setSuccess] = useState(''), [refresh, setRefresh] = useState(0);
  const requestNumber = useRef(0);
  useEffect(() => { let live = true; void api.history(projectId).then(items => { if (live) { setRevisions(items); setListed(true); setSelected(old => old || items[0]?.id || ''); } }).catch(e => { if (live) setError(e.message); }); return () => { live = false; }; }, [projectId, refresh]);
  useEffect(() => {
    if (!selected) return;
    let live = true; setLoading(true); setComparison(null); setFile(''); setDiff(null); setConfirm(false); setError(''); requestNumber.current++;
    void api.compareRevision(projectId, selected).then(value => { if (live) setComparison(value); }).catch(e => { if (live) setError(e.message); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [projectId, selected, refresh]);
  const inspect = async (relative: string) => {
    const request = ++requestNumber.current; setFile(relative); setDiff(null); setError('');
    try { const value = await api.revisionDiff(projectId, selected, relative); if (request === requestNumber.current) setDiff(value); }
    catch (e) { if (request === requestNumber.current) setError((e as Error).message); }
  };
  const save = async () => {
    setWorking(true); setError(''); setSuccess('');
    try { const revision = await api.checkpoint(projectId, label || '手动保存版本'); setSelected(revision.id); setLabel(''); setRefresh(n => n + 1); setSuccess(tr('版本已保存', 'Version saved')); }
    catch (e) { setError((e as Error).message); } finally { setWorking(false); }
  };
  const restore = async () => {
    if (!comparison) return;
    setWorking(true); setError(''); setSuccess('');
    try { await api.restoreRevision(projectId, selected, comparison.fingerprint); await restored(); setRefresh(n => n + 1); setSuccess(tr('已恢复项目文件。恢复前的成果也保留在历史中。', 'Project files restored. The work from before the restore is kept in history too.')); setConfirm(false); }
    catch (e) { setError((e as Error).message); setConfirm(false); } finally { setWorking(false); }
  };
  return <Dialog title={tr('项目历史', 'Project history')} subtitle={tr('比较源码和模型，随时回到一个已保存的版本。', 'Compare source and models, and return to any saved version.')} className="history-modal" close={() => { if (!working) close(); }}>
    <form className="history-save" onSubmit={e => { e.preventDefault(); void save(); }}><input aria-label={tr('版本说明', 'Version note')} placeholder={tr('例如：调整相机孔径前', 'e.g. Before resizing the camera hole')} maxLength={160} value={label} onChange={e => setLabel(e.target.value)}/><button className="button primary" disabled={busy || working}><Plus size={14}/>{tr('保存当前版本', 'Save current version')}</button><button type="button" className="icon-button" aria-label={tr('刷新历史', 'Refresh history')} title={tr('刷新历史', 'Refresh history')} disabled={working} onClick={() => setRefresh(n => n + 1)}><RefreshCw size={15}/></button></form>
    {busy && <p className="hint">{tr('Agent 正在运行，完成后会自动保存版本。停止任务后可以恢复。', 'The agent is running and saves a version when it finishes. Stop the task to restore.')}</p>}
    <div className="history-layout"><nav className="revision-list" aria-label={tr('已保存版本', 'Saved versions')}>{!revisions.length && !error && <div className="small-empty">{listed ? tr('还没有版本。保存当前成果作为起点。', 'No versions yet. Save the current work as a starting point.') : <><LoaderCircle className="spin" size={16}/>{tr('正在读取版本…', 'Reading versions…')}</>}</div>}{revisions.map(revision => <button key={revision.id} disabled={working} className={selected === revision.id ? 'active' : ''} onClick={() => setSelected(revision.id)}><span className="revision-kind">{kind(revision.kind)}</span><strong>{revision.label}</strong><small>{new Date(revision.createdAt).toLocaleString()} · {tr(`${revision.files} 个文件`, `${revision.files} files`)} · {bytes(revision.bytes)}</small></button>)}</nav>
      <div className="revision-detail">{loading && <div className="small-empty"><LoaderCircle className="spin" size={16}/>{tr('正在比较项目文件…', 'Comparing project files…')}</div>}{comparison && <>
        <div className="revision-summary"><div><strong>{comparison.revision.label}</strong><p>{tr(`相对此版本，当前项目有 ${comparison.changes.length} 个文件变化`, `${comparison.changes.length} files in the current project differ from this version`)}</p></div><button className="button" disabled={busy || working || !comparison.changes.length} onClick={() => setConfirm(!confirm)}><RotateCcw size={14}/>{tr('恢复此版本', 'Restore this version')}</button></div>
        {confirm && <div className="restore-review"><p>{tr('将恢复该版本的源码和模型，并撤回此后新增的项目文件。当前成果会先保存为「恢复前」版本，对话记录保留。', 'Restores this version\'s source and models and removes project files added since. The current work is first saved as a "Before restore" version; the chat history is kept.')}</p><button className="button primary" disabled={working || busy} onClick={() => void restore()}>{working ? <LoaderCircle className="spin" size={14}/> : <Check size={14}/>}{tr('备份当前成果并恢复', 'Back up current work and restore')}</button><button className="text-button" disabled={working} onClick={() => setConfirm(false)}>{tr('取消', 'Cancel')}</button></div>}
        {!!comparison.models.length && <details className="revision-models"><summary><Columns2 size={14}/>{tr(`查看此版本的模型（${comparison.models.length}）`, `Models in this version (${comparison.models.length})`)}</summary>{comparison.models.map(model => <div key={model.path}><span title={model.path}>{model.path.split('/').pop()}</span><button className="text-button" disabled={working} onClick={() => preview(comparison.revision, model)}>{tr('设为对比参考', 'Use as comparison reference')}</button><a className="icon-button" aria-label={tr(`下载历史 ${model.path}`, `Download historical ${model.path}`)} download={model.path.split('/').pop()} href={api.revisionFileUrl(projectId, selected, model.path)}><Download size={14}/></a></div>)}</details>}
        {comparison.design?.map(change => <DesignChanges key={change.published?.after ?? change.source} change={change}/>)}
        <div className="revision-changes">{comparison.changes.map(change => <button key={change.path} disabled={working} className={file === change.path ? 'active' : ''} onClick={() => void inspect(change.path)}><span className={`change-status ${change.status}`}>{change.status === 'added' ? tr('新增', 'Added') : change.status === 'deleted' ? tr('删除', 'Deleted') : tr('修改', 'Modified')}</span><span>{change.path}</span><small>{bytes(change.beforeSize)} → {bytes(change.afterSize)}</small></button>)}{!comparison.changes.length && <div className="small-empty"><Check size={16}/>{tr('项目文件与此版本一致', 'Project files match this version')}</div>}</div>
        {file && !diff && !error && <div className="small-empty">{tr('正在读取文件差异…', 'Reading file diff…')}</div>}{diff && <div className="revision-diff"><h3>{diff.path}</h3>{diff.binary || diff.truncated ? <p className="hint">{diff.binary ? tr('二进制文件：可下载历史文件，或将历史模型设为对比参考。', 'Binary file: download the historical file, or use the historical model as a comparison reference.') : tr('文件较大，请下载历史文件对比。', 'The file is large; download the historical file to compare.')}</p> : <div className="revision-diff-columns"><div><h4>{tr('保存的版本', 'Saved version')}</h4><DiffText value={diff.before} other={diff.after} side="before"/></div><div><h4>{tr('当前项目', 'Current project')}</h4><DiffText value={diff.after} other={diff.before} side="after"/></div></div>}</div>}
      </>}</div></div>
    {error && <p className="form-error" role="alert">{error}</p>}{success && <p className="history-success" role="status"><Check size={14}/>{success}</p>}
    <p className="history-footnote">{tr('自动记录保存、导入和 Agent 修改。历史包含源码、模型和产物；隐藏文件、虚拟环境和依赖目录不参与恢复。', 'Saves, imports and agent edits are recorded automatically. History covers source, models and outputs; hidden files, virtual environments and dependency folders are not restored.')}</p>
  </Dialog>;
}
