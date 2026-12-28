import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { apiGuard } from '../server/app.js';
import { NativePlugins } from '../server/native-plugins.js';
import { referenceFileRoute } from '../server/reference-file.js';
import { HttpError, jsonWrite, Store } from '../server/storage.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const geometry = { summary: { solid_count: 1 }, inferences: { bore_candidate_faces: [] }, truncated: ['cylinders'] };

async function fixture(t: TestContext, ready = true) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'reference-test-'));
  const store = new Store(root);
  await store.init();
  const project = await store.createProject('Reference');
  const workspace = store.workspace(project.id);
  const before = await fs.readdir(workspace);
  await jsonWrite(path.join(root, 'parametric-runtime.json'), { python: process.execPath });
  const app = express(), plugins = new NativePlugins(root);
  const folders: string[] = [], inputs: string[] = [];
  app.use('/api', apiGuard);
  referenceFileRoute(app, store, plugins, 64, async (_, args, { cwd, output }) => {
    folders.push(cwd);
    assert.equal(path.basename(args[1]), 'reference_file.py');
    if (args[2] === '--check') return { code: ready ? 0 : 1, timedOut: false };
    const input = await fs.readFile(path.join(cwd, 'source.step'), 'utf8');
    inputs.push(input);
    output('private diagnostic ' + cwd);
    if (input !== 'broken') await jsonWrite(path.join(cwd, 'geometry.json'), geometry);
    if (input !== 'step') return { code: 1, timedOut: false };
    await fs.writeFile(path.join(cwd, 'views.png'), Buffer.from(png, 'base64'));
    return { code: 0, timedOut: false };
  });
  app.use((error: HttpError, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status || 500).json({ error: error.message });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/projects/';
  const post = async (name: string, bytes = 'step', extra?: string, id = project.id, headers?: HeadersInit) => {
    const body = new FormData();
    body.append('file', new Blob([bytes]), name);
    if (extra === 'file') body.append('file', new Blob(['other']), name);
    else if (extra) body.append(extra, '/private/other.step');
    const response = await fetch(base + id + '/reference-file', { method: 'POST', body, headers });
    return { status: response.status, body: await response.json() };
  };
  const clean = async () => {
    assert.deepEqual(await fs.readdir(workspace), before);
    assert.deepEqual(await store.project(project.id), project);
    for (const folder of folders) await assert.rejects(fs.stat(folder), { code: 'ENOENT' });
  };
  return { post, plugins, inputs, clean };
}

test('STEP attachment returns only measured data and ordered views, with no project changes', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.post('../private.STP'), { status: 200, body: {
    format: 'STEP', geometry, views: { layout: ['isometric', 'top', 'front', 'right'], pngBase64: png },
  } });
  const partial = await f.post('model.step', 'render failure');
  assert.equal(partial.status, 200);
  assert.equal(partial.body.views, null);
  assert.ok(partial.body.viewWarning);
  assert.deepEqual(partial.body.geometry, geometry);
  const failed = await f.post('model.step', 'broken');
  assert.equal(failed.status, 422);
  assert.equal(failed.body.code, 'REFERENCE_INSPECTION_FAILED');
  assert.doesNotMatch(JSON.stringify([partial, failed]), /private|castudio-reference-file-/);
  await f.clean();
});

test('reference route rejects paths, multiple files, invalid projects, extensions and sizes before inspection', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('p.step', 'step', 'path')).status, 400);
  assert.equal((await f.post('p.step', 'step', 'file')).status, 400);
  assert.equal((await f.post('p.step', 'step', undefined, 'missing')).status, 404);
  assert.equal((await f.post('p.CATProduct')).status, 400);
  assert.equal((await f.post('p.step', '')).status, 400);
  assert.equal((await f.post('p.step', 'x'.repeat(65))).status, 413);
  assert.deepEqual(f.inputs, []);
  assert.equal((await f.post('p.step', 'x'.repeat(64))).status, 200);
  await f.clean();
});

