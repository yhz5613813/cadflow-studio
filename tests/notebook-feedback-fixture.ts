import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { History } from '../server/history.js'
import { parametricRoutes } from '../server/parametric.js'
import { Store, jsonWrite } from '../server/storage.js'

const sha = (text: string) => createHash('sha256').update(text).digest('hex')

export function bridgePayload(record:object, notebook:boolean, delta=1, budget?:number) {
  return execFileSync(process.env.STUDIO_TEST_PYTHON ?? 'python3', ['-B','-c',`
import json, sys
import bridge
from bridge import capture_payload
record = json.load(sys.stdin)
preview = dict(allow_nan=False)
notebook = dict(ensure_ascii=False, indent=2)
container = record.get("native_tree", record)
limit = 2**21
for options in (preview, notebook):
    container["padding"] = ""
    original = json.dumps(record, **options).encode()
    assert capture_payload(record, **options) == original
    # Whitespace alone puts the launcher's normal encoding one byte over budget.
    container["padding"] = "x" * (limit + 1 - len(original))
    expected = json.dumps(record, **dict(options, indent=None, separators=(",", ":"))).encode()
    assert len(expected) <= limit and capture_payload(record, **options) == expected
# Drive the omission tests from the actual compact UTF-8 boundary.
options = ${notebook ? 'notebook' : 'preview'}
budget = ${budget ?? 'None'}
if budget is not None:
    bridge.MAX_CAPTURE_BYTES = limit = budget
compact = dict(options, indent=None, separators=(",", ":"))
container["padding"] = ""
container["padding"] = "x" * (limit + ${delta} - len(json.dumps(record, **compact).encode()))
sys.stdout.buffer.write(capture_payload(record, **options))
`], { cwd: new URL('../resources/parametric/',import.meta.url), input: JSON.stringify(record), maxBuffer: 3*1024*1024, encoding:'utf8' })
}

export async function notebookServer(firstTrim:boolean, mode:'overflow'|'compact'|'small'|'oversized'|'legacy'|'forged'|'invalid-size'|'fallback'='legacy') {
  const dir = await mkdtemp(join(tmpdir(), 'notebook-feedback-'))
  const store = new Store(dir)
  await store.init()
  const history = new History(store)
  const root = await store.createProject('fixture')
  const part = await store.createPart(root.id, 'plate')
  const notebook = join(store.workspace(part.id), 'parametric')
  await mkdir(notebook, { recursive: true })
  await writeFile(join(notebook, 'cylinder.py'), '# input')
  // The default exercises legacy omission feedback for the tool tests. Only
  // the resource budget is reduced, in an isolated bridge subprocess.
  const design = { version: 2, engine: 'Model', root: 'body', parameters: [], nodes: [{
    id: 'body', id_source: 'auto', label: 'Body', inputs: [], op: 'box', parameter_refs: {},
    params: { width: 10, depth: 12, height: 8 },
    frame: { origin: [0,0,0], x_axis: [1,0,0], y_axis: [0,1,0], z_axis: [0,0,1] },
  }] }
  const manifest = { schema_version:1, template:'cylinder', engine:'cadflow 0.2.0',
    source_sha256: sha('STEP'), notebook_sha256: sha('# input'), geometry_kind: 'surface',
    parameters:{}, saved_parameter_overrides:{}, parameter_overrides:{}, cells:[], timings:{}, volume_mm3:0,
    design_record: design, design_capture: { version: 1, analysis: 4, parameters: [], heading_ids: ['body'] },
    native_tree:{version:1,nodes:[],privatePath:dir,padding:''} }
  const source='parametric/exports/'+'0'.repeat(36)+'/cylinder.step'
  const overhead=Buffer.byteLength(JSON.stringify({template:'cylinder',source,preview:source,manifest,
    createdAt:new Date().toISOString(),sourceChangedDuringBuild:false}))-Buffer.byteLength(JSON.stringify(manifest))
  const delta=mode==='small' ? Buffer.byteLength(JSON.stringify(manifest))-2**21 : -overhead+(mode==='overflow' ? 1 : 0)
  if(mode==='fallback'){
    execFileSync(process.env.STUDIO_TEST_PYTHON ?? 'python3', ['-B','-c',`
import bridge, json, sys
from pathlib import Path
directory = Path(sys.argv[1])
bridge.MAX_CAPTURE_BYTES = 4096
bridge.write_build_record(directory/'record', Path('cylinder.step'), json.load(sys.stdin), directory/'receipt')
`,dir], { cwd:new URL('../resources/parametric/',import.meta.url), input:JSON.stringify({...manifest,
      native_tree:{...manifest.native_tree,padding:'x'.repeat(4096)}}) })
  }else{
    const payload = mode==='forged' ? JSON.stringify({...manifest,design_archive:null})
      : mode==='invalid-size' ? 'invalid'
      : mode==='oversized' ? bridgePayload(manifest,true,2048)
      : firstTrim ? bridgePayload({...manifest,design_capture:{version:1,analysis:4,parameters:[],
        ...(mode==='overflow' && {heading_ids:['body']}),
        patterns:[{op:'linear_pattern_rsolidlist',outputs:['first','next']}] }},true,1,2**21)
      : mode==='legacy' ? bridgePayload(manifest,true,1,2**21-overhead) : bridgePayload(manifest,true,delta)
    await writeFile(join(dir, 'record'), payload)
    await jsonWrite(join(dir,'receipt'),{'cylinder.step':sha(payload)})
  }
  const runtime = join(dir, 'runtime')
  await writeFile(runtime, `#!/bin/sh
echo "${dir}/private-runtime"
cp "${dir}/record" "$5/cylinder.build.json"
${mode==='invalid-size' ? 'dd if=/dev/zero of="$5/cylinder.build.json" bs=1 count=1 seek=67108864 2>/dev/null' : ''}
printf STEP > "$5/cylinder.step"
cp "${dir}/receipt" "$9"
`, { mode: 0o755 })
  await jsonWrite(join(dir, 'parametric-runtime.json'), { python: runtime })
  const app = express()
  app.use(express.json())
  let finished!: () => void
  const done = new Promise<void>(resolve => { finished = resolve })
  const manager = parametricRoutes(app, store, history, () => finished())
  const target = { id: part.id, partId: part.partId!, slug: part.slug!, name: part.name, revision: null, dirty: false }
  app.get('/api/projects/:id/target', async (_req, res) => {
    const current = (await history.publications(part.id))[0]
    res.json({ ...target, revision: current?.id ?? null, primarySource: current?.primarySource })
  })
  app.post('/api/projects/:id/constraint-review', async (_req, res) => {
    res.json({ revision: (await history.publications(part.id))[0]!.id, accepted: false, checks: [], references: ['Body'] })
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    project: root.id, target, dir, done, notebook, history,
    async close() {
      await manager.dispose()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    },
  }
}
