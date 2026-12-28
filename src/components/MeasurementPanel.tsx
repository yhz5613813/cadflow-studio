import { useEffect, useRef, useState } from 'react';
import type { ReviewAnchor } from '../../shared/types';
import { measurementDifference, type Measurement, type MeasurementDocument, type MeshMetrics } from '../../shared/measurements';
import { api } from '../api';
import { tr } from '../../shared/i18n';
const number = (n: number | null) => n === null ? tr('不可用', 'n/a') : Number(n.toPrecision(7)).toLocaleString(undefined, { maximumSignificantDigits: 7 });
const entity = (a: ReviewAnchor) => a.kind === 'step-face' ? tr(`STEP 面 #${a.faceIndex}`, `STEP face #${a.faceIndex}`) : a.kind === 'triangle' ? tr(`三角面 #${a.triangleIndex}`, `Triangle #${a.triangleIndex}`) : tr('部件', 'Part');
const label = (r: Measurement) => `${r.anchor.name} · ${entity(r.anchor)} · ${new Date(r.createdAt).toLocaleString()}`;
const limitation = '显示网格计算；不含自相交、壳体嵌套或实体干涉验证，不是 CAD 内核认证。代数体积可能因方向或多壳体抵消，不能直接当作材料用量或质量。';
export function MeasurementPanel({ projectId, anchor, busy, measure, currentFile, currentHash, context }: {
  projectId: string; anchor: ReviewAnchor | null; busy: boolean;
  measure: (anchor: ReviewAnchor, signal: AbortSignal) => Promise<MeshMetrics>;
  currentFile?: string; currentHash?: string; context: (text: string) => void;
}) {
  const [doc, setDoc] = useState<MeasurementDocument | null>(null), [current, setCurrent] = useState<Measurement | null>(null), [selected, setSelected] = useState('');
  const [baseline, setBaseline] = useState(''), [error, setError] = useState(''), [working, setWorking] = useState(false), [calculating, setCalculating] = useState(false);
  const controller = useRef<AbortController | null>(null), sequence = useRef(0);
  const anchorKey = anchor ? JSON.stringify([anchor.file, anchor.sourceHash, anchor.profile, anchor.meshKey, anchor.kind, anchor.faceIndex, anchor.triangleIndex]) : '';
  useEffect(() => {
    let live = true; void api.measurements(projectId).then(d => { if (live) setDoc(d); }).catch(e => { if (live) setError(e.message); });
    return () => { live = false; sequence.current++; controller.current?.abort(); };
  }, [projectId]);
  useEffect(() => { sequence.current++; controller.current?.abort(); setCurrent(null); setCalculating(false); }, [anchorKey]);
  const rows = doc?.measurements || [], displayed = (selected ? rows.find(r => r.id === selected) : undefined) || current || rows.at(-1), before = rows.find(r => r.id === baseline && r.id !== displayed?.id);
  useEffect(() => { if (baseline && baseline === displayed?.id) setBaseline(''); }, [baseline, displayed?.id]);
  const difference = before && displayed ? measurementDifference(before, displayed) : null;
  const calculate = async () => {
    if (!anchor) return; controller.current?.abort(); const abort = new AbortController(); controller.current = abort;
    const generation = ++sequence.current; setCalculating(true); setError('');
    try { const metrics = await measure(anchor, abort.signal); if (generation === sequence.current) { setCurrent({ id: 'current', createdAt: new Date().toISOString(), anchor: structuredClone(anchor), metrics }); setSelected(''); } }
    catch (e) { if (generation === sequence.current) setError((e as Error).message); }
    finally { if (generation === sequence.current) setCalculating(false); }
  };
  const save = async () => {
    if (!current || !doc) return; setWorking(true); setError('');
    try { const value = await api.saveMeasurement(projectId, doc.etag, current); setDoc(value); setSelected(value.measurements.at(-1)!.id); setCurrent(null); }
    catch (e) { setError((e as Error).message); } finally { setWorking(false); }
  };
  const report = displayed && { version: 1, projectId, exportedAt: new Date().toISOString(), method: 'browser-preview-mesh', lengthUnit: displayed.anchor.units || 'model-unit', cadKernelVerified: false, limitation, measurement: displayed, baseline: before, difference };
  const download = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })); const link = document.createElement('a');
    link.href = url; link.download = 'cadflow-mesh-inspection.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const unit = displayed?.anchor.units || tr('模型单位', 'model units');
  return <div className="build-panel measurement-panel">
    <section><h3>{tr('测量当前选择', 'Measure current selection')}</h3><p>{anchor ? `${anchor.name} · ${entity(anchor)}` : tr('先选部件或面', 'Select a part or face first')}</p><div className="build-actions"><button className="button primary" disabled={!anchor || calculating || working} onClick={() => void calculate()}>{calculating ? tr('正在计算…', 'Calculating…') : tr('测量当前选择', 'Measure current selection')}</button>{calculating && <button className="button" onClick={() => controller.current?.abort()}>{tr('取消测量', 'Cancel measurement')}</button>}<button className="button" disabled={!current || !doc || busy || working || calculating} onClick={() => void save()}>{tr('保存检查记录', 'Save inspection record')}</button></div><small>{tr('按原始装配位置计算，忽略拆分显示与剖切效果。每次选择最多 25 万个三角面；相同坐标顶点按精确相等合并。', 'Computed at the original assembly positions, ignoring exploded views and section cuts. Up to 250,000 triangles per selection; vertices with identical coordinates are merged by exact equality.')}</small></section>
    {error && <p className="form-error" role="alert">{error}</p>}
    <section><h3>{tr('检查结果', 'Inspection results')}</h3><select aria-label={tr('选择测量记录', 'Select a measurement record')} value={displayed?.id || ''} onChange={e => setSelected(e.target.value === 'current' ? '' : e.target.value)}><option value="">{tr('暂无记录', 'No records yet')}</option>{current && <option value="current">{tr('当前测量 · 尚未保存', 'Current measurement · not saved')}</option>}{rows.map(r => <option key={r.id} value={r.id}>{label(r)}</option>)}</select>
      {displayed && <>
        <p><strong>{displayed.anchor.name} · {entity(displayed.anchor)}</strong><small>{displayed.anchor.file}</small></p>
        <table className="parameter-history"><tbody>
          <tr><th>{tr(`包围盒尺寸（${unit}）`, `Bounding box size (${unit})`)}</th><td>{displayed.metrics.size.map(number).join(' × ')}</td></tr>
          <tr><th>{tr(`表面积（${unit}²）`, `Surface area (${unit}²)`)}</th><td>{number(displayed.metrics.surfaceArea)}</td></tr>
          <tr><th>{tr(`代数体积（${unit}³）`, `Signed volume (${unit}³)`)}</th><td>{number(displayed.metrics.signedVolume)}</td></tr>
          <tr><th>{tr('三角面 / 合并后顶点', 'Triangles / merged vertices')}</th><td>{displayed.metrics.triangles} / {displayed.metrics.vertices}</td></tr>
          <tr><th>{tr('边相连区域', 'Edge-connected regions')}</th><td>{displayed.metrics.components}</td></tr>
          {([[tr('边界边', 'Boundary edges'), 'boundaryEdges'], [tr('非流形边', 'Non-manifold edges'), 'nonManifoldEdges'], [tr('方向冲突边', 'Orientation conflicts'), 'orientationConflicts'], [tr('非流形顶点', 'Non-manifold vertices'), 'nonManifoldVertices'], [tr('退化三角面', 'Degenerate triangles'), 'degenerateTriangles'], [tr('重复三角面', 'Duplicate triangles'), 'duplicateTriangles']] as const).map(([title, key]) => <tr key={key}><th>{title}</th><td className={displayed.metrics[key] ? 'error-text' : ''}>{displayed.metrics[key]}</td></tr>)}
        </tbody></table>
        <small>{displayed.metrics.signedVolume === null ? tr('未满足封闭且定向一致的网格条件，不提供封闭体积。', 'The mesh is not closed and consistently oriented, so no enclosed volume is given.') : tr('通过边连接、顶点邻域与方向检查；仍需检查自相交和壳体关系。', 'Passed edge connectivity, vertex neighborhood and orientation checks; self-intersection and shell relations still need checking.')}</small><small>{tr(limitation, 'Computed on the display mesh; no self-intersection, nested-shell or solid interference checks, and not certified by a CAD kernel. Signed volume can cancel out across orientations or multiple shells and cannot be used directly as material amount or mass.')}</small>
        <details><summary>{tr('测量来源', 'Measurement source')}</summary><code>{displayed.anchor.sourceHash}</code><code>{displayed.anchor.profile}</code><small>{displayed.metrics.method} · {new Date(displayed.createdAt).toLocaleString()}</small><small>{displayed.anchor.file !== currentFile || !currentHash ? tr('未核对当前模型版本', 'Not checked against the current model version') : displayed.anchor.sourceHash === currentHash ? tr('与当前模型文件摘要一致', 'Matches the current model file digest') : tr('模型内容已变化，显示历史测量', 'The model has changed; showing a historical measurement')}</small></details>
        <label>{tr('对比基准', 'Baseline')}<select aria-label={tr('测量对比基准', 'Measurement baseline')} value={baseline} onChange={e => setBaseline(e.target.value)}><option value="">{tr('不对比', 'No comparison')}</option>{rows.filter(r => r.id !== displayed.id).map(r => <option value={r.id} key={r.id}>{label(r)}</option>)}</select></label>
        {before && <><small>{tr('请核对基准、范围与精度', 'Check the baseline, scope and precision')}</small>{difference ? <table className="parameter-history"><thead><tr><th>{tr('指标', 'Metric')}</th><th>{tr('基准 → 当前', 'Baseline → current')}</th><th>{tr('变化', 'Change')}</th></tr></thead><tbody>{[
          ...difference.size.map((value, i) => ({ name: tr(`${['X', 'Y', 'Z'][i]} 尺寸 · mm`, `${['X', 'Y', 'Z'][i]} size · mm`), value })), { name: tr('面积 · mm²', 'Area · mm²'), value: difference.surfaceArea }, ...(difference.signedVolume ? [{ name: tr('代数体积 · mm³', 'Signed volume · mm³'), value: difference.signedVolume }] : []),
        ].map(({ name, value }) => <tr key={name}><th>{name}</th><td>{number(value.before)} → {number(value.after)}</td><td>{number(value.delta)}<small>{value.percent === null ? tr('基准为零', 'Baseline is zero') : `${number(value.percent)}%`}</small></td></tr>)}</tbody></table> : <p>{tr('两份记录均须使用毫米', 'Both records must use millimeters')}</p>}</>}
        <div className="build-actions"><button className="button" onClick={download}>{tr('导出检查报告', 'Export inspection report')}</button><button className="button" onClick={() => context(`请检查以下预览网格测量结果。它不是 CAD 内核验证，不要把代数体积直接当作材料体积。先核对文件摘要和选择范围，再决定是否需要精确几何检查。\n${JSON.stringify(report, null, 2)}`)}>{tr('加入对话草稿', 'Add to chat draft')}</button>{displayed.id !== 'current' && <button className="button" disabled={busy || working || !doc} onClick={async () => { setWorking(true); setError(''); try { setDoc(await api.deleteMeasurement(projectId, doc!.etag, displayed.id)); setSelected(''); if (baseline === displayed.id) setBaseline(''); } catch (e) { setError((e as Error).message); } finally { setWorking(false); } }}>{tr('删除记录', 'Delete record')}</button>}</div>
      </>}
      <button className="text-button" disabled={working} onClick={async () => { setError(''); try { setDoc(await api.measurements(projectId)); } catch (e) { setError((e as Error).message); } }}>{tr('刷新记录', 'Refresh records')}</button><small>{tr('误删可从项目历史恢复', 'Deleted records can be restored from project history')}</small>
    </section>
  </div>;
}
