import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { AlertCircle, Box, LoaderCircle } from 'lucide-react';
import { CadRenderer, type MeshInfo, type Selection, type ViewOptions } from '../scene/renderer';
import type { StandardView } from '../scene/orientation';
import { OrientationWidget } from './OrientationWidget';
import { initialView, type ViewMemory } from '../scene/initial-view';
import { loadAssembly, loadModel } from '../scene/loaders';
import type { StepQuality } from '../scene/step';
import type { PackageInfo } from '../scene/package';
import type { ReviewAnchor } from '../../shared/types';
import type { PreviewState } from '../scene/review-selection';
import type { MeshMetrics } from '../../shared/measurements';
import type { ViewportState } from '../../shared/viewport';
import { tr } from '../../shared/i18n';
export type ViewportHandle = { fit: (view?: StandardView) => void; snapshot: () => void; snapshotData: () => string | null; state: () => { camera: ViewportState['camera'] }; select: (id: string | null) => void; selectFace: (id: string, face: number) => boolean; visible: (id: string, visible: boolean) => void; locateReview: (anchor: ReviewAnchor) => { meshId?: string; error?: string }; measure: (anchor: ReviewAnchor, signal: AbortSignal) => Promise<MeshMetrics>; exportModel: (format: 'glb' | 'stl' | 'obj') => Promise<Blob>; field: CadRenderer['setField']; refresh: () => void; engine: () => CadRenderer | null };
export type { ViewMemory } from '../scene/initial-view';
type Props = { memory?: { store: ViewMemory; part: string }; appearance?: { background: string; dark: boolean }; url?: string; name?: string; options: ViewOptions; quality?: StepQuality; onMeshes?: (meshes: MeshInfo[]) => void; onSelection?: (selection: Selection | null) => void; onPackage?: (info: PackageInfo | null) => void; onPreview?: (state: PreviewState) => void; label?: string };
export const Viewport = forwardRef<ViewportHandle, React.PropsWithChildren<Props>>(function Viewport({ memory, appearance, url, name, options, quality = 'standard', onMeshes, onSelection, onPackage, onPreview, label, children }, ref) {
  const host = useRef<HTMLDivElement>(null), engine = useRef<CadRenderer | null>(null);
  const appearanceRef = useRef(appearance); appearanceRef.current = appearance;
  const callbacks = useRef({ onMeshes, onSelection, onPackage, onPreview }); callbacks.current = { onMeshes, onSelection, onPackage, onPreview };
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [ready, setReady] = useState<CadRenderer>();
  useEffect(() => { if (appearance && ready) engine.current?.setAppearance(appearance.background, appearance.dark); }, [appearance?.background, appearance?.dark, ready]);
  const [progress, setProgress] = useState(() => tr('正在载入几何', 'Loading geometry')), [retry, setRetry] = useState(0);
  const cancel = useRef<AbortController | null>(null), shown = useRef('');
  useImperativeHandle(ref, () => ({ field: (group, pick) => engine.current?.setField(group, pick), refresh: () => engine.current?.refresh(), engine: () => engine.current, fit: view => engine.current?.fit(view), exportModel: format => engine.current ? engine.current.exportModel(format) : Promise.reject(new Error(tr('视口尚未就绪', 'The viewport is not ready yet'))),measure: (anchor, signal) => engine.current ? engine.current.measure(anchor, signal) : Promise.reject(new Error(tr('视口尚未就绪', 'The viewport is not ready yet'))), snapshot: () => { const link = document.createElement('a'); link.download = 'cad-viewport.png'; link.href = engine.current?.snapshot() || ''; link.click(); }, snapshotData: () => engine.current?.snapshot() ?? null, state: () => ({ camera: engine.current?.cameraState() ?? null }), select: id => engine.current?.select(id), selectFace: (id, face) => engine.current?.selectFace(id, face) ?? false, visible: (id, visible) => engine.current?.setVisible(id, visible), locateReview: anchor => engine.current?.locateReview(anchor) || { error: '视口尚未就绪' } }), []);
  useEffect(() => {
    try { engine.current = new CadRenderer(host.current!, s => callbacks.current.onSelection?.(s)); setReady(engine.current); }
    catch (e) { setError(tr(`无法创建三维视口：${(e as Error).message}`, `Cannot create the 3D viewport: ${(e as Error).message}`)); }
    return () => {
      const stance = engine.current?.stance();
      if (memory && stance) memory.store.parts.set(memory.part, stance);
      engine.current?.dispose(); engine.current = null;
    };
  }, []);
  useEffect(() => {
    if (!ready || !engine.current) return;
    const controller = new AbortController(); cancel.current = controller; let cancelled = false; setError(''); setProgress(tr('正在读取模型文件…', 'Reading model file…')); setLoading(false);
    // A new version of the file on screen replaces it only once it is ready, so a rebuild never blanks the canvas or moves the camera.
    const keep = !!name && shown.current === name;
    if (!keep) { engine.current.clearModel(); callbacks.current.onMeshes?.([]); }
    async function load() {
      callbacks.current.onPackage?.(null);
      if (!url) { shown.current = ''; return; }
      callbacks.current.onPreview?.({ url, status: 'loading' });
      setLoading(true);
      try {
        const response = await fetch(url, { signal: controller.signal }); if (!response.ok) throw new Error(tr('模型文件读取失败', 'Failed to read the model file'));
        const options = { signal: controller.signal, quality, progress: (text: string) => { if (!cancelled) setProgress(text); } };
        const group = name === 'assembly.json' ? await loadAssembly(await response.json(), options) : await loadModel(name || 'model.glb', await response.arrayBuffer(), options);
        if (cancelled || controller.signal.aborted) { group.traverse(o => { const object = o as { geometry?: { dispose(): void }; material?: { dispose(): void } | { dispose(): void }[] }; object.geometry?.dispose(); if (object.material) (Array.isArray(object.material) ? object.material : [object.material]).forEach(m => m.dispose()); }); if (!cancelled) { setError(tr('预览已取消，可点击重试', 'Preview cancelled. Click to retry')); callbacks.current.onPreview?.({ url, status: 'error', error: tr('预览已取消', 'Preview cancelled') }); } return; }
        const { grow, stance } = initialView(memory, !!shown.current);
        const meshes = engine.current!.setModel(group, keep, undefined, grow, stance);
        shown.current = name ?? '';
        if (appearanceRef.current) engine.current!.setAppearance(appearanceRef.current.background, appearanceRef.current.dark);
        callbacks.current.onMeshes?.(meshes);
        callbacks.current.onPackage?.(group.userData.scenePackage || null);
        callbacks.current.onPreview?.({ url, status: 'ready', identity: group.userData.previewIdentity });
      } catch (e) { if (!cancelled) { shown.current = ''; const message = controller.signal.aborted ? tr('预览已取消，可点击重试', 'Preview cancelled. Click to retry') : (e as Error).message; setError(message); callbacks.current.onMeshes?.([]); engine.current?.clearModel(); callbacks.current.onPreview?.({ url, status: 'error', error: message }); } }
      finally { if (!cancelled) setLoading(false); }
    }
    void load(); return () => { cancelled = true; controller.abort(); };
  }, [url, name, ready, quality, retry]);
  useEffect(() => { engine.current?.setOptions(options); }, [options, ready]);
  return <div className="viewport" aria-busy={loading}><div className="canvas-host" ref={host}/>{label && <span className="viewport-label">{label}</span>}
    {children}
    {!url && <div className="viewport-empty"><Box size={32}/><strong>{memory ? tr('暂无模型', 'No model yet') : tr('选择参考模型', 'Select a reference model')}</strong>
      <span>{memory ? tr('导入模型或描述零件', 'Import a model or describe a part') : tr('在文件中设置参考模型', 'Set a reference model in Files')}</span></div>}
    {loading && <div className="viewport-notice"><LoaderCircle className="spin" size={17}/>{progress}<button className="text-button" onClick={() => cancel.current?.abort()}>{tr('取消预览', 'Cancel preview')}</button></div>}
    {error && <div className="viewport-error"><AlertCircle size={22}/><strong>{tr('预览暂不可用', 'Preview unavailable')}</strong><p>{error}</p><button className="button" onClick={() => setRetry(n => n + 1)}>{tr('重试预览', 'Retry preview')}</button></div>}
    {ready && <OrientationWidget engine={ready}/>}
  </div>;
});
