import assert from 'node:assert/strict';
import test from 'node:test';
import { readConversationRecord } from '../src/conversation-record';

const plate = { id: 'root', partId: 'original', name: 'PLATE', slug: 'default' };

test('open the exact PLATE check after republishing, never substitute another result', async t => {
  const records = new Map(['old', 'new'].map(id => [id, {
    id, state: 'succeeded', source: { sha256: id }, stale: id === 'old',
    result: { features: { checks: [{ status: id === 'old' ? 'pass' : 'fail' }] } },
  }]));
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const job = records.get(url.split('/').pop()!);
    return job ? Response.json(job) : new Response(null, { status: 404 });
  });
  const open = (run: string, sourceHash = run, partId = plate.partId) =>
    readConversationRecord(plate, { partId, workspace: 'check', run, sourceHash });
  const latest = await open('new'), old = await open('old');
  assert(latest.kind === 'check' && latest.checks[0].status === 'fail');
  assert(old.kind === 'check' && old.job.stale && old.checks[0].status === 'pass');
  await assert.rejects(open('new', 'old'), /快照不符/);
  await assert.rejects(open('old', 'old', 'replacement'), /无法核实/);
  records.delete('old');
  await assert.rejects(open('old'), /已删除/);
});

test('two structural runs on one snapshot have independent results', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const id = url.split('/').pop();
    return Response.json({ id, sourceHash: 'same', state: 'succeeded', summary: { minimum_safety_factor: id === 'a' ? 2 : 0.5 } });
  });
  for (const run of ['b', 'a']) {
    const result = await readConversationRecord(plate, { partId: plate.partId, workspace: 'structural', run, sourceHash: 'same' });
    assert(result.kind === 'structural');
    assert.equal(result.summary.minimum_safety_factor, run === 'a' ? 2 : 0.5);
  }
});
