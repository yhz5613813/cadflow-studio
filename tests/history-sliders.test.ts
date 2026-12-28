import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { History } from '../server/history.js';
import { Store, jsonWrite } from '../server/storage.js';

test('restore keeps only saved sliders, preserving legacy values and the published entry', { skip: process.platform === 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'history-sliders-'));
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(async () => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    await fs.rm(root, { recursive: true, force: true });
  });
  const store = new Store(root);
  await store.init();
  const { id } = await store.createProject('slider history');
  const history = new History(store);
  const key = randomUUID().replaceAll('-', '').slice(0, 20);
  const params = path.join(root, '.castudio', 'sca', key, 'params.json');
  const python = path.join(root, 'resolve-key');
  await fs.writeFile(python, `#!/bin/sh\necho ${key}\n`, { mode: 0o755 });
  await jsonWrite(path.join(root, 'parametric-runtime.json'), { python });
  const dir = path.join(store.workspace(id), 'parametric');
  const program = path.join(dir, 'program.json');
  await fs.mkdir(dir);
  const source = 'parametric/part.py';
  await fs.writeFile(path.join(store.workspace(id), source), 'width = 20\nheight = 12\nflip = False\n');
  let base: string | null = null;
  async function publish(manifest: object) {
    const pointer = Buffer.from(JSON.stringify({ template: 'blank', manifest }));
    const revision = await history.publish(id, {
      requestId: randomUUID(), archive: 'parametric/exports/' + randomUUID(), primarySource: source, sources: [source],
    }, new Map(), base, new Map([['parametric/published.json', pointer]]));
    base = revision.id;
    return revision.id;
  }
  const unknown = await publish({});
  await jsonWrite(program, { template: 'blank', entry: 'old.py' });
  const effective = { width: 27, height: 12, flip: false };
  const legacy = await publish({ parameter_overrides: effective });
  await jsonWrite(program, { template: 'blank', entry: 'part.py' });
  const saved = { width: 27, flip: false };
  const partial = await publish({ parameter_overrides: effective, saved_parameter_overrides: saved });
  const empty = await publish({ parameter_overrides: {}, saved_parameter_overrides: {} });
  async function restore(revision: string) {
    const result = await history.restorePublication(id, revision, base!, randomUUID());
    base = result.id;
    assert.deepEqual(JSON.parse(await fs.readFile(program, 'utf8')), { template: 'blank', entry: 'part.py' });
  }
  await restore(partial);
  const read = async () => JSON.parse(await fs.readFile(params, 'utf8'));
  assert.deepEqual(await read(), { schema: 1, values: saved });
  const slider = `.castudio/sca/${key}/params.json`;
  const defaults = (await history.list(id)).find(r => r.kind === 'before-restore')!;
  assert.deepEqual(JSON.parse((await history.file(id, defaults.id, slider)).toString()), { schema: 1, values: {} });
  await restore(legacy);
  assert.deepEqual((await read()).values, effective);
  await jsonWrite(program, { template: 'blank', entry: 'other.py' });
  await publish({});
  await jsonWrite(params, { schema: 1, values: { height: 31 } });
  await restore(unknown);
  assert.deepEqual((await read()).values, { height: 31 });
  await restore(empty);
  await assert.rejects(fs.readFile(params), { code: 'ENOENT' });

  const a = await publish({ parameter_overrides: { width: 20, height: 12 }, saved_parameter_overrides: { width: 20 } });
  const b = await publish({ parameter_overrides: { width: 35, height: 12 }, saved_parameter_overrides: { width: 35 } });
  await jsonWrite(params, { schema: 1, values: { width: 47 } });
  const unpublished = await fs.readFile(params);
  await restore(a);
  assert.deepEqual((await read()).values, { width: 20 });
  const reopened = new History(new Store(root));
  const backup = (await reopened.list(id)).find(r => r.kind === 'before-restore')!;
  assert.ok((await reopened.compare(id, backup.id)).changes.some(change => change.path === slider));
  assert.equal((await reopened.diff(id, backup.id, slider)).before, unpublished.toString());
  assert.deepEqual(await reopened.file(id, backup.id, slider), unpublished);
  assert.deepEqual(await history.file(id, backup.id, 'parametric/published.json'), await history.file(id, b, 'parametric/published.json'));
  await restore(b);
  assert.deepEqual((await read()).values, { width: 35 });
});
