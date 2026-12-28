import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import os from 'node:os';
import test from 'node:test';
import { catpartSource } from '../server/experimental-catpart.js';

test('workbench selects only bounded non-rational spline sets, without single-grid authority', async () => {
  const bytes=Buffer.from('published multi-face STEP');
  const input={root:os.tmpdir(),bytes,source:'current.step',archive:'builds/01234567-abcd-9876-6543-0123456789ab',revision:'set'};
  const frame={origin:[0,0,0],x_axis:[1,0,0],y_axis:[0,1,0],z_axis:[0,0,1]};
  const node={frame,id_source:'auto',parameter_refs:{}};
  async function read(count:number,extra:object={},mode?:'cycle'|'duplicate'|'shared') {
    const leaves=Array.from({length:count},(_,i)=>({...node,id:'s'+i,op:'bezier_surface',inputs:[],
      params:{points:[[[i,0,0],[i,2,1]],[[i+1,0,0],[i+1,2,1]]],...(i===0 ? extra : {})}}));
    const sew={...node,id:'join',op:'sew',inputs:leaves.map(n=>n.id),params:{tolerance:1e-6}};
    if (mode==='cycle') sew.inputs.push(sew.id);
    if (mode==='duplicate') sew.inputs.push(leaves[0].id);
    const nodes=[...leaves,sew];
    if (mode==='shared') {
      // A small ordered DAG can expand into billions of sheet occurrences.
      for (let i=0;i<48;i++) nodes.push({...sew,id:'join'+i,inputs:nodes.slice(-2).map(n=>n.id)});
    }
    const design_record={version:2,engine:'Model',root:nodes.at(-1)!.id,parameters:[],nodes};
    const record={engine:'cadflow',source_sha256:createHash('sha256').update(bytes).digest('hex'),design_status:'captured',design_record};
    return catpartSource({...input,readPublished:async()=>Buffer.from(JSON.stringify(record))});
  }
  for (const n of [2,3,4,8,12,16,32]) {
    const source=await read(n);
    assert.equal(source?.kind,'surface');
    assert.equal(source?.sheetPaths?.length,n);
    assert.equal(source?.referenceSurface,undefined);
    assert.equal(source?.referenceInputs.size,0);
  }
  assert.equal(await read(1),undefined);
  assert.equal((await read(1982))?.sheetPaths?.length,1982);
  assert.equal(await read(1983),undefined);
  for (const mode of ['cycle','duplicate','shared'] as const) assert.equal(await read(2,{},mode),undefined);
  assert.equal(await read(2,{weights:[[1,1],[1,2]]}),undefined);
});
