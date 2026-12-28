import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { History } from './history.js';
import { HttpError } from './storage.js';
import type { CadInspectionJob } from '../shared/cad-inspections.js';
import { canonicalRow } from '../shared/constraint-rows.js';

type Check = { title: string; actual: string; status: 'pass' | 'fail' | 'unknown' };
function measure(workerData: object): Promise<Check[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./constraint-review.mjs', import.meta.url), { workerData, execArgv: [] });
    const timer = setTimeout(() => { void worker.terminate(); reject(Error('复核超时')); }, 60000);
    worker.once('message', result => { resolve(result); void worker.terminate(); });
    worker.once('error', reject);
    worker.once('exit', () => { clearTimeout(timer); reject(Error('复核中断')); });
  });
}

export async function reviewPublication(history: History, project: string, requestId: string, rows: string[],
  inspect: (run: string) => Promise<CadInspectionJob>) {
  if (!requestId || typeof requestId !== 'string' || !Array.isArray(rows) || !rows.length ||
    rows.length > 512 || rows.some(row => typeof row !== 'string' || !row.trim() || row.length > 4096))
    throw new HttpError(400, '确认清单无效');
  const [current, prior] = await history.publications(project);
  if (!current || current.requestId !== requestId || current.restoredFrom)
    throw new HttpError(409, '发布版本已变化');
  const numeric = rows.filter(row => !row.includes('【参考】'));
  const references = rows.filter(row => row.includes('【参考】'));
  const steps = current.formats.filter(path => /\.st(?:ep|p)$/i.test(path));
  let sha256: string | undefined;
  let checks: Check[] = [];
  if (numeric.length) {
    try {
      if (steps.length !== 1) throw Error('缺少唯一 STEP');
      const bytes = await history.file(project, current.id, steps[0]);
      sha256 = createHash('sha256').update(bytes).digest('hex');
      const pin = current.inspection?.sha256 === sha256 ? current.inspection : undefined;
      const inspection = pin && await inspect(pin.run).catch(() => undefined);
      const old = prior?.formats.filter(path => /\.st(?:ep|p)$/i.test(path));
      const previous = old?.length === 1 && numeric.some(row => canonicalRow(row).includes('不变'))
        ? await history.file(project, prior.id, old[0]).catch(() => undefined) : undefined;
      checks = await measure({ bytes, rows: numeric, pin, inspection, previous });
    } catch (error) {
      console.warn('约束复核未完成', (error as Error).message);
      checks = numeric.map(title => ({ title, status: 'unknown', actual: '未取得 STEP 实测数据' }));
    }
  }
  if ((await history.publications(project))[0]?.id !== current.id) throw new HttpError(409, '复核期间版本已变化');
  const failed = checks.filter(c => c.status === 'fail').length;
  const unknown = checks.filter(c => c.status === 'unknown').length;
  const accepted = checks.length > 0 && !failed && !unknown && !references.length;
  return { revision: current.id, sha256, accepted, passed: checks.length - failed - unknown, failed, unknown,
    checks, references, conclusion: failed ? '存在不满足项，需修正后复核' : unknown ? '仍有未验证项，不能宣称验收通过'
      : references.length ? '参考项待核对' : '数值约束全部标称吻合' };
}
