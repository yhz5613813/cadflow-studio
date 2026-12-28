import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Express, NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { tr } from '../shared/i18n.js';
import { NativePluginConflict, type NativePlugins } from './native-plugins.js';
import type { Builds } from './builds.js';
import type { History } from './history.js';
import { runProcess } from './process.js';
import { checkRelative, HttpError, jsonRead, type Store } from './storage.js';

const worker = fileURLToPath(new URL('../resources/parametric/reference_file.py', import.meta.url));
const layouts = {
  primary: ['isometric', 'top', 'front', 'right'],
  opposite: ['opposite-isometric', 'bottom', 'back', 'left'],
  detail: ['detail'],
};

type DetailCamera = {
  position: number[]; target: number[]; up: number[];
  height?: number; viewAngle?: number;
};

/** The camera looks from position toward target. The framing is either orthographic or perspective. */
function validCamera(camera: DetailCamera | undefined): camera is DetailCamera {
  if (!camera || Object.keys(camera).some(key => !['position', 'target', 'up', 'height', 'viewAngle'].includes(key))) return false;
  const { position, target, up, height, viewAngle } = camera;
  if (![position, target, up].every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite))) return false;
  const [x, y, z] = target.map((n, i) => n - position[i]);
  const [u, v, w] = up;
  const cross = Math.hypot(y*w - z*v, z*u - x*w, x*v - y*u);
  if (!Number.isFinite(cross) || cross <= 1e-10 * Math.hypot(x, y, z) * Math.hypot(u, v, w)) return false;
  return height !== undefined ? viewAngle === undefined && Number.isFinite(height) && height > 0
    : typeof viewAngle === 'number' && viewAngle >= 1 && viewAngle <= 150;
}

class ReferenceError extends HttpError {
  constructor(status: number, readonly code: string, message: string) { super(status, message); }
}

const runtimeRequired = () => new ReferenceError(422, 'CAD_RUNTIME_REQUIRED',
  tr('请先配置带 OCP 的参数化 CAD 环境。', 'Configure the parametric CAD environment with OCP first.'));
const inspectionFailed = () => new ReferenceError(422, 'REFERENCE_INSPECTION_FAILED',
  tr('参考件检查失败，请检查源文件和 CAD 环境。', 'Reference inspection failed. Check the file and CAD environment.'));

function catiaError(state: unknown) {
  switch (state) {
    case 'disabled':
      return new ReferenceError(409, 'CATIA_PLUGIN_REQUIRED', tr('请先安装并启用 CATIA 插件。', 'Install and enable the CATIA plugin first.'));
    case 'unsupported':
      return new ReferenceError(409, 'CATIA_UNSUPPORTED', tr('需要 Windows 和本机授权的 CATIA V5。', 'Requires Windows and a licensed local CATIA V5.'));
    case 'not-installed': case 'invalid-path': case 'installed':
      return new ReferenceError(409, 'CATIA_CONNECTION_REQUIRED', tr('请在插件设置中选择 CATIA 并启动所选版本。', 'Select CATIA in plugin settings and start the selected version.'));
    case 'session-mismatch': case 'wrong-instance':
      return new ReferenceError(409, 'CATIA_INSTANCE_MISMATCH', tr('请确认仅运行所选 CATIA 实例，且两个程序在同一登录会话中以相同权限运行。', 'Run only the selected CATIA instance and use the same Windows session and privilege level for both apps.'));
    case 'user-busy':
      return new ReferenceError(409, 'CATIA_BUSY', tr('CATIA 正在使用中。请在没有打开文档且 CATIA 位于后台时重试。', 'CATIA is in use. Retry with no documents open and CATIA in the background.'));
    case 'busy': case 'name-conflict':
      return new ReferenceError(409, 'CATIA_BUSY', tr('CATIA 正忙或已打开同名文档，请稍后重试。', 'CATIA is busy or a document with the same name is open. Try again later.'));
    case 'license-unavailable':
      return new ReferenceError(409, 'CATIA_LICENSE_UNAVAILABLE', tr('请检查 CATIA 许可和 STEP 转换权限。', 'Check the CATIA license and STEP translator entitlement.'));
    case 'runtime-missing': return runtimeRequired();
    case 'timeout':
      return new ReferenceError(504, 'REFERENCE_INSPECTION_FAILED', tr('CATIA 参考件检查超时。', 'CATIA reference inspection timed out.'));
    default: return inspectionFailed();
  }
}

function redactPath(_key: string, value: unknown) {
  return typeof value === 'string' && /(?:[a-z]:[\\/]|\\\\|(?:^|\s)\/\S+\/)/i.test(value) ? '[redacted]' : value;
}

