import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { apiGuard } from '../server/app.js';
import { Builds } from '../server/builds.js';
import { Events } from '../server/events.js';
import { History } from '../server/history.js';
import { candidateViewsRoute } from '../server/reference-file.js';
import { HttpError, jsonWrite, Store } from '../server/storage.js';

test('candidate views use only the selected successful build and its unchanged STEP bytes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'candidate-test-'));
  const store = new Store(root);
  await store.init();
  const { id } = await store.createProject('target'), other = await store.createProject('reference');
  const history = new History(store);
  const builds = new Builds(store, history, new Events());
  const run = randomUUID(), stepPath = 'out/body.stp';
  const bytes = await fs.readFile(new URL('./fixtures/stepped-boss.step', import.meta.url));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const file = path.join(root, 'build-work', run, stepPath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
  const manifest = path.join(store.projectRoot(id), 'builds', run, 'run.json');
  const record = { id: run, state: 'succeeded', artifacts: [{ path: stepPath, size: bytes.length, hash: sha256 }] };
  await jsonWrite(manifest, record);
  await jsonWrite(path.join(root, 'parametric-runtime.json'), { python: process.execPath });
  const app = express();
  app.use('/api', apiGuard, express.json());
  const calls: string[][] = [], folders: string[] = [];
  const cameras: unknown[] = [];
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  let empty = false;
  let whileRendering: (() => Promise<unknown>) | undefined;
  candidateViewsRoute(app, store, builds, history, async (_, args, { cwd }) => {
    calls.push(args.slice(2));
    folders.push(cwd);
    assert.deepEqual(await fs.readFile(path.join(cwd, 'source.step')), bytes);
    if (args.at(-1) === 'detail') cameras.push(JSON.parse(await fs.readFile(path.join(cwd, 'camera.json'), 'utf8')));
    else await assert.rejects(fs.stat(path.join(cwd, 'camera.json')), { code: 'ENOENT' });
    if (whileRendering) await whileRendering();
    if (!empty) await fs.writeFile(path.join(cwd, 'views.png'), Buffer.from(pngBase64, 'base64'));
    return { code: 0, timedOut: false };
  });
  app.use((err: HttpError, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await builds.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/projects/';
  const post = (body: object, project = id, headers: Record<string,string> = {}) => fetch(base + project + '/candidate-views', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const request = { run, stepPath };
  const frame = { position: [12, -80, 30], target: [12, 0, 6], up: [0, 0, 1] };
  const parallel = { ...frame, height: 24 }, perspective = { ...frame, viewAngle: 32 };
  for (const camera of [undefined, frame, { ...parallel, viewAngle: 32 }, { ...parallel, height: 0 },
    { ...perspective, viewAngle: 151 }, { ...perspective, viewAngle: '15' }, { ...parallel, target: frame.position },
    { ...parallel, position: [12, 0, 80] }, { ...parallel, up: [0, 0, 0] }, { ...parallel, up: [1, 2] },
    { ...parallel, imagePath: 'untrusted.png' }])
    assert.equal((await post({ ...request, viewSet: 'detail', camera })).status, 400);
  assert.equal((await post({ ...request, camera: parallel })).status, 400);
  for (const bad of [{ run }, { stepPath }, { ...request, viewSet: 'left' }, { ...request, reference: other.id },
    { ...request, stepPath: '../body.step' }, { ...request, stepPath: 'C:/body.step' }, { ...request, stepPath: 'a.CATPart' }])
    assert.equal((await post(bad)).status, 400);
  assert.equal((await post(request, id, { origin: 'https://example.org' })).status, 403);
  assert.equal((await post(request, id, { 'sec-fetch-site': 'same-origin' })).status, 403);
  assert.equal((await post(request, other.id)).status, 404);
  assert.equal((await post({ run, stepPath: 'imports/body.step' })).status, 404);
  assert.equal(calls.length, 0);
  for (const [viewSet, layout] of Object.entries({
    primary: ['isometric', 'top', 'front', 'right'], opposite: ['opposite-isometric', 'bottom', 'back', 'left'],
  })) {
    const res = await post(viewSet === 'primary' ? request : { ...request, viewSet });
    assert.deepEqual(await res.json(), { run, stepPath, sha256, viewSet, views: { layout, pngBase64 } });
  }
  assert.deepEqual(calls, [['--candidate-views', 'primary'], ['--candidate-views', 'opposite']]);
  for (const camera of [parallel, perspective]) {
    const res = await post({ ...request, viewSet: 'detail', camera });
    assert.deepEqual(await res.json(), { ...request, sha256, viewSet: 'detail', camera, views: { layout: ['detail'], pngBase64 } });
  }
  assert.deepEqual(cameras, [parallel, perspective]);
  empty = true;
  assert.equal((await post(request)).status, 422);
  await fs.writeFile(file, Buffer.alloc(bytes.length));
  assert.equal((await post(request)).status, 409);
  await jsonWrite(manifest, { ...record, state: 'failed' });
  assert.equal((await post(request)).status, 404);
  assert.equal(calls.length, 5);
  // A notebook has no plain-build run. Only its published STEP can be rendered.
  empty = false;
  const publish = (base: string | null) => history.publish(id, {
    requestId: randomUUID(), primarySource: 'design.py', sources: ['design.py'], archive: 'builds/' + randomUUID(),
  }, new Map([[stepPath, bytes]]), base);
  await fs.writeFile(path.join(store.workspace(id), 'design.py'), '# sample');
  await fs.writeFile(path.join(store.workspace(id), 'private.step'), 'unpublished');
  const { id: revision } = await publish(null);
  const saved = { revision, stepPath, viewSet: 'detail', camera: perspective };
  assert.equal((await post({ ...saved, run })).status, 400);
  assert.equal((await post({ ...saved, stepPath: 'private.step' })).status, 404);
  assert.equal((await post(saved, other.id)).status, 409);
  await fs.writeFile(path.join(store.workspace(id), stepPath), 'later workspace draft');
  assert.deepEqual(await (await post(saved)).json(), { ...saved, sha256, views: { layout: ['detail'], pngBase64 } });
  await fs.writeFile(path.join(store.workspace(id), stepPath), bytes);
  whileRendering = () => publish(revision);
  assert.equal((await post(saved)).status, 409);
  assert.equal((await post(saved)).status, 409);
  assert.equal(calls.length, 7);
  for (const folder of folders) await assert.rejects(fs.stat(folder), { code: 'ENOENT' });
});
