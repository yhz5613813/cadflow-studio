import type { MeshMetrics } from '../../shared/measurements';
import type { MetricInput } from './mesh-metrics';
import { tr } from '../../shared/i18n';
export function measureInWorker(input: MetricInput, signal: AbortSignal): Promise<MeshMetrics> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./measurement.worker.ts', import.meta.url), { type: 'module' });
    const finish = (error?: Error, value?: MeshMetrics) => { clearTimeout(timeout); signal.removeEventListener('abort', abort); worker.terminate(); if (error) reject(error); else resolve(value!); };
    const abort = () => finish(new Error(tr('测量已取消', 'Measurement cancelled')));
    const timeout = setTimeout(() => finish(new Error(tr('测量超过 30 秒，请选择更小的部件或面', 'Measurement took over 30 s. Select a smaller part or face'))), 30000);
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = event => finish(event.data.error ? new Error(event.data.error) : undefined, event.data.result);
    worker.onerror = () => finish(new Error(tr('测量线程失败，请重试', 'Measurement worker failed. Try again')));
    try { worker.postMessage(input, [input.positions.buffer, input.indices.buffer]); } catch (error) { finish(error as Error); }
  });
}
