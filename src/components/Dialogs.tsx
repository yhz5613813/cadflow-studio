import { useState, useEffect, useRef } from 'react';
import type { Plugin } from '../../shared/types';
import { api } from '../api';
import { Download, LoaderCircle, Package, Power, ShieldCheck, Trash2, X } from 'lucide-react';
import { tr } from '../../shared/i18n';
export function Dialog({ title, subtitle, close, className, children }: { title: string; subtitle?: string; close: () => void; className?: string; children: React.ReactNode }) {
  const root = useRef<HTMLElement>(null), closeRef = useRef(close); closeRef.current = close;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const el = root.current;
    const focusables = () => Array.from(el?.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary,[tabindex="0"]') || []).filter(node => node.getClientRects().length > 0);
    (el?.querySelector<HTMLElement>('[autofocus]') || focusables()[0] || el)?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeRef.current(); }
      if (event.key === 'Tab') { const items = focusables(); const first = items[0], last = items[items.length - 1]; if (!first) { event.preventDefault(); el?.focus(); } else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } }
    };
    el?.addEventListener('keydown', keydown);
    return () => { el?.removeEventListener('keydown', keydown); if(previous?.isConnected)previous.focus(); };
  }, []);
  return <div className="modal-scrim" onMouseDown={e => { if (e.target === e.currentTarget) close(); }}><section ref={root} tabIndex={-1} className={className ? `modal ${className}` : 'modal'} role="dialog" aria-modal="true" aria-label={title}><header><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div><button className="icon-button" aria-label={tr('关闭', 'Close')} title={tr('关闭', 'Close')} onClick={close}><X size={15}/></button></header>{children}</section></div>;
}
export function PluginDialog({ plugins, refresh, close }: { plugins: Plugin[]; refresh: () => Promise<void>; close: () => void }) {
  const [source, setSource] = useState(''), [busy, setBusy] = useState(''), [error, setError] = useState('');
  const act = async (key: string, action: () => Promise<unknown>) => { setBusy(key); setError(''); try { await action(); await refresh(); } catch (e) { setError((e as Error).message); } finally { setBusy(''); } };
  return <Dialog title={tr('扩展', 'Extensions')} subtitle={tr('添加建模工作流之外的扩展能力。', 'Add capabilities beyond the modeling workflow.')} close={close}>
    <label className="field">{tr('GitHub 仓库', 'GitHub repository')}<input value={source} onChange={e => setSource(e.target.value)} placeholder="https://github.com/owner/skill-repo"/></label>
    <button className="button primary full" disabled={!!busy} onClick={() => void act('install', () => api.install(source))}>{busy === 'install' ? <LoaderCircle size={16} className="spin"/> : <Download size={16}/>} {busy === 'install' ? tr('正在下载并检查 Skill…', 'Downloading and checking the Skill…') : tr('安装扩展', 'Install extension')}</button>
    <p className="hint"><ShieldCheck size={13}/>{tr('按提交版本安装 Skill 文件，不执行仓库安装脚本。支持 #分支 或 #提交。', 'Installs Skill files at a commit without running the repository\'s install scripts. Supports #branch or #commit.')}</p>
    <div className="section-heading">{tr('已安装 ', 'Installed ')}<span>{plugins.length}</span></div>
    {plugins.length === 0 ? <div className="small-empty">{tr('暂无额外扩展', 'No extra extensions')}</div> : plugins.map(plugin => <div className="installed-plugin" key={plugin.id}><Package size={20}/><div className="grow"><strong>{plugin.name}</strong><p>{tr(`${plugin.skills.length} 个 Skill`, `${plugin.skills.length} ${plugin.skills.length === 1 ? 'Skill' : 'Skills'}`)} · {plugin.revision.slice(0, 8)}</p><span className={plugin.enabled ? 'positive' : 'muted'}>{plugin.enabled ? tr('已启用 · 新会话可用', 'Enabled · available in new sessions') : tr('已停用', 'Disabled')}</span></div><button title={plugin.enabled ? tr('停用插件', 'Disable plugin') : tr('启用插件', 'Enable plugin')} aria-label={plugin.enabled ? tr('停用插件', 'Disable plugin') : tr('启用插件', 'Enable plugin')} className={`icon-button ${plugin.enabled ? 'selected' : ''}`} disabled={!!busy} onClick={() => void act(plugin.id, () => api.enable(plugin.id, !plugin.enabled))}><Power size={16}/></button><button title={tr('卸载插件', 'Uninstall plugin')} aria-label={tr('卸载插件', 'Uninstall plugin')} className="icon-button" disabled={!!busy} onClick={() => void act(plugin.id, () => api.remove(plugin.id))}><Trash2 size={16}/></button></div>)}
    {error && <p className="form-error" role="alert">{error}</p>}
  </Dialog>;
}
