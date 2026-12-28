import { useState } from 'react';
import { Box, Boxes, Check, ChevronDown, FilePlus2, Pencil, Pin, Plus, Trash2, X } from 'lucide-react';
import type { Part } from '../../shared/types';
import { Popover, PopoverItem } from './Popover';
import { tr } from '../../shared/i18n';

const runMark = { succeeded: '✓', failed: '✗', running: '…' } as const;
/** Compact status of a part for its option text, e.g. "已发布 · 结构✓ · 热…"; empty when nothing was published or run. */
export const partStatusText = (part: Part) => [part.published && tr('已发布', 'Published'), part.structural && tr(`结构${runMark[part.structural]}`, `Structural ${runMark[part.structural]}`), part.thermal && tr(`热${runMark[part.thermal]}`, `Thermal ${runMark[part.thermal]}`)].filter(Boolean).join(' · ');

/** The part on screen and everything about parts in one menu. Parts are folders under `parts/` of the project workspace. `onCreate` resolves to whether the part was created; the typed name is kept when it was not. `onRename` and `onDelete` act on the current part and resolve to an error message (kept inline) or null. `onAssembly` creates or opens the current part's assembly.json. */
export function PartSwitcher({ projectId, parts, current, onSwitch, onCreate, onRename, onDelete, onAssembly, hasAssembly, onImport }: { projectId: string; parts: Part[]; current: string; onSwitch: (slug: string) => void; onCreate: (name: string) => Promise<boolean>; onRename: (slug: string, name: string) => Promise<string | null>; onDelete: (slug: string) => Promise<string | null>; onAssembly: () => void; hasAssembly: boolean; onImport: () => void }) {
  const [naming, setNaming] = useState(false), [name, setName] = useState(''), [creating, setCreating] = useState(false);
  const [mode, setMode] = useState<'rename' | 'delete' | null>(null), [draft, setDraft] = useState(''), [working, setWorking] = useState(false), [error, setError] = useState('');
  const part = parts.find(p => p.slug === current), isDefault = current === 'default';
  const storage = 'cad-pinned-parts:' + projectId;
  const [pins, setPins] = useState<string[]>(() => JSON.parse(localStorage.getItem(storage) ?? '[]'));
  const idOf = (item: Part) => item.partId ?? item.id;
  const byId = new Map(parts.map(item => [idOf(item), item]));
  const pinned = pins.flatMap(id => byId.get(id) ?? []);
  const togglePin = (itemId: string) => {
    const ids = pins.filter(id => byId.has(id) && id !== itemId);
    if (!pins.includes(itemId)) ids.unshift(itemId);
    localStorage.setItem(storage, JSON.stringify(ids));
    setPins(ids);
  };
  const [query, setQuery] = useState('');
  // Keep rows under the pointer until the next time the menu opens.
  const [menuPins, setMenuPins] = useState(pins);
  const matches = [...menuPins.flatMap(id => byId.get(id) ?? []), ...parts.filter(item => !menuPins.includes(idOf(item)))]
    .filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase()));
  const cancel = () => { setName(''); setNaming(false); };
  const submit = async () => { if (!name.trim() || creating) return; setCreating(true); try { if (await onCreate(name.trim())) cancel(); } finally { setCreating(false); } };
  const open = (next: 'rename' | 'delete') => { setDraft(part?.name ?? ''); setError(''); setMode(next); };
  const close = () => { setMode(null); setError(''); };
  const run = async (work: () => Promise<string | null>) => { setWorking(true); try { const message = await work(); if (message) setError(message); else close(); } finally { setWorking(false); } };
  const rename = () => { if (!draft.trim() || working) return; void run(() => onRename(current, draft.trim())); };
  return <div className={`part-switcher${mode === 'delete' ? ' confirming' : ''}`} role="group" aria-label={tr('零件', 'Part')}>
    {naming
      ? <><input aria-label={tr('新零件名称', 'New part name')} autoFocus value={name} placeholder={tr('新零件名称', 'New part name')} disabled={creating} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.nativeEvent.isComposing) return; if (e.key === 'Enter') void submit(); if (e.key === 'Escape') { e.stopPropagation(); cancel(); } }}/>
        <button className="icon-button" aria-label={tr('创建零件', 'Create part')} title={name.trim() ? tr('创建零件（回车）', 'Create part (Enter)') : tr('先填写零件名称', 'Enter a part name first')} disabled={!name.trim() || creating} onClick={() => void submit()}><Check size={13}/></button>
        <button className="icon-button" aria-label={tr('取消新建零件', 'Cancel new part')} title={tr('取消（Esc）', 'Cancel (Esc)')} disabled={creating} onClick={cancel}><X size={13}/></button></>
      : mode === 'rename'
      ? <><input aria-label={tr('零件名称', 'Part name')} autoFocus onFocus={e => e.currentTarget.select()} value={draft} maxLength={60} disabled={working} onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.nativeEvent.isComposing) return; if (e.key === 'Enter') rename(); if (e.key === 'Escape') { e.stopPropagation(); close(); } }}/>
        <button className="icon-button" aria-label={tr('确认重命名', 'Confirm rename')} title={draft.trim() ? tr('确认重命名（回车）', 'Confirm rename (Enter)') : tr('先填写零件名称', 'Enter a part name first')} disabled={!draft.trim() || working} onClick={rename}><Check size={13}/></button>
        <button className="icon-button" aria-label={tr('取消重命名', 'Cancel rename')} title={tr('取消（Esc）', 'Cancel (Esc)')} disabled={working} onClick={close}><X size={13}/></button>
        {error && <span className="part-error" role="alert">{error}</span>}</>
      : mode === 'delete'
      ? <><span className="part-confirm" role="alertdialog" aria-label={tr('确认删除零件', 'Confirm part deletion')}>{tr(`删除零件 ${part?.name}？文件夹 parts/${current}/ 将移除，并移到项目文件夹下的 .trash/，可从该处手动恢复。`, `Delete part ${part?.name}? The folder parts/${current}/ will be moved to .trash/ in the project folder, where it can be restored manually.`)}</span>
        <button className="button danger" disabled={working} onClick={() => void run(() => onDelete(current))}>{tr('删除零件', 'Delete part')}</button>
        <button className="button" autoFocus disabled={working} onClick={close}>{tr('取消', 'Cancel')}</button>
        {error && <span className="part-error" role="alert">{error}</span>}</>
      : <>
        <Popover label={tr('切换零件 · ', 'Switch part · ') + (part?.name ?? current)} className="part-picker" width={290} onOpen={() => { setQuery(''); setMenuPins(pins); }} icon={<><Box/><strong>{part?.name ?? current}</strong><ChevronDown/></>}>
          {parts.length > 5 && <input type="search" aria-label={tr('查找零件', 'Find part')} placeholder={tr('查找零件', 'Find part')} value={query} onChange={e => setQuery(e.target.value)}/>}
          {!matches.length && <p className="pi-note">{tr('没有匹配的零件', 'No matching parts')}</p>}
          <div className="tree-scroll">{matches.map(item => {
            const id = idOf(item), isPinned = pins.includes(id);
            const label = (isPinned ? tr('取消置顶', 'Unpin') : tr('置顶', 'Pin')) + ' · ' + item.name;
            return <div className="part-menu-row" key={id}>
              <PopoverItem icon={<Box/>} label={item.name} hint={partStatusText(item) || undefined}
                checked={item.slug === current} onSelect={() => { setQuery(''); onSwitch(item.slug); }}/>
              <button type="button" role="menuitemcheckbox" className="icon-button part-pin" aria-checked={isPinned}
                title={label} aria-label={label} onClick={() => togglePin(id)}><Pin size={15}/></button>
            </div>;
          })}</div>
          <hr/>
          <PopoverItem icon={<Plus/>} label={tr('新建零件', 'New part')} onSelect={() => setNaming(true)}/>
          <PopoverItem icon={<FilePlus2/>} label={tr('导入模型或源码', 'Import model or source')} onSelect={onImport}/>
          <PopoverItem icon={<Boxes/>} label={hasAssembly ? tr('编辑装配', 'Edit assembly') : tr('新建装配', 'New assembly')} onSelect={onAssembly}/>
          {!isDefault && <><hr/>
            <PopoverItem icon={<Pencil/>} label={tr('重命名', 'Rename')} onSelect={() => open('rename')}/>
            <PopoverItem icon={<Trash2/>} label={tr('删除零件', 'Delete part')} onSelect={() => open('delete')}/></>}
        </Popover>
        {pinned.filter(item => item.slug !== current).slice(0, 2).map(item =>
          <button key={idOf(item)} className="part-tab" title={item.name} onClick={() => onSwitch(item.slug)}><span>{item.name}</span></button>)}
      </>}
  </div>;
}