async function outputSize(file: string) {
  try { return (await fs.stat(file)).size; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

async function inspectCatPart(plugins: NativePlugins, bytes: Buffer, limit: number) {
  const { provider } = await plugins.load('coserve-catia', true).catch(error => {
    if (error instanceof NativePluginConflict) throw new ReferenceError(409, 'CATIA_BUSY', error.message);
    if (error instanceof HttpError && [404, 409].includes(error.status)) throw catiaError('disabled');
    throw new ReferenceError(422, 'REFERENCE_INSPECTION_FAILED', tr('无法加载 CATIA 插件，请检查安装。', 'Could not load the CATIA plugin. Check its installation.'));
  });
  if (typeof provider.inspectReference !== 'function')
    throw new ReferenceError(409, 'CATIA_PLUGIN_OUTDATED', tr('请升级 CATIA 插件以读取参考件。', 'Upgrade the CATIA plugin to read reference parts.'));
  const result = await provider.inspectReference({ bytes }).catch(error => {
    if (error instanceof NativePluginConflict) throw new ReferenceError(409, 'CATIA_BUSY', error.message);
    throw catiaError(error?.code);
  });
  if (!Buffer.isBuffer(result?.step) || !result.step.length || result.step.length > limit) throw inspectionFailed();
  const { bodies, parameters, warnings } = result.structure ?? {};
  if (!Array.isArray(bodies) || !Array.isArray(parameters) || !Array.isArray(warnings)) throw inspectionFailed();
  const native = {
    bodies: bodies.map(({ name, features }) => ({ name, features: features.map(({ name, type }) => ({ name, type })) })),
    parameters: parameters.map(({ name, value }) => ({ name, value })),
    warnings,
  };
  const serialized = JSON.stringify(native, redactPath);
  if (Buffer.byteLength(serialized) > 64 * 1024) {
    return { step: result.step, native: { bodies: [], parameters: [], warnings: [tr('原生结构信息过大，已省略。', 'Native structure omitted because it exceeded the size limit.')] } };
  }
  return { step: result.step, native: JSON.parse(serialized) };
}

function requireHarness(req: Request) {
  if (req.get('origin') !== undefined || req.get('sec-fetch-site') !== undefined)
    throw new HttpError(403, tr('仅允许本机 Harness 访问。', 'Only the local Harness can access this endpoint.'));
}

/** Render one verified build artifact or the selected part's current immutable publication. */
export function candidateViewsRoute(app: Express, store: Store, builds: Builds, history: History, execute = runProcess) {
  app.post('/api/projects/:id/candidate-views', async (req, res) => {
    requireHarness(req);
    const { run, revision, stepPath, viewSet = 'primary', camera } = req.body ?? {};
    const published = run === undefined;
    if ((published ? typeof revision !== 'string' || !revision : typeof run !== 'string' || !run || revision !== undefined)
      || typeof stepPath !== 'string' || !/\.ste?p$/i.test(stepPath)
      || /[:\\]/.test(stepPath) || !['primary', 'opposite', 'detail'].includes(viewSet)
      || Object.keys(req.body).some(key => !['run', 'revision', 'stepPath', 'viewSet', 'camera'].includes(key)))
      throw new HttpError(400, tr('请选择构建或当前发布版本、STEP 产物和有效视图组。', 'Specify a build or current revision, a STEP artifact and a valid view set.'));
    if (viewSet === 'detail' ? !validCamera(camera) : camera !== undefined)
      throw new HttpError(400, tr('局部视图需要有效的相机位置、目标点、向上方向和取景范围。', 'Specify a valid camera position, target, up direction and framing for a detail view.'));
    checkRelative(stepPath);
    try {
      const id = req.params.id;
      const stale = () => new HttpError(409, tr('发布版本已变化，请重新选择。', 'The publication changed. Select it again.'));
      let bytes: Buffer;
      if (published) {
        const [current] = await history.publications(id);
        if (current?.id !== revision) throw stale();
        if (!current.formats.includes(stepPath)) throw new HttpError(404, tr('未发布该 STEP。', 'This STEP is not published.'));
        bytes = await history.file(id, revision, stepPath);
        if (bytes.length > 128 * 1024 * 1024) throw new HttpError(413, tr('STEP 超过 128 MB。', 'The STEP exceeds 128 MB.'));
      } else {
        bytes = await builds.file(id, run, stepPath);
      }
      const { views } = await renderFile(store, execute, bytes, { viewSet, camera });
      if (published && (await history.publications(id))[0]?.id !== revision) throw stale();
      if (!views) throw new HttpError(422, tr('候选视图生成失败或过大，请检查取景范围。', 'Candidate view unavailable or too large. Check the framing.'));
      res.json({ run, revision, stepPath, sha256: createHash('sha256').update(bytes).digest('hex'), viewSet, camera, views });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(422, tr('无法读取候选模型或视图。', 'Could not read candidate model or views.'));
    }
  });
}

/** Inspect one attachment without importing it into the project or changing the active part. */
export function referenceFileRoute(app: Express, store: Store, plugins: NativePlugins, limit: number, run = runProcess) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: limit, files: 1, fields: 0 } }).single('file');
  app.post('/api/projects/:id/reference-file', async (req: Request, res: Response, next: NextFunction) => {
    // Harness sends server-side multipart. Never accept a browser upload to the native reader.
    requireHarness(req);
    await store.project(String(req.params.id));
    upload(req, res, error => {
      if (!error) return next();
      next(new HttpError(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400, error.code === 'LIMIT_FILE_SIZE'
        ? tr('文件不能超过 128 MB', 'Files cannot exceed 128 MB')
        : tr('请仅上传一个参考件文件。', 'Upload exactly one reference file.')));
    });
  }, async (req: Request, res: Response) => {
    const file = req.file;
    if (!file?.size || !/\.(step|stp|catpart)$/i.test(file.originalname))
      throw new HttpError(400, tr('请选择非空的 STEP、STP 或 CATPart 文件。', 'Choose a nonempty STEP, STP or CATPart file.'));
    const catia = /\.catpart$/i.test(file.originalname);
    res.json(await renderFile(store, run, file.buffer, catia ? { plugins, limit } : {}));
  }, (error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (error instanceof HttpError && !(error instanceof ReferenceError)) return next(error);
    const failure = error instanceof ReferenceError ? error : inspectionFailed();
    res.status(failure.status).json({ code: failure.code, error: failure.message });
  });
}

