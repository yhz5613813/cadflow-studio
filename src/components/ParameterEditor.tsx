import { useEffect, useState } from 'react';
import { withParameterValues, type ParameterState } from '../../shared/parameters';
import { api } from '../api';
import { tr } from '../../shared/i18n';
export function ParameterEditor({ projectId, source, disabled, run, changed, editState, confirmDiscard }: {
  projectId: string; source: string; disabled: boolean;
  run: (hash: string | null) => Promise<void>; changed: () => Promise<void>;
  editState: (state: { dirty: boolean; working: boolean }) => void;
  confirmDiscard: (dirty: boolean, text: string, proceed: () => void) => void;
}) {
  const [state, setState] = useState<ParameterState | null>(null), [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [working, setWorking] = useState(false);
  const dirty = !!state?.document?.parameters.some(p => draft[p.name] !== String(p.value));
  const accept = (value: ParameterState) => { setState(value); setDraft(Object.fromEntries(value.document?.parameters.map(p => [p.name, String(p.value)]) || [])); };
  useEffect(() => {
    let live = true;
    void api.parameters(projectId, source).then(value => { if (live) accept(value); }).catch(e => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [projectId, source]);
  useEffect(() => { editState({ dirty, working }); return () => editState({ dirty: false, working: false }); }, [dirty, working, editState]);
  useEffect(() => {
    const leave = (event: BeforeUnloadEvent) => { if (dirty || working) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', leave); return () => window.removeEventListener('beforeunload', leave);
  }, [dirty, working]);
  let validation = ''; const values: Record<string, number> = {};
  if (state?.document) {
    try {
      for (const p of state.document.parameters) { if (!draft[p.name]?.trim()) throw new Error(tr(`${p.label}：请输入数值`, `${p.label}: enter a number`)); values[p.name] = Number(draft[p.name]); }
      withParameterValues(state.document, values);
    } catch (e) { validation = (e as Error).message; }
  }
  const reload = () => confirmDiscard(dirty, tr('参数有未保存修改，重新载入会丢弃这些修改。', 'Parameters have unsaved changes. Reloading discards them.'), async () => {
    setWorking(true); setError(''); setNotice('');
    try { accept(await api.parameters(projectId, source)); } catch (e) { setError((e as Error).message); } finally { setWorking(false); }
  });
  const save = async (build: boolean) => {
    if (!state || validation) return;
    setWorking(true); setError(''); setNotice('');
    try {
      let saved = state;
      if (dirty && state.hash) { saved = await api.saveParameters(projectId, source, state.hash, values); accept(saved); setNotice(tr('参数已保存，修改前后版本已保留。', 'Parameters saved; the versions before and after the change are kept.')); await changed(); }
      if (build) await run(saved.hash);
    } catch (e) { setError((e as Error).message); } finally { setWorking(false); }
  };
  return <div className="parameter-editor">
    {state?.document ? <>
      <h4>{state.document.title}</h4><div className="parameter-grid">{state.document.parameters.map(p => <label key={p.name}>{p.label}<span className="parameter-input"><input aria-label={tr(`参数 ${p.label}`, `Parameter ${p.label}`)} type="number" value={draft[p.name] ?? ''} min={p.min} max={p.max} step={p.step ?? 'any'} disabled={disabled || working} onChange={e => { setDraft(old => ({ ...old, [p.name]: e.target.value })); setNotice(''); }}/><span>{p.unit === 'unitless' ? tr('无量纲', 'unitless') : p.unit}</span></span><small>{p.min}–{p.max}{p.type === 'integer' ? tr(' · 整数', ' · integer') : ''}</small></label>)}</div>
      {state.document.constraints.length > 0 && <details><summary>{tr(`参数约束（${state.document.constraints.length}）`, `Parameter constraints (${state.document.constraints.length})`)}</summary>{state.document.constraints.map((c, i) => <small key={i}>{c.message}</small>)}</details>}
      {validation && <p role="alert" className="form-error">{validation}</p>}
      <small>{tr(`参数保存在 ${state.path}。保存后需重新构建，模型才会更新。`, `Parameters are saved in ${state.path}. Rebuild after saving to update the model.`)}</small>
    </> : state && <small>{tr('可让助手添加参数表', 'Ask the assistant to add a parameter table')}</small>}
    {error && <p role="alert" className="form-error">{error}</p>}{notice && <p role="status" className="positive">{notice}</p>}
    <div className="build-actions">
      {state?.document && <button className="button" disabled={disabled || working || !dirty || !!validation} onClick={() => void save(false)}>{tr('保存参数', 'Save parameters')}</button>}
      <button className="button primary" disabled={disabled || working || !state || !!validation} onClick={() => void save(true)}>{working ? tr('正在处理…', 'Working…') : dirty ? tr('保存参数并构建', 'Save parameters and build') : tr('运行已保存源码', 'Run saved source')}</button>
      <button className="button" disabled={working || disabled} onClick={reload}>{tr('重新载入参数', 'Reload parameters')}</button>
      {dirty && <small>{tr('有未保存的参数修改', 'Unsaved parameter changes')}</small>}
    </div>
  </div>;
}
