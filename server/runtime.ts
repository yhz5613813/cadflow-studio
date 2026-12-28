import path from 'node:path';
import os from 'node:os';
import type { RuntimeProbe } from '../shared/types.js';
import { parseDesignRecord } from '../shared/design-record.js';
import { HttpError, jsonRead, jsonWrite } from './storage.js';
import { runProcess } from './process.js';
import { tr } from '../shared/i18n.js';
export type CadFlowProbe = RuntimeProbe & { designRecord: boolean; designRecordVersion?: 2 };

const probeScript = `import json,platform
r={"python":True,"version":platform.python_version(),"platform":platform.system()+"/"+platform.machine(),"cadflow":False}
try:
 import cadflow as cad
 r["cadflowVersion"]=str(getattr(cad,"__version__","unknown"))
 with cad.Model() as model:
  volume=model.box(2,3,4).volume
  if not abs(volume-24.0)<=1e-7: raise RuntimeError("CadFlow box volume smoke check failed")
 r["cadflow"]=True
except Exception as e:
 r["error"]=type(e).__name__+": "+str(e)
else:
 try:
  with cad.Model() as model:
   native=cad.design_record(model.box(cad.var("W",2),3,4))
  with cad.GraphSession():
   box=cad.make_box_rsolid(cad.var("W",2),3,4)
  records=[native,cad.design_record(box)]
  json.dumps(records,allow_nan=False)
  r["records"]=records
 except Exception as e:
  r["error"]=type(e).__name__+": "+str(e)
print("STUDIO_RUNTIME="+json.dumps(r,ensure_ascii=True))
`;

function hasDesignRecords(records: unknown): boolean {
  if (!Array.isArray(records) || records.length !== 2) return false;
  return records.every((value, i) => {
    const record = parseDesignRecord(value);
    if (!record || record.engine !== (i ? 'GraphSession' : 'Model') || record.nodes.length !== 1) return false;
    const node = record.nodes[0];
    return node.op === (i ? 'make_box_rsolid' : 'box') && node.params.width === 2 && node.direct_parameters?.width === 'W';
  });
}

export class Runtime {
  constructor(private root: string) {}
  async config(): Promise<{ executable: string }> { return jsonRead(path.join(this.root, 'runtime.json'), { executable: process.env.STUDIO_PYTHON || (process.platform === 'win32' ? 'python' : 'python3') }); }
  async probe(value?: unknown): Promise<CadFlowProbe> {
    const executable = value === undefined ? (await this.config()).executable : value;
    if (typeof executable !== 'string' || executable.length > 2048 || /[\0\r\n]/.test(executable) || (!path.isAbsolute(executable) && !['python', 'python3'].includes(executable))) throw new HttpError(400, tr('填写 Python 可执行文件的绝对路径，或 python / python3；不要填写命令参数', 'Enter the absolute path of the Python executable, or python / python3; do not add command arguments'));
    let output = '';
    const base = { executable, python: false, cadflow: false, designRecord: false, checkedAt: new Date().toISOString() };
    try {
      const result = await runProcess(executable, ['-I', '-B', '-X', 'utf8', '-u', '-c', probeScript], { cwd: os.tmpdir(), timeout: 20000, output: text => { output = (output + text).slice(-32000); } });
      if (result.timedOut) return { ...base, message: tr('运行环境检查超过 20 秒', 'Runtime check took longer than 20 seconds') };
      if (result.code !== 0) return { ...base, message: tr(`解释器退出码 ${result.code}：${output.slice(-3000)}`, `Interpreter exit code ${result.code}: ${output.slice(-3000)}`) };
      const line = output.split(/\r?\n/).reverse().find(line => line.startsWith('STUDIO_RUNTIME='));
      if (!line) return { ...base, message: tr('解释器没有返回有效检测结果', 'The interpreter returned no valid check result') };
      const probe = JSON.parse(line.slice('STUDIO_RUNTIME='.length));
      if (probe.python !== true || typeof probe.cadflow !== 'boolean') throw new Error(tr('无效检测结果', 'Invalid check result'));
      const designRecord = probe.cadflow && hasDesignRecords(probe.records);
      const status = !probe.cadflow ? tr('Python 可用，CadFlow 内核不可用', 'Python available, CadFlow kernel unavailable')
        : designRecord ? tr('CadFlow 内核和 design_record v2 检查通过', 'CadFlow kernel and design_record v2 checks passed')
          : tr('CadFlow 内核可用，design_record v2 检查未通过', 'CadFlow kernel available, design_record v2 check failed');
      const message = typeof probe.error === 'string' ? status + ' — ' + probe.error : status;
      return { ...base, python: true, version: probe.version, platform: probe.platform, cadflow: probe.cadflow,
        cadflowVersion: probe.cadflowVersion, designRecord, designRecordVersion: designRecord ? 2 : undefined, message: message.slice(0, 4000) };
    } catch (error) { return { ...base, message: tr(`无法启动解释器：${(error as Error).message}`, `Could not start the interpreter: ${(error as Error).message}`) }; }
  }
  async save(executable: unknown) { const probe = await this.probe(executable); if (!probe.python) throw new HttpError(422, probe.message); await jsonWrite(path.join(this.root, 'runtime.json'), { executable: probe.executable }); return probe; }
}
