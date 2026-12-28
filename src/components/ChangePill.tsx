import type { ReactNode } from 'react';
import { CircleCheck, LoaderCircle } from 'lucide-react';
import type { ParameterEdit } from '../../shared/source-parameters';
import { parameterLabel } from './parameter-label';
import { useMorph } from '../scene/morph';
import { tr } from '../../shared/i18n';

const shorten = (value: number) => String(Number(value.toPrecision(6)));
/** Value of a changing parameter: the old one until the new shape arrives, then counting along with it. */
export function editValue(edit: ParameterEdit, morph: number | null) {
  if (edit.from === undefined || /(?:^|_)(count|qty|quantity)$|数量|孔数|个数/i.test(edit.name) || /数量|孔数|个数/.test(edit.label)) return { value: edit.to, text: shorten(edit.to) };
  const value = edit.from + (edit.to - edit.from) * (morph ?? 0);
  return { value, text: morph === null ? shorten(value) : value.toFixed(1) };
}

/** What is being rebuilt, at the foot of the canvas; `done` names the finished change. */
export function ChangePill({ text, edits = [], done, children }: { text: string; edits?: ParameterEdit[]; done?: boolean; children?: ReactNode }) {
  const morph = useMorph();
  return <div className="stage-pill" role="status" data-tone={done ? 'pass' : 'busy'}>{done ? <CircleCheck/> : <LoaderCircle className="spin"/>}
    <span>{text}{edits.slice(0, 2).map(edit => <span key={edit.name}>{parameterLabel(edit)}<b>{!done && morph !== null ? editValue(edit, morph).text : `${edit.from === undefined ? '' : shorten(edit.from) + ' → '}${shorten(edit.to)}`}{edit.unit && ` ${edit.unit}`}</b></span>)}{edits.length > 2 && tr(`等 ${edits.length} 项`, `${edits.length} in total`)}</span>
    {children}
  </div>;
}
