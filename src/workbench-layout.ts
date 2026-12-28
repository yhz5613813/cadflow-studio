import type { ViewportPanel } from '../shared/viewport';
import { tr } from '../shared/i18n';

/** A panel opened beside the model on the left; the model itself is always visible. */
export type Drawer = 'files' | 'editor';
/** `card` is whether the studio card shows its sections or only its header. */
export type StageLayout = { card: boolean; drawer: Drawer | null };
/** Work starts on the model with the studio card open. */
export const initialLayout: StageLayout = { card: true, drawer: null };

/** Overall size for the card header. The preview mesh cuts curved faces short, so a size that is no plain tenth of a millimetre is rounded and marked 约. */
export function sizeText(size: number[]): string {
  const exact = size.every(value => Math.abs(value * 10 - Math.round(value * 10)) < 0.01);
  return `${exact ? '' : tr('约 ', '~')}${size.map(value => String(Number(value.toFixed(exact || value < 100 ? 1 : 0)))).join(' × ')} mm`;
}

/** `wide` holds a drawer, 320 px of canvas and the studio card side by side; `medium` does so except with the wider parameter program. */
export type StageRoom = 'narrow' | 'medium' | 'wide';
export const stageRoom = (width: number): StageRoom => width < 1180 ? 'narrow' : width < 1420 ? 'medium' : 'wide';

/** Applies a `panel` viewport command or the matching button. The viewer cannot be collapsed. */
export function setPanel(layout: StageLayout, panel: ViewportPanel, open: boolean): StageLayout {
  switch (panel) {
    case 'viewer': return layout;
    case 'properties': return layout.card === open ? layout : { ...layout, card: open };
    case 'files':
    case 'editor': return (layout.drawer === panel) === open ? layout : { ...layout, drawer: open ? panel : null };
  }
}

/**
 * Where the source of a model file lives, judged only from paths the server writes:
 * a saved build keeps `studio-build-manifest.json` at its root, a parametric publish comes from the parametric program.
 */
export type SourceLink = { kind: 'build'; manifest: string } | { kind: 'parametric'; source: string } | null;
export function sourceLinkFor(modelPath: string | undefined, filePaths: string[]): SourceLink {
  if (!modelPath) return null;
  const build = /^builds\/[^/]+\//.exec(modelPath);
  if (build && filePaths.includes(`${build[0]}studio-build-manifest.json`)) return { kind: 'build', manifest: `${build[0]}studio-build-manifest.json` };
  // Each template publishes `<entry stem>.*` (cylinder.step, plate.step, …) from `parametric/<entry stem>.py`.
  const published = /^parametric\/exports\/[^/]+\/([a-z0-9_-]+)\.[^/]+$/i.exec(modelPath);
  const source = published && `parametric/${published[1]}.py`;
  if (source && filePaths.includes(source)) return { kind: 'parametric', source };
  return null;
}
