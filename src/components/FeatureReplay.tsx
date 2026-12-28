import { useContext, useEffect, useRef, useState } from 'react';
import { Box3 } from 'three';
import { CadRenderer, type ViewOptions } from '../scene/renderer';
import { loadModel } from '../scene/loaders';
import { StageCard, StageContext } from './Stage';
import { tr } from '../../shared/i18n';

type Props = {
  project: string; run: string; names: string[]; published: boolean; finish: () => void;
  /** No model was on screen when the build finished, so the replay covers the canvas from the start. */
  first: boolean;
  /** The published model of this build is on screen underneath. */
  ready: boolean;
  options: ViewOptions; appearance: { background: string; dark: boolean };
};

// The published viewport retains its STEP face identities and selection throughout playback.
export function FeatureReplay({ project, run, names, options, appearance, published, first, ready, finish }: Props) {
  const { view } = useContext(StageContext);
  const host = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(-1), [played, setPlayed] = useState(false);
  const renderer = useRef<CadRenderer | null>(null), moved = useRef(false);
  // The build leaves the page state after a while; what it reached stays true for this replay.
  const [reached, setReached] = useState({ ready, published });
  useEffect(() => { setReached(old => ({ ready: old.ready || ready, published: old.published || published })); }, [ready, published]);
  /** Hands over to the main viewport at rest and in the same view. */
  const leave = () => {
    const main = view.current?.engine();
    if (main?.size()) { main.settle(); if (moved.current && renderer.current) main.look(renderer.current); }
    finish();
  };
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const step = Math.max(380, Math.min(820, 9000 / names.length));
    async function load(i: number) {
      const response = await fetch(`api/projects/${project}/builds/${run}/preview/${i}`, { signal });
      if (!response.ok) throw new Error('预览帧不可用');
      return loadModel('feature.stl', await response.arrayBuffer(), { signal });
    }
    const frame = new Box3();
    let final: Awaited<ReturnType<typeof load>>;
    async function show(i: number) {
      try {
        if (i === 0) {
          final = await load(names.length - 1);
          frame.setFromObject(final);
        }
        const group = i === names.length - 1 ? final : await load(i);
        if (signal.aborted) return;
        // Oversized stock affects only its own frame. All cuts share the finished part's scale.
        const box = frame.clone().expandByObject(group), engine = renderer.current!;
        if (i === 0) { engine.setModel(group, false, box); engine.grow(); }
        else engine.advance(group, box, step * .72, moved.current);
        setIndex(i);
        timer = setTimeout(i + 1 === names.length ? () => setPlayed(true) : () => void show(i + 1), i === 0 ? 1020 : step);
      } catch (error) {
        if (signal.aborted) return;
        console.warn('特征回放已停止', error);
        finish();
        // The model may have arrived unseen behind the replay.
        if (first) view.current?.engine()?.grow();
      }
    }
    try { renderer.current = new CadRenderer(host.current!, () => {}); }
    catch { finish(); return; }
    renderer.current.controls.addEventListener('start', () => { moved.current = true; });
    void show(0);
    return () => { controller.abort(); clearTimeout(timer); renderer.current?.dispose(); renderer.current = null; };
  }, [project, run]);
  // The finished shape stays until the published model replaces it, so a first build never leaves an empty canvas in between.
  useEffect(() => {
    if (!played) return;
    if (reached.ready || !first && !reached.published) { leave(); return; }
    const timer = setTimeout(leave, 20000);
    return () => clearTimeout(timer);
  }, [played, reached]);
  useEffect(() => {
    renderer.current?.setAppearance(appearance.background, appearance.dark);
    renderer.current?.setOptions(options);
  }, [appearance.background, appearance.dark, options]);
  return <>
    <div ref={host} className="feature-replay" style={{ visibility: index < 0 && !first ? 'hidden' : 'visible' }}/>
    <StageCard title={reached.published ? tr('特征回放', 'Feature replay') : tr('候选件回放', 'Candidate replay')} badge={`${index + 1} / ${names.length}`} tone="info"
      aside={<button className="text-button" onClick={leave}>{tr('跳过', 'Skip')}</button>}>
      <div className="feature-name">{names[index] ?? tr('正在载入', 'Loading')}</div>
      <progress aria-label={tr('特征回放进度', 'Feature replay progress')} max={names.length} value={index + 1}/>
    </StageCard>
  </>;
}