test('CATPart requires the enabled inspection plugin and uses only its STEP for views', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('p.CATPart')).body.code, 'CATIA_PLUGIN_REQUIRED');
  const structure = { bodies: [{ name: 'Body', features: [{ name: 'Pad.1', type: 'Pad' }] }], parameters: [], warnings: [] };
  const load = t.mock.method(f.plugins, 'load', async () => ({ provider: {} }));
  assert.equal((await f.post('p.CATPart')).body.code, 'CATIA_PLUGIN_OUTDATED');
  load.mock.mockImplementation(async () => { throw new HttpError(409, 'disabled'); });
  assert.equal((await f.post('p.CATPart')).body.code, 'CATIA_PLUGIN_REQUIRED');
  load.mock.mockImplementation(async () => ({ provider: {
    inspectReference: async ({ bytes }: { bytes: Buffer }) => {
      assert.equal(bytes.toString(), 'native bytes');
      return { step: Buffer.from('step'), structure: { ...structure, path: '/private', warnings: ['file /private/model.step'] } };
    },
  } }));
  const result = await f.post('p.catpart', 'native bytes');
  assert.equal(result.status, 200);
  assert.deepEqual(load.mock.calls[2].arguments, ['coserve-catia', true]);
  assert.deepEqual(result.body.native, { ...structure, warnings: ['[redacted]'] });
  assert.equal(result.body.format, 'CATPart');
  assert.equal(result.body.views.pngBase64, png);
  assert.deepEqual(f.inputs, ['step']);
  load.mock.mockImplementation(async () => ({ provider: { inspectReference: async () => ({
    step: Buffer.from('step'), structure: { ...structure, warnings: ['x'.repeat(65537)] },
  }) } }));
  const large = await f.post('p.CATPart');
  assert.deepEqual(large.body.native.bodies, []);
  assert.match(large.body.native.warnings[0], /省略|omitted/);
  load.mock.mockImplementation(async () => ({ provider: { inspectReference: async () => { throw new Error('private log'); } } }));
  const failed = await f.post('p.CATPart');
  assert.equal(failed.status, 422);
  assert.doesNotMatch(failed.body.error, /private log/);
  await f.clean();
});

test('foreign multipart and unavailable CAD runtime never reach the CATIA plugin', async t => {
  const f = await fixture(t, false);
  const load = t.mock.method(f.plugins, 'load');
  const attempts: HeadersInit[] = [{ origin: 'https://foreign.example' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }];
  for (const headers of attempts) {
    assert.equal((await f.post('p.CATPart', 'native', undefined, undefined, headers)).status, 403);
  }
  assert.equal((await f.post('p.CATPart')).body.code, 'CAD_RUNTIME_REQUIRED');
  assert.equal(load.mock.callCount(), 0);
  await f.clean();
});

test('only known native states select a localized error and no plugin text is returned', async t => {
  const f = await fixture(t);
  const load = t.mock.method(f.plugins, 'load', async () => ({ provider: {} }));
  for (const [state, code] of Object.entries({
    disabled: 'CATIA_PLUGIN_REQUIRED', unsupported: 'CATIA_UNSUPPORTED',
    installed: 'CATIA_CONNECTION_REQUIRED', 'not-installed': 'CATIA_CONNECTION_REQUIRED', 'invalid-path': 'CATIA_CONNECTION_REQUIRED',
    'wrong-instance': 'CATIA_INSTANCE_MISMATCH', 'session-mismatch': 'CATIA_INSTANCE_MISMATCH',
    busy: 'CATIA_BUSY', 'user-busy': 'CATIA_BUSY', 'name-conflict': 'CATIA_BUSY', 'license-unavailable': 'CATIA_LICENSE_UNAVAILABLE',
    'runtime-missing': 'CAD_RUNTIME_REQUIRED', timeout: 'REFERENCE_INSPECTION_FAILED', '/private/state': 'REFERENCE_INSPECTION_FAILED',
  })) {
    load.mock.mockImplementation(async () => ({ provider: { inspectReference: async () => {
      throw Object.assign(new HttpError(409, '/private/log'), { code: state });
    } } }));
    const result = await f.post('p.CATPart');
    assert.equal(result.body.code, code, state);
    assert.ok(result.body.error);
    assert.doesNotMatch(JSON.stringify(result.body), /private/);
  }
  await f.clean();
});
