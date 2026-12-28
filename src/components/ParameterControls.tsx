import { useEffect, useState } from 'react';
import { LoaderCircle, RotateCcw } from 'lucide-react';
import { withParameterValues, type ParameterState } from '../../shared/parameters';
import { sourceParameters, withSourceValues, type ParameterEdit } from '../../shared/source-parameters';
import { parameterLabel } from './parameter-label';
import { api } from '../api';
import { editValue } from './ChangePill';
import { useMorph } from '../scene/morph';
import { tr } from '../../shared/i18n';

type Control = { name: string; label: string; value: number; min?: number; max?: number; step?: number; unit?: string; integer?: boolean };
/** A parameter change to build: a candidate source, or parameter-file values written before the build. */
export type Rebuild = { source: string; text: string; candidate?: string; parameters?: { hash: string; values: Record<string, number> }; hash: string | null };

const controlsOf = (text: string, state: ParameterState | null): Control[] => state?.document
  ? state.document.parameters.map(p => ({ ...p, step: p.step ?? (p.type === 'integer' ? 1 : undefined), unit: p.unit === 'unitless' ? undefined : p.unit }))
  : sourceParameters(text);
const shorten = (value: number) => String(Number(value.toPrecision(8)));
/** The slider span: the declared range, else half to double a positive value. The fallback only places the slider and never rejects a typed value. */
const span = (p: Control) => {
  if (p.min !== undefined && p.max !== undefined && p.max > p.min) return { min: p.min, max: p.max, step: p.step };
  if (!(p.value > 0)) return undefined;
  const step = p.step ?? (p.integer ? 1 : 10 ** (Math.floor(Math.log10(p.value)) - 1));
  return { min: p.min ?? Number((p.value / 2).toPrecision(6)), max: p.max ?? Number((p.value * 2).toPrecision(6)), step };
};
/** What is wrong with a typed value, or '' when it can be built. */
const invalid = (p: Control, typed: string) => {
  const value = Number(typed), unit = p.unit ? ` ${p.unit}` : '';
  if (!typed.trim() || !Number.isFinite(value)) return tr(`${p.label}须为数值`, `${p.label} must be a number`);
  if (p.min !== undefined && p.max !== undefined) return value < p.min || value > p.max ? tr(`${p.label}须为 ${p.min}–${p.max}${unit}`, `${p.label} must be ${p.min}–${p.max}${unit}`) : '';
  return p.min !== undefined && value < p.min ? tr(`${p.label}不能小于 ${p.min}${unit}`, `${p.label} cannot be less than ${p.min}${unit}`) : p.max !== undefined && value > p.max ? tr(`${p.label}不能大于 ${p.max}${unit}`, `${p.label} cannot be greater than ${p.max}${unit}`) : '';
};

/**
 * Parameters of the part's current source as sliders. Changes stay local until 重建, so one rebuild makes one version.
 * `edits` are the values a running build is applying: their controls come first, mark the target and move there together with the model.
 * `locked` keeps the controls read-only.
 */