async function renderFile(store: Store, run: typeof runProcess, bytes: Buffer,
  options: { viewSet?: keyof typeof layouts; camera?: DetailCamera } | { plugins: NativePlugins; limit: number }) {
    const catia = 'plugins' in options;
    const viewSet = catia ? undefined : options.viewSet;
    const runtime = await jsonRead<{ python?: string } | null>(path.join(store.root, 'parametric-runtime.json'), null)
      .catch(() => { throw runtimeRequired(); });
    if (typeof runtime?.python !== 'string' || !path.isAbsolute(runtime.python))
      throw runtimeRequired();
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'castudio-reference-file-'));
    const python = runtime.python;
    const execute = (...args: string[]) => run(python, ['-B', worker, ...args], { cwd, timeout: args[0] === '--check' ? 30000 : 120000, output: () => {} })
      .catch(() => { throw runtimeRequired(); });
    try {
      if (catia) {
        const check = await execute('--check');
        if (check.code !== 0 || check.timedOut) throw runtimeRequired();
      }
      const converted = catia ? await inspectCatPart(options.plugins, bytes, options.limit) : undefined;
      await fs.writeFile(path.join(cwd, 'source.step'), converted?.step ?? bytes, { mode: 0o600 });
      if (!catia && options.camera) await fs.writeFile(path.join(cwd, 'camera.json'), JSON.stringify(options.camera), { mode: 0o600 });
      const result = viewSet ? await execute('--candidate-views', viewSet) : await execute();
      const image = path.join(cwd, 'views.png');
      const size = await outputSize(image);
      let views = null;
      if (result.code === 0 && !result.timedOut && size && size <= 4 * 1024 * 1024) {
        const png = await fs.readFile(image);
        if (png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && png.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) {
          views = { layout: layouts[viewSet ?? 'primary'], pngBase64: png.toString('base64') };
        }
      }
      if (viewSet) return { views };
      const report = path.join(cwd, 'geometry.json');
      const reportSize = await outputSize(report);
      if (!reportSize && result.code === 3) throw runtimeRequired();
      if (!reportSize || reportSize > 128 * 1024)
        throw new ReferenceError(422, 'REFERENCE_INSPECTION_FAILED', tr('参考件几何检查失败或结果过大。', 'Reference geometry inspection failed or exceeded the output limit.'));
      const geometry = JSON.parse(await fs.readFile(report, 'utf8'), redactPath);
      const info = { format: catia ? 'CATPart' : 'STEP', geometry, native: converted?.native };
      return { ...info, views, ...(!views && { viewWarning: tr('四视图生成失败或图片过大，仅返回几何检查结果。', 'Four-view rendering failed or exceeded the image limit. Only inspection results are available.') }) };
    } finally {
      await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
        .catch(() => { throw new ReferenceError(500, 'REFERENCE_INSPECTION_FAILED', tr('参考件临时文件清理失败。', 'Could not remove temporary reference files.')); });
    }
}
