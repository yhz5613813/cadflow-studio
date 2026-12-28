import type { CadInspectionJob } from '../shared/cad-inspections';
import type { Part } from '../shared/types';
import { request } from './api';
import { tr } from '../shared/i18n';

export type StructuralRecord = {
  id: string; createdAt: string; sourceHash: string; state: string; error?: string; source: string;
  summary?: { minimum_safety_factor?: number | null; maximum_displacement_m?: number; maximum_von_mises_Pa?: number };
};
export type RecordTarget = { partId?: string; workspace?: 'check' | 'structural'; run?: string; sourceHash?: string };

export async function readConversationRecord(part: Part, target: RecordTarget) {
  const { run, sourceHash, workspace } = target;
  if (!target.partId || target.partId !== part.partId || !run || !/^[a-zA-Z0-9_-]+$/.test(run) || !sourceHash)
    throw new Error(tr('无法核实原零件或结果快照', 'Cannot verify the original part or result snapshot'));
  const base = 'api/projects/' + encodeURIComponent(part.id);
  const missing = new Error(tr('原记录已删除、无法读取或与快照不符', 'The original record was deleted, cannot be read, or does not match the snapshot'));
  if (workspace === 'check') {
    const job = await request<CadInspectionJob>(base + '/cad-inspections/' + run).catch(() => { throw missing; });
    if (job.id !== run || job.state !== 'succeeded' || job.source.sha256 !== sourceHash || !job.result?.features) throw missing;
    return { kind: workspace, job, checks: job.result.features.checks } as const;
  }
  if (workspace !== 'structural') throw missing;
  const job = await request<StructuralRecord>(base + '/structural/' + run).catch(() => { throw missing; });
  if (job.id !== run || job.state !== 'succeeded' || job.sourceHash !== sourceHash || !job.summary) throw missing;
  return { kind: workspace, job, summary: job.summary } as const;
}