export function ParameterControls({ projectId, source, version, locked, edits, rebuild, onEdit, onCount }: {
  projectId: string; source: string; version: string; locked: boolean; edits: ParameterEdit[];
  rebuild: (request: Rebuild) => Promise<boolean>; onEdit: (state: { dirty: boolean; working: boolean }) => void; onCount: (count: number) => void;
}) {
  const morph = useMorph();
  const [text, setText] = useState<string>(), [state, setState] = useState<ParameterState | null>(null);
  const [base, setBase] = useState<{ text: string; hash?: string | null }>();
  const [draft, setDraft] = useState<Record<string, string>>({}), [error, setError] = useState(''), [working, setWorking] = useState(false);
  useEffect(() => {
    let live = true; setError('');
    if (!source) return;
    void Promise.all([api.source(projectId, source), /\.py$/i.test(source) ? api.parameters(projectId, source) : null])
      .then(([next, parameters]) => { if (live) { setText(next); setState(parameters); } }, e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [projectId, source, version]);
  // New dimensions arrive with the build event, before the first source file exists.
  const saved = text === undefined ? [] : controlsOf(text, state);
  const pending = edits.filter(e => !saved.some(p => p.name === e.name));
  const controls: Control[] = [...saved, ...pending.map(e => ({ ...e, value: e.to }))];
  const stale = base && (base.text !== text || base.hash !== state?.hash) && Object.keys(draft).length > 0;
  const disabled = stale || locked || working || !source || edits.length > 0;
  const changed = controls.filter(p => draft[p.name] !== undefined && (!draft[p.name].trim() || Number(draft[p.name]) !== p.value)), dirty = changed.length > 0;
  useEffect(() => { onEdit({ dirty, working }); return () => onEdit({ dirty: false, working: false }); }, [dirty, working, onEdit]);

  const count = text === undefined ? undefined : saved.length;
  useEffect(() => { if (count !== undefined) onCount(count); }, [count, onCount]);

  const wrong = Object.fromEntries(changed.map(p => [p.name, invalid(p, draft[p.name])]));
  let problem = '', request: Rebuild | undefined;
  if (dirty && !changed.some(p => wrong[p.name])) try {
    const values = Object.fromEntries(controls.map(p => [p.name, draft[p.name] === undefined ? p.value : Number(draft[p.name])]));
    if (state?.document && state.hash) { withParameterValues(state.document, values); request = { source, text: text!, parameters: { hash: state.hash, values }, hash: state.hash }; }
    else request = { source, text: text!, candidate: withSourceValues(text!, values), hash: state?.hash ?? null };
  } catch (e) { problem = (e as Error).message; }
  const apply = async () => {
    if (!request || disabled) return;
    setWorking(true);
    try { if (await rebuild(request)) setDraft({}); } finally { setWorking(false); }
  };
  if (stale && !working && !edits.length) return <div className="pc">
    <p role="alert">{tr('参数版本已变化', 'The parameter version has changed')}</p>
    <button onClick={() => setDraft({})}>{tr('载入最新值', 'Load latest values')}</button>
  </div>;
  if (error && !edits.length) return <p className="pi-note" role="alert">{error}</p>;
  if (text === undefined && !edits.length) return <p>{tr('正在读取参数…', 'Reading parameters…')}</p>;
  if (!controls.length) return <p>{tr('暂无可调参数', 'No adjustable parameters')}</p>;
  const moving = (p: Control) => edits.some(e => e.name === p.name);
  const rows = [...controls.filter(moving), ...controls.filter(p => !moving(p))].map(p => ({ p, label: parameterLabel(p) }));
  const counts = new Map<string, number>();
  for (const { label } of rows) counts.set(label, (counts.get(label) ?? 0) + 1);
  return <div className="pc">
    {rows.map(({ p, label }) => {
      const suffix = counts.get(label)! > 1 ? ` · ${p.name}` : '';
      const caption = label + suffix;
      const edit = edits.find(e => e.name === p.name), live = edit && editValue(edit, morph), shown = live?.text ?? draft[p.name] ?? shorten(p.value), number = live?.value ?? Number(shown), error = wrong[p.name], note = `${projectId}-${p.name}-error`;
      const range = span(p), declared = range && range.min === p.min && range.max === p.max;
      const at = (value: number) => range ? `${Math.max(0, Math.min(1, (value - range.min) / (range.max - range.min))) * 100}%` : '0%';
      const set = (value: string) => {
        if (disabled || text === undefined) return;
        setBase({ text, hash: state?.hash });
        setDraft(old => {
          const next = { ...old };
          if (value.trim() && Number(value) === p.value) delete next[p.name];
          else next[p.name] = value;
          return next;
        });
      };
      return <div className="pc-row" key={p.name} data-state={edit ? 'busy' : changed.includes(p) ? 'edited' : undefined}>
        {range && <input type="range" aria-label={tr(`${caption} 滑块`, `${caption} slider`)} min={range.min} max={range.max} step={range.step ?? 'any'} value={Number.isFinite(number) ? number : p.value} disabled={disabled}
          style={{ ['--fill' as string]: at(number), ...(edit && { ['--target' as string]: at(edit.to) }) }} onChange={e => set(shorten(Number(e.target.value)))}/>}
        <label title={declared ? tr(`${p.name} · ${p.min} 到 ${p.max}`, `${p.name} · ${p.min} to ${p.max}`) : tr(`${p.name} · 未声明范围，可直接输入`, `${p.name} · no declared range; type any value`)}><span>{label}{suffix && <small style={{ overflowWrap: 'anywhere' }}>{suffix}</small>}</span>
          {edit ? <em>→ {shorten(edit.to)}</em> : changed.includes(p) && <s>{shorten(p.value)}</s>}
          <input type="number" aria-label={caption} value={shown} min={p.min} max={p.max} step={p.step ?? 'any'} disabled={disabled} aria-invalid={!!error || undefined} aria-describedby={error ? note : undefined}
            onChange={e => set(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void apply(); }}/>
          {p.unit && <small>{p.unit}</small>}</label>
        {error && <p id={note} className="pc-error" role="alert">{error}</p>}
      </div>;
    })}
    {problem && <p className="pi-note" role="alert">{problem}</p>}
    {dirty && <nav className="pc-bar"><button className="pi-primary" disabled={!request || disabled} onClick={() => void apply()}>{working ? <><LoaderCircle className="spin"/>{tr('正在重建', 'Rebuilding')}</> : tr(`重建 · ${changed.length} 项修改`, `Rebuild · ${changed.length} ${changed.length === 1 ? 'change' : 'changes'}`)}</button>
      <button disabled={working} onClick={() => setDraft({})}><RotateCcw/>{tr('还原', 'Revert')}</button></nav>}
  </div>;
}
