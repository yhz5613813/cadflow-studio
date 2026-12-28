import { Fragment, useState } from 'react';
import { Box, Columns2, Download, FileCode2, FileText } from 'lucide-react';
import type { Artifact, ArtifactCategory } from '../../shared/types';
import { api, type CadConversion } from '../api';
import { convertedStep, isCatiaOriginal } from './export-state';
import { CATIA_NATIVE_CONVERSION_ENABLED } from '../../shared/catia';
import { tr } from '../../shared/i18n';
import './ExportMenu.css';

export { uploadNotice, uploadOpenPath } from './export-state';

const groups: { id: ArtifactCategory; label: string }[] = [
  { id: 'cad', get label() { return tr('CAD 模型', 'CAD models'); } }, { id: 'source', get label() { return tr('源码', 'Source'); } }, { id: 'import', get label() { return tr('导入', 'Imports'); } },
  { id: 'simulation', get label() { return tr('仿真', 'Simulation'); } }, { id: 'report', get label() { return tr('报告与录像', 'Reports and recordings'); } }, { id: 'other', get label() { return tr('其他', 'Other'); } }, { id: 'system', get label() { return tr('系统记录', 'System records'); } },
];
/** Option text for a file select: the name first, then its folder, so equal names in different exports stay distinguishable. */
export const fileLabel = (file: Artifact) => file.detail ? `${file.name} · ${file.detail}` : file.name;
const sizeLabel = (bytes: number) => bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** Project files grouped by the server's category; system bookkeeping (manifests, run records) stays hidden unless asked for. */
export function FilePanel({ projectId, files, activePath, openModel, openSource, setReference, onConverted }: { projectId: string; files: Artifact[]; activePath?: string; openModel: (file: Artifact) => void; openSource: (file: Artifact) => void; setReference: (file: Artifact) => void; onConverted?: (conversion: CadConversion) => void }) {
  const [filter, setFilter] = useState<ArtifactCategory | 'all'>('all'), [showSystem, setShowSystem] = useState(false);
  const [query, setQuery] = useState(''), [limit, setLimit] = useState(40);
  const [converting, setConverting] = useState(''), [convertError, setConvertError] = useState<{ path: string; message: string } | null>(null);
  async function retry(file: Artifact) {
    setConverting(file.path); setConvertError(null);
    try { onConverted?.(await api.importCatia(projectId, file.path)); }
    catch (e) { setConvertError({ path: file.path, message: (e as Error).message }); }
    finally { setConverting(''); }
  }
  const term = query.trim().toLowerCase();
  const matches = files.filter(f => (showSystem || f.category !== 'system') && f.path.toLowerCase().includes(term));
  const count = (id: ArtifactCategory) => files.filter(f => f.category === id).length;
  const visible = groups.filter(g => filter === 'all' || filter === g.id).map(g => ({ ...g, items: matches.filter(f => f.category === g.id) })).filter(g => g.items.length);
  return <div className="file-panel">
    <div className="file-filters" role="group" aria-label={tr('按类别筛选', 'Filter by category')} onClick={event => {
      if ((event.target as HTMLElement).closest('button')) setLimit(40);
    }}>
      <input type="search" aria-label={tr('搜索文件', 'Search files')} placeholder={tr('搜索文件名或路径', 'Search file name or path')} value={query} onChange={e => { setQuery(e.target.value); setLimit(40); }}/>
      <button aria-pressed={filter === 'all'} className={filter === 'all' ? 'active' : ''} onClick={() => setFilter('all')}>{tr('全部 ', 'All ')}<span>{files.length - (showSystem ? 0 : count('system'))}</span></button>
      {groups.filter(g => g.id !== 'system' && count(g.id)).map(g => <button key={g.id} aria-pressed={filter === g.id} className={filter === g.id ? 'active' : ''} onClick={() => setFilter(g.id)}>{g.label} <span>{count(g.id)}</span></button>)}
      {count('system') > 0 && <label className="file-system-toggle"><input type="checkbox" checked={showSystem} onChange={e => { setShowSystem(e.target.checked); if (!e.target.checked && filter === 'system') setFilter('all'); }}/>{tr('系统记录 ', 'System records ')}{count('system')}</label>}
    </div>
    <div className="file-list" key={filter + query + showSystem}>
    {!visible.length && <p className="pi-note">{tr('没有匹配的文件', 'No matching files')}</p>}
    {visible.map(group => <details key={group.id} className="file-group" open aria-label={group.label}>
      <summary>{group.label} · {group.items.length}</summary>
      {group.items.slice(0, limit).map(file => { const catia = isCatiaOriginal(file), converted = catia ? convertedStep(file, files) : undefined; return <Fragment key={file.path}><div className={`artifact-row ${activePath === file.path ? 'active' : ''}`}>
        {file.kind === 'model' || file.kind === 'source'
          ? <button className="artifact-name" title={file.path} onClick={() => file.kind === 'model' ? openModel(file) : openSource(file)}>{file.kind === 'model' ? <Box size={15}/> : <FileCode2 size={15}/>}<span><strong>{file.name}</strong><small>{file.detail || tr('项目根目录', 'Project root')}</small></span></button>
          : <a className="artifact-name" title={file.path} href={api.fileUrl(projectId, file.path)} target="_blank" rel="noreferrer"><FileText size={15}/><span><strong>{file.name}</strong><small>{file.detail || tr('项目根目录', 'Project root')}</small></span></a>}
        {catia && <span className={`file-chip ${converted ? 'done' : ''}`}>{converted ? tr('已转换', 'Converted') : tr('需转换', 'Needs conversion')}</span>}
        {catia && (converted
          ? <button className="text-button" onClick={() => openModel(converted)}>{tr('打开转换结果', 'Open converted file')}</button>
          : CATIA_NATIVE_CONVERSION_ENABLED && <button className="text-button" disabled={!!converting} onClick={() => void retry(file)}>{converting === file.path ? tr('转换中…', 'Converting…') : tr('重试转换', 'Retry conversion')}</button>)}
        <span className="file-size">{sizeLabel(file.size)}</span>
        {file.kind === 'model' && <button className="icon-button" aria-label={tr(`将 ${file.name} 设为参考`, `Set ${file.name} as reference`)} title={tr('设为参考（与当前模型对比）', 'Set as reference (compare with the current model)')} onClick={() => setReference(file)}><Columns2 size={14}/></button>}
        <a className="icon-button" aria-label={tr(`下载 ${file.name}`, `Download ${file.name}`)} title={tr(`下载 ${file.name}`, `Download ${file.name}`)} href={api.fileUrl(projectId, file.path)} download={file.name}><Download size={14}/></a>
      </div>{convertError?.path === file.path && <p className="file-convert-error" role="alert">{convertError.message}</p>}</Fragment>; })}
      {group.items.length > limit && <button className="text-button" onClick={() => setLimit(limit + 40)}>{tr(`继续显示 · 还剩 ${group.items.length - limit} 个`, `Show more · ${group.items.length - limit} left`)}</button>}
    </details>)}</div>
  </div>;
}
