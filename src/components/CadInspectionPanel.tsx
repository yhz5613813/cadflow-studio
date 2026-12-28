import { useEffect, useRef, useState } from 'react';
import type { Artifact } from '../../shared/types';
import { judgedCheck, type CadInspectionJob, type CadInspectionSource, type CadInspectionSummary } from '../../shared/cad-inspections';
import { request } from '../api';
import { cadInspectionMatches, cadMassKg, cadSourceKey } from './cad-inspection-state';
import './CadInspectionPanel.css';
import './FaceLegend.css';
import { InspectionPreview } from './CadInspectionPanelPreview';
import { tr } from '../../shared/i18n';

const numeric = (n: number | null | undefined) => typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString(undefined, { maximumSignificantDigits: 8 }) : tr('不可用', 'Unavailable');
const vector = (v: number[] | null | undefined) => v?.map(numeric).join(' / ') || tr('不可用', 'Unavailable');
const statusLabel = (): Record<string, string> => ({ queued: tr('排队中', 'Queued'), running: tr('计算中', 'Running'), succeeded: tr('已完成', 'Completed'), failed: tr('失败', 'Failed'), cancelled: tr('已取消', 'Cancelled') });
const measureLabel = (): Record<string, string> => ({
  surface_sample: tr('可见表面采样', 'Visible surface sample'), side: tr('图面相对位置', 'Relative position in view'),
  section: tr('剖面交点', 'Section intersection'), profile: tr('轮廓测距', 'Profile distance'), normal_angle: tr('法向偏角', 'Normal angle'), tangent: tr('接缝夹角', 'Seam angle'),
  plane_distance: tr('平面间距', 'Plane distance'), radius: tr('半径', 'Radius'), diameter: tr('直径', 'Diameter'), gap: tr('最小间隙', 'Minimum gap'),
  axis_angle: tr('轴线夹角', 'Axis angle'), axis_distance: tr('轴距', 'Axis distance'), alignment: tr('中心偏移', 'Center offset'),
});
const running = (job: CadInspectionJob) => ['queued', 'running'].includes(job.state);
const json = (value: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

function Properties({ value, density, title }: { value: CadInspectionSummary; density?: number; title: string }) {
  return <section className="cad-properties"><h4>{title}</h4><dl>
    <div><dt>{tr('材料体积 · mm³', 'Material volume · mm³')}</dt><dd>{numeric(value.material_valid ? value.material_volume_mm3 : null)}</dd></div>
    <div><dt>{tr('质量估算 · kg', 'Estimated mass · kg')}</dt><dd>{density === undefined ? tr('未设置密度', 'Density not set') : numeric(cadMassKg(value, density))}</dd></div>
    <div><dt>{value.surface_area_basis === 'material-union' ? tr('材料表面积', 'Material surface area') : tr('源几何表面积', 'Source geometry surface area')} · mm²</dt><dd>{numeric(value.surface_area_mm2)}</dd></div>
    <div><dt>{tr('质心 X / Y / Z · mm', 'Centroid X / Y / Z · mm')}</dt><dd>{vector(value.centroid_mm)}</dd></div>
    <div><dt>{tr('包围盒 X / Y / Z · mm', 'Bounding box X / Y / Z · mm')}</dt><dd>{vector(value.bbox_mm?.size)}</dd></div>
    <div><dt>{tr('源实体数量', 'Source solid count')}</dt><dd>{value.solid_count}</dd></div>
    <div><dt>{tr('实体体积直接求和 · mm³', 'Sum of solid volumes · mm³')}</dt><dd>{numeric(value.raw_solid_volume_sum_mm3)}</dd></div>
    <div><dt>{tr('重叠重复体积 · mm³', 'Overlapping volume · mm³')}</dt><dd>{numeric(value.overlap_volume_mm3)}</dd></div>
  </dl><p className={value.material_valid ? 'cad-check-ok' : 'cad-check-warning'}>{value.material_valid ? tr('材料并集通过有效性检查', 'Material union passed validity checks') : tr('未取得有效封闭材料实体，质量不可用', 'No valid closed material solid; mass unavailable')}</p>
  {value.warnings?.map((warning, i) => <p className="cad-check-warning" key={i}>{warning}</p>)}
  </section>;
}

export function CadInspectionPanel({ projectId, files, currentFile, currentHash, reference, context, preview, compare, changed }: {
  projectId: string; files: Artifact[]; currentFile?: string; currentHash?: string;
  reference?: { path: string; revision?: string; label?: string };
  context: (text: string) => void; preview: (path: string) => void;
  compare: (source: string, baseline: string) => void; changed: () => Promise<void>;
}) {
  const steps = files.filter(file => /\.(step|stp)$/i.test(file.name) && !file.path.startsWith('studio/cad-inspections/') && !file.path.startsWith('structural/'));
  const [source, setSource] = useState(steps.some(f => f.path === currentFile) ? currentFile! : steps[0]?.path || '');
  const [baseline, setBaseline] = useState(''), [density, setDensity] = useState('');
  const [jobs, setJobs] = useState<CadInspectionJob[]>([]), [selected, setSelected] = useState('');
  const [error, setError] = useState(''), [working, setWorking] = useState(false);
  const live = useRef(true), readEpoch = useRef(0), callbacks = useRef({ changed }); callbacks.current = { changed };
  const base = 'api/projects/' + encodeURIComponent(projectId) + '/cad-inspections';
  const row = jobs.find(job => job.id === selected) || jobs[0];
  const densityValue = density.trim() ? Number(density) : undefined;
  const densityValid = densityValue === undefined || (Number.isFinite(densityValue) && densityValue > 0 && densityValue <= 100000);
  const baselineSource: CadInspectionSource | undefined = baseline === '__reference__' && reference ? { path: reference.path, revision: reference.revision } : baseline ? { path: baseline } : undefined;
  const sourceRef = { path: source };
  const expectedHash = source === currentFile ? currentHash?.replace(/^sha256:/, '') : undefined;
  const matches = row && cadInspectionMatches(row, sourceRef, baselineSource, densityValue, expectedHash);
  const referenceAvailable = reference && /\.(step|stp)$/i.test(reference.path);

  useEffect(() => {
    live.current = true;
    let active = true, timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    const refresh = async () => {
      const epoch = readEpoch.current;
      try {
        const next = await request<CadInspectionJob[]>(base, { signal: abort.signal });
        if (!active) return;
        if (epoch === readEpoch.current) setJobs(next);
        timer = setTimeout(refresh, next.some(running) ? 1200 : 5000);
      } catch (e) { if (active) { setError((e as Error).message); timer = setTimeout(refresh, 5000); } }
    };
    void refresh();
    return () => { active = false; live.current = false; abort.abort(); clearTimeout(timer); };
  }, [base]);
  useEffect(() => { if (!source && steps.length) setSource(steps.find(f => f.path === currentFile)?.path || steps[0].path); }, [files, currentFile, source]);
  const completed = jobs.filter(j => j.state === 'succeeded').map(j => j.id).join('|');
  useEffect(() => { if (completed) void callbacks.current.changed().catch(() => {}); }, [completed]);

  const start = async () => {
    if (!source || !densityValid) return;
    setWorking(true); setError('');
    try {
      const job = await request<CadInspectionJob>(base, json({ source: sourceRef, baseline: baselineSource, density_kg_m3: densityValue, expected_source_hash: expectedHash }));
      if (live.current) { readEpoch.current++; setJobs(old => [job, ...old.filter(j => j.id !== job.id)]); setSelected(job.id); }
    } catch (e) { if (live.current) setError((e as Error).message); }
    finally { if (live.current) setWorking(false); }
  };
  const cancel = async (job: CadInspectionJob) => {
    setWorking(true); setError('');
    try { const value = await request<CadInspectionJob>(base + '/' + job.id + '/cancel', json({})); if (live.current) { readEpoch.current++; setJobs(old => old.map(j => j.id === value.id ? value : j)); } }
    catch (e) { if (live.current) setError((e as Error).message); }
    finally { if (live.current) setWorking(false); }
  };
  const result = row?.result, summary = result?.summary, prior = result?.baseline?.summary, difference = result?.comparison;
  const judged = result?.features?.checks.filter(judgedCheck) ?? [];
  const observations = (result?.features?.checks.length ?? 0) - judged.length;
  const deltaValid = difference?.status === 'succeeded' && difference.boolean_valid && difference.volume_balance_valid;
  const massCurrent = cadMassKg(summary, row?.density_kg_m3), massBefore = cadMassKg(prior, row?.density_kg_m3);
  const exportJSON = () => {
    if (!row?.result) return;
    const body = { source: row.source, baseline: row.baseline, createdAt: row.createdAt, density_kg_m3: row.density_kg_m3, mass_kg: massCurrent, baseline_mass_kg: massBefore, result: row.result };
    const url = URL.createObjectURL(new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a'); link.href = url; link.download = 'castudio-cad-inspection.json'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const modelLabel = (file: Artifact) => steps.some(other => other !== file && other.name === file.name)
    ? file.name + ' · ' + (file.detail || file.path.split('/').at(-2) || tr('项目根目录', 'Project root')) : file.name;
  return <div className="cad-inspection-panel">
    <section className="cad-inspection-setup">{baseline && <p>{tr('按文件坐标比较材料增减，请确保两个模型已对齐。', 'Material added and removed is compared in file coordinates; make sure both models are aligned.')}</p>}
      <div className="cad-inspection-inputs">
        <label>{tr('检查模型', 'Model to check')}<select aria-label={tr('CAD 检查模型', 'CAD check model')} value={source} onChange={e => setSource(e.target.value)}><option value="">{tr('选择 STEP 模型', 'Select STEP model')}</option>{steps.map(f => <option key={f.path} value={f.path} title={f.path}>{modelLabel(f)}</option>)}</select></label>
        <label>{tr('对比基准', 'Baseline')}<select aria-label={tr('CAD 对比基准', 'CAD comparison baseline')} value={baseline} onChange={e => setBaseline(e.target.value)}><option value="">{tr('只检查当前模型', 'Check current model only')}</option>{referenceAvailable && <option value="__reference__">{tr('已加载参考：', 'Loaded reference: ')}{reference.label || reference.path}{reference.revision ? tr('（历史版本）', ' (earlier version)') : ''}</option>}{steps.map(f => <option key={f.path} value={f.path} title={f.path}>{modelLabel(f)}</option>)}</select></label>
        <label>{tr('密度（kg/m³）', 'Density (kg/m³)')}<input aria-label={tr('质量估算密度', 'Density for mass estimate')} type="number" min="0.001" max="100000" placeholder={tr('可选，例如 2700', 'Optional, e.g. 2700')} value={density} onChange={e => setDensity(e.target.value)}/><small>{tr('仅用于估算质量', 'Used only to estimate mass')}</small></label>
      </div>
      {!densityValid && <p role="alert" className="form-error">{tr('密度需为大于 0、不超过 100000 的数值，或留空。', 'Density must be a number greater than 0 and at most 100000, or blank.')}</p>}
      <div className="build-actions"><button className="button primary" disabled={!source || !densityValid || working || jobs.some(running)} onClick={() => void start()}>{working ? tr('正在处理…', 'Working…') : baseline ? tr('检查并比较实体', 'Check and compare solids') : tr('检查 CAD 实体', 'Check CAD solids')}</button><span>{tr('检查尺寸、体积、表面积与质心', 'Checks dimensions, volume, surface area and centroid')}</span></div>
      {source && baselineSource && cadSourceKey(sourceRef) === cadSourceKey(baselineSource) && <small>{tr('正在对比同一文件', 'Comparing the same file')}</small>}
    </section>
    {error && <p className="form-error" role="alert">{error}</p>}
    <section className="cad-inspection-results"><div className="cad-inspection-heading"><h3>{tr('检查记录', 'Check history')}</h3><select disabled={!jobs.length} aria-label={tr('CAD 检查记录', 'CAD check history')} value={row?.id || ''} onChange={e => setSelected(e.target.value)}><option value="">{tr('暂无记录', 'No records')}</option>{jobs.map(job => <option key={job.id} value={job.id}>{new Date(job.createdAt).toLocaleString()} · {statusLabel()[job.state] || job.state}</option>)}</select></div>
      {row && <><div className="cad-inspection-run"><strong>{statusLabel()[row.state] || row.state}</strong><span>{row.source.path}{row.source.revision ? tr('（历史版本）', ' (earlier version)') : ''}</span>{running(row) && <button className="button" disabled={working} onClick={() => void cancel(row)}>{tr('取消检查', 'Cancel check')}</button>}</div>
        {!matches && <p className="cad-check-warning">{row.stale ? tr('原模型文件已变化，当前记录来自已冻结的历史几何。', 'The original model file has changed; this record comes from frozen earlier geometry. ') : tr('当前显示历史检查记录，与上方选择或密度不同。', 'Showing an earlier check record that differs from the selection or density above. ')}{tr('执行检查可生成新记录。', 'Run a check to create a new record.')}</p>}
        {row.error && <p className="form-error" role="alert">{row.error}</p>}
        {row.log && <details className="cad-inspection-log"><summary>{tr('计算详情', 'Computation details')}</summary><pre>{row.log}</pre></details>}
      </>}
      {row?.state === 'succeeded' && result && summary && <>
        {!!result.features?.checks.length && <details className="cad-local-checks" open>
          <summary>{[tr('局部复核', 'Local checks'),
            judged.length > 0 && `${judged.filter(c => c.status === 'pass').length} / ${judged.length}` + tr(' 通过', ' passed'),
            observations > 0 && tr(`${observations} 项仅测量`, `${observations} measurement only`)].filter(Boolean).join(' · ')}</summary>
          <div>{result.features.checks.map((c, i) => <article key={i}>
            <strong>{measureLabel()[String(c.request.kind)]} {String(c.request.annotation ?? '')}</strong>
            <b className={c.status === 'pass' ? 'cad-check-ok' : c.status === 'fail' ? 'form-error' : 'cad-check-warning'}>
              {c.request.kind === 'surface_sample'
                ? c.available ? tr('仅测量', 'Measurement only') : tr('未取得可靠交点', 'No reliable hit')
                : { pass: tr('通过', 'Pass'), fail: tr('不满足', 'Not met'), unknown: tr('待复核', 'Pending review') }[c.status]}
            </b>
            <span>{String(c.request.evidence ?? '')}</span>
            {c.depths && <span>{tr('进出深度 ', 'Entry/exit depth ')}{vector(c.depths)} mm{c.maxDeviation !== undefined && tr(' · 最大偏差 ', ' · max deviation ') + numeric(c.maxDeviation) + ' mm'}</span>}
            {c.actual !== undefined && <span>{tr('实测 ', 'Measured ')}{numeric(c.actual)} {c.unit}{c.deviation !== undefined && tr(' · 偏差 ', ' · deviation ') + numeric(c.deviation) + ' ' + c.unit}</span>}
            {c.point_mm && <span>{tr('交点 ', 'Hit ')}{vector(c.point_mm)} mm</span>}
            {c.normal && <span>{tr('外法向 ', 'Outward normal ')}{vector(c.normal)}</span>}
            {c.principal_curvatures_per_mm && <span>{tr('主曲率 ', 'Principal curvatures ')}{vector(c.principal_curvatures_per_mm)} mm⁻¹</span>}
            {c.curvature_reason && <span>{tr('此处无法可靠计算曲率。', 'Curvature unavailable at this point.')}</span>}
            {c.reason && <span>{c.reason}</span>}
          </article>)}</div>
        </details>}
        <InspectionPreview key={row.id} project={projectId} path={row.outputPath + '/source.step'} hash={row.source.sha256}/>
        {row.density_kg_m3 !== undefined && <p>{tr('本记录质量估算采用统一密度 ', 'Mass estimates in this record use a uniform density of ')}<strong>{numeric(row.density_kg_m3)} kg/m³</strong>{tr('。', '.')}</p>}
        <div className={'cad-property-columns' + (prior ? ' compared' : '')}>{prior && <Properties title={tr('基准模型', 'Baseline model')} value={prior} density={row.density_kg_m3}/>}<Properties title={prior ? tr('当前模型', 'Current model') : tr('CAD 属性', 'CAD properties')} value={summary} density={row.density_kg_m3}/></div>
        {difference && <section className="cad-material-difference"><h4>{tr('材料变化', 'Material change')}</h4>{deltaValid ? <>
          <dl><div><dt>{tr('增加材料 · mm³', 'Added material · mm³')}</dt><dd>{numeric(difference.excess_volume_mm3)}</dd></div><div><dt>{tr('减少材料 · mm³', 'Removed material · mm³')}</dt><dd>{numeric(difference.missing_volume_mm3)}</dd></div><div><dt>{tr('净体积变化 · mm³', 'Net volume change · mm³')}</dt><dd>{numeric(difference.volume_delta_mm3)}</dd></div><div><dt>{tr('质心移动 · mm', 'Centroid shift · mm')}</dt><dd>{numeric(difference.centroid_distance_mm)}</dd></div>{massCurrent !== null && massBefore !== null && <div><dt>{tr('质量变化 · kg', 'Mass change · kg')}</dt><dd>{numeric(massCurrent - massBefore)}</dd></div>}</dl>
          <p className="cad-check-ok">{tr('双向布尔差与体积平衡校验通过', 'Two-way Boolean difference and volume balance checks passed')}</p>
          <div className="build-actions">{difference.exported_files?.excess_material && <button className="button" onClick={() => preview(row.outputPath + '/' + difference.exported_files.excess_material)}>{tr('查看增加材料', 'View added material')}</button>}{difference.exported_files?.missing_material && <button className="button" onClick={() => preview(row.outputPath + '/' + difference.exported_files.missing_material)}>{tr('查看减少材料', 'View removed material')}</button>}<button className="button" onClick={() => compare(row.outputPath + '/source.step', row.outputPath + '/baseline.step')}>{tr('双视图比较模型', 'Compare models side by side')}</button></div>
        </> : <p className="cad-check-warning">{tr('材料差异未通过完整校验，不据此判断几何等价或材料变化。', 'The material difference did not pass full validation; do not use it to judge geometric equivalence or material change.')}</p>}{difference.warnings?.map((w, i) => <p className="cad-check-warning" key={i}>{w}</p>)}</section>}
        <details className="cad-inspection-bodies"><summary>{tr(`源文件中的 ${summary.bodies.length} 个实体`, `${summary.bodies.length} ${summary.bodies.length === 1 ? 'solid' : 'solids'} in the source file`)}</summary><p>{tr('实体编号仅用于当前文件；各实体体积可能重叠，材料总量使用上方并集结果。', 'Solid numbers apply only to this file; solid volumes may overlap, so total material uses the union result above.')}</p><div className="cad-table-scroll"><table><thead><tr><th>{tr('实体', 'Solid')}</th><th>{tr('封闭 / 有效', 'Closed / valid')}</th><th>{tr('体积 · mm³', 'Volume · mm³')}</th><th>{tr('质心 X / Y / Z · mm', 'Centroid X / Y / Z · mm')}</th></tr></thead><tbody>{summary.bodies.map(body => <tr key={body.id}><th>{body.id}</th><td>{body.closed ? tr('封闭', 'Closed') : tr('开放', 'Open')} / {body.valid ? tr('有效', 'Valid') : tr('无效', 'Invalid')}</td><td>{numeric(body.volume_mm3)}</td><td>{vector(body.centroid_mm)}</td></tr>)}</tbody></table></div></details>
        <div className="build-actions"><button className="button" onClick={exportJSON}>{tr('下载检查 JSON', 'Download check JSON')}</button><button className="button" onClick={() => context('请根据以下 CAD 内核检查结果分析设计差异。质量采用记录中的统一密度；无效或不可用的材料结果不能用于质量与几何等价判断。\n' + JSON.stringify({ source: row.source, baseline: row.baseline, density_kg_m3: row.density_kg_m3, result }, null, 2))}>{tr('加入对话草稿', 'Add to chat draft')}</button></div>
      </>}
    </section>
  </div>;
}
