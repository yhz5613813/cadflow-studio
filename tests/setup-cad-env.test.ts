import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const skip = process.platform === 'win32' || !process.env.STUDIO_TEST_PYTHON;

test('setup updates only an older same-version CadFlow wheel and verifies it before registration', { skip }, t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cadflow setup-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = (name: string, content = '') => {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, { mode: 0o755 });
    return target;
  };
  const script = file('scripts/setup-cad-env.mjs');
  copyFileSync(new URL('../scripts/setup-cad-env.mjs', import.meta.url), script);
  file('resources/parametric/requirements.txt');
  file('resources/castudio-runtime/pyproject.toml');
  file('resources/castudio-runtime/castudio_runtime/editor/webui/index.html');
  const wheel = file('resources/cadflow-wheel/cadflow-1.2.3-10beta-cp312-cp312-win_amd64.whl');
  const marker = file('env/keep', 'preserved');
  const runtime = file('data/parametric-runtime.json', 'original');
  const metadata = file('cadflow-1.2.3.dist-info/METADATA', 'Name: cadflow\nVersion: 1.2.3\n');
  const build = file('cadflow-1.2.3.dist-info/WHEEL', 'Build: 9beta\n');
  const log = path.join(root, 'pip.json');
  // Run the actual metadata probe on temporary dist-info. Never forward pip or environment creation.
  const python = file('env/bin/python', `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('Python 3.12.1');
else if (args.includes('pip')) {
  fs.appendFileSync('pip.json', JSON.stringify(args));
  if (process.env.RESULT === 'fail') process.exit(1);
  if (process.env.RESULT === 'installed') fs.writeFileSync('cadflow-1.2.3.dist-info/WHEEL', 'Build: 10beta');
} else if (args.includes('-c')) {
  const code = args[args.indexOf('-c') + 1];
  if (code.includes('import cadflow as cad')) {
    if (code.includes('smooth_fillet')) fs.appendFileSync('surface', 'ok');
    else console.log('probe ok');
  } else {
    const child = require('node:child_process').spawnSync(process.env.STUDIO_TEST_PYTHON,
      ['-I', '-S', '-B', '-c', 'import sys; sys.path.insert(0, ".")\\n' + code, args.at(-1)], {stdio:'inherit'});
    process.exit(child.status ?? 1);
  }
} else process.exit(2);
`);
  function setup(result: string, ...flags: string[]) {
    return spawnSync(process.execPath, [script, '--python', python, '--env-dir', 'env', '--data-dir', 'data', ...flags],
      { cwd: root, encoding: 'utf8', env: { ...process.env, RESULT: result } });
  }

  const dry = setup('preview', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /9beta -> 10beta/);
  assert.match(dry.stdout, /--no-deps --force-reinstall/);
  assert.equal(existsSync(log), false);
  assert.equal(readFileSync(runtime, 'utf8'), 'original');

  for (const result of ['fail', 'stale', 'installed']) {
    writeFileSync(log, '');
    const run = setup(result);
    assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), ['-I', '-m', 'pip', 'install', '--no-index', '--no-deps', '--force-reinstall', wheel]);
    assert.equal(readFileSync(marker, 'utf8'), 'preserved');
    if (result === 'installed') {
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(JSON.parse(readFileSync(runtime, 'utf8')), { python });
      assert.equal(readFileSync(path.join(root, 'surface'), 'utf8'), 'ok');
    } else {
      assert.equal(run.status, 1);
      assert.match(run.stderr, result === 'fail' ? /wheel update/ : /post-install CadFlow build/);
      assert.equal(readFileSync(runtime, 'utf8'), 'original');
    }
  }

  writeFileSync(log, '');
  assert.equal(setup('reuse').status, 0);
  writeFileSync(build, 'Build: 11beta');
  assert.match(setup('newer').stderr, /Refusing CadFlow downgrade/);
  writeFileSync(build, 'Wheel-Version: 1.0');
  assert.match(setup('unknown').stderr, /Cannot identify/);
  file('cadflow-1.2.3.dist-info/direct_url.json', JSON.stringify({ url: new URL('file:///other/' + path.basename(wheel)).href }));
  assert.equal(setup('local').status, 0);
  writeFileSync(metadata, 'Name: cadflow\nVersion: 2.0.0\n');
  assert.match(setup('different').stderr, /differs from selected/);
  assert.equal(readFileSync(log, 'utf8'), '');
});
