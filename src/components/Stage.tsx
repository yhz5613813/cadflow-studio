import { createContext, useContext, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ViewportHandle } from './Viewport';
import type { MeshInfo, Selection } from '../scene/renderer';
import { fieldColor } from '../scene/solid-field';

/** What a panel needs to show its result on the model: the main viewport, the canvas layer above it, the column of small cards, the strip of key dimensions and the state in the studio card's header. */
export type Stage = { view: RefObject<ViewportHandle | null>; layer: HTMLElement | null; cards: HTMLElement | null; values: HTMLElement | null; status: HTMLElement | null; selection?: Selection | null; onHint?: (value?: { picked: Selection; enriched: Selection }) => void; meshes?: MeshInfo[] };
export const StageContext = createContext<Stage>({ view: { current: null }, layer: null, cards: null, values: null, status: null });

export type Tone = 'pass' | 'fail' | 'busy' | 'info';
/** A small card beside the model with a title, an optional state and label/value rows. */
export function StageCard({ icon, title, badge, tone, aside, children }: { icon?: ReactNode; title: ReactNode; badge?: ReactNode; tone?: Tone; aside?: ReactNode; children?: ReactNode }) {
  const { cards } = useContext(StageContext);
  return cards && createPortal(<section className="stage-card">
    <header>{icon}<strong>{title}</strong>{badge !== undefined && <span className="pi-badge" data-tone={tone}>{badge}</span>}{aside}</header>
    {children}
  </section>, cards);
}

/** State of the open analysis, beside its name in the studio card's header. */
export function StageStatus({ tone, children }: { tone?: Tone; children: ReactNode }) {
  const { status } = useContext(StageContext);
  return status && createPortal(<span className="pi-badge" data-tone={tone}>{children}</span>, status);
}
/** Rows of a stage card; a row without a value shows a dash. */
export function StageRows({ rows }: { rows: (readonly [label: string, value: ReactNode, tone?: Tone])[] }) {
  return <dl>{rows.map(([label, value, tone]) => <div key={label}><dt title={label}>{label}</dt><dd data-tone={tone}>{value ?? '–'}</dd></div>)}</dl>;
}
/** Discrete stops sampled from the same transfer function as both analysis renderers. */
const bands = Array.from({ length: 18 }, (_, i) => '#' + fieldColor((i + .5) / 18).getHexString());
const gradient = bands.map((color, i) => color + ' ' + i * 100 / 18 + '% ' + (i + 1) * 100 / 18 + '%').join(',');
export function StageScale({ low, high }: { low: string; high: string }) {
  return <div className="stage-scale"><i style={{ background: low === high ? bands[0] : 'linear-gradient(90deg,' + gradient + ')' }}/><span>{low}</span><span>{high}</span></div>;
}
/** The part's main dimensions at the lower left of the canvas. */
export function StageValues({ rows }: { rows: { label: string; value: string; busy?: boolean }[] }) {
  const { values } = useContext(StageContext);
  return values && createPortal(rows.slice(0, 3).map(row => <span key={row.label} data-busy={row.busy || undefined}>{row.label}<b>{row.value}</b></span>), values);
}
