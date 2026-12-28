import test from 'node:test';
import assert from 'node:assert/strict';
import type { Face } from '../src/scene/changes';
import { orientationReview, plate, sourceChecks, splitConfirmed, verify } from '../src/scene/requirements';

test('a scalar inspection cannot certify a visual shape or position on the same row', () => {
  const rows = ['按钮 · 直径 8 mm（照片推断位于主轴左侧）', 'Photo shows an oval boss · height 8 mm',
    '凸台 · 高度 8 mm（相对基准面 A）', '左侧孔 · 直径 8 mm【附图1 左上起 X10% Y20%】', 'Photo 1 · diameter 8 mm'];
  const readings = new Map(rows.map(row => [row, { ok: true, values: ['8 mm'] }]));
  const check = () => verify(rows, undefined, undefined, [], readings);
  assert.deepEqual(check().map(r => r.status), ['unknown', 'unknown', 'pass', 'pass', 'pass']);
  readings.set(rows[0], { ok: false, values: ['9 mm'] });
  assert.equal(check()[0].status, 'fail');
});

test('a slot needs inward semicircles and both tangent sides, independent of seam and target', () => {
  const faces: Face[] = [];
  for (const y of [10,37]) {
    faces.push({ mesh:0, face:faces.length, low:[1,y===10?7:37,2], high:[8,y===10?10:40,8],
      surface:{kind:'cylinder',axis:[1,0,0],point:[0,y,5],center:[4.5,y,5],radius:3,inward:true,partial:true,sweep:Math.PI} });
  }
  for (const z of [2,8]) faces.push({ mesh:0, face:faces.length,low:[1,10,z],high:[8,37,z],
    surface:{kind:'plane',normal:[0,0,z===2?1:-1],offset:z===2?z:-z} });
  const check = () => verify(['腰形孔数量1处','长圆槽数量为2条'],undefined,undefined,faces).map(r=>r.status);
  assert.deepEqual(check(),['pass','fail']);
  const arc = faces[0].surface;
  if (arc.kind !== 'cylinder') throw Error();
  arc.sweep = Math.PI/2;
  assert.deepEqual(check(),['unknown','unknown']);
  faces.push({...faces[0],face:4,low:[1,7,5]});
  faces[0].high[2] = 5;
  assert.deepEqual(check(),['pass','fail']);
  faces.splice(2,1);
  assert.deepEqual(check(),['unknown','unknown']);
});

test('a capped boss needs a supporting shoulder, not a loose cylinder or fillet', () => {
  const faces: Face[] = [
    {mesh:0,face:0,low:[-4,-4,2],high:[4,4,13],surface:{kind:'cylinder',radius:4,axis:[0,0,1],point:[0,0,0],center:[0,0,7.5],inward:false}},
    {mesh:0,face:1,low:[-4,-4,13],high:[4,4,13],surface:{kind:'plane',normal:[0,0,1],offset:13}},
    {mesh:0,face:2,low:[-20,-15,2],high:[20,15,2],surface:{kind:'plane',normal:[0,0,1],offset:2}},
  ];
  const check = () => verify(['圆柱凸台数量1个'],undefined,undefined,faces)[0].status;
  assert.equal(check(),'pass');
  const wall = faces[0].surface;
  if (wall.kind !== 'cylinder') throw Error();
  wall.partial = true;
  assert.equal(check(),'unknown');
  wall.partial = false;
  faces.pop();
  assert.equal(check(),'unknown');
});

test('independent spans and through walls, including units, changed dimensions and unrelated features', () => {
  const faces: Face[] = [];
  for (const axis of [0,1,2]) for (const offset of [0,[7,90,63][axis]]) {
    const low: [number,number,number] = [0,0,0], high: typeof low = [7,90,63], normal: typeof low = [0,0,0];
    low[axis] = high[axis] = offset; normal[axis] = 1;
    faces.push({mesh:0,face:faces.length,low,high,surface:{kind:'plane',normal,offset}});
  }
  for (const y of [13,49]) faces.push({mesh:0,face:faces.length,low:[0,y-4,8],high:[7,y+4,16],
    surface:{kind:'cylinder',center:[3.5,y,12],axis:[1,0,0],point:[0,y,12],radius:4,inward:true}});
  const rows = ['整体 · 长度 9 cm','板件 · 宽度 61 mm','主体 · 厚度 7 mm','通孔 · 数量 2 个','通孔 · 直径 8 mm','侧壁孔 · 直径 8 mm'];
  assert.deepEqual(verify(rows,undefined,undefined,faces).map(r=>r.status),['pass','fail','pass','pass','pass','unknown']);
  faces.at(-1)!.high[0] = 5;
  assert.equal(verify([rows[4]],undefined,undefined,faces)[0].status,'unknown');
});

test('world spans are remeasured after a rebuild and never applied to local lengths', () => {
  const faces: Face[] = [0,23,70].map((x,face) => ({mesh:0,face,low:[x,0,0],high:[x,90,20],surface:{kind:'plane',normal:[1,0,0],offset:x}}));
  const rows = ['整体 · 沿 X 轴总长 8 cm','槽 · 沿 X 轴总长 80 mm','Y 轴总长 90 mm'];
  const states = () => verify(rows,undefined,undefined,faces).map(r=>r.status);
  assert.deepEqual(states(),['fail','unknown','unknown']);
  faces[2].high[0] = faces[2].low[0] = 80;
  assert.deepEqual(states(),['pass','unknown','unknown']);
  faces[1].mesh = 1;
  assert.equal(states()[0],'unknown');
});

test('shaft dimensions bind to axial position, compare both ends and reject partial walls', () => {
  const faces: Face[] = [];
  for (const x of [-42,-30,-15,15,30,42]) faces.push({mesh:0,face:faces.length,low:[x,-10,-10],high:[x,10,10],surface:{kind:'plane',normal:[1,0,0],offset:x}});
  for (const [x,end,r] of [[-42,-30,4],[-30,-15,6],[-15,15,10],[15,30,6],[30,42,5]])
    faces.push({mesh:0,face:faces.length,low:[x,-r,-r],high:[end,r,r],surface:{kind:'cylinder',axis:[1,0,0],point:[0,0,0],center:[(x+end)/2,0,0],radius:r,inward:false}});
  const rows = ['中段轴径：20 mm','单侧轴肩的长度为 15 mm','两侧轴端的直径为 8 mm','轴端长度 12 mm','直径 12 mm'];
  assert.deepEqual(verify(['中间轴段 · 半径 10 mm','两侧相邻轴段长度（每侧）15 mm','两端最外伸出段直径 8 mm',
    '中间段 · 长度 30 mm','中间段 · 长度 31 mm','中间轴段长度约 30 mm'],undefined,undefined,faces)
    .map(c => c.status),['pass','pass','fail','pass','fail','unknown']);
  assert.deepEqual(verify(rows, undefined, undefined, faces).map(r => r.status), ['pass','pass','fail','pass','unknown']);
  assert.deepEqual(verify(['轴线沿 X 轴方向水平放置','轴线沿 Y 轴方向水平放置','轴线沿 X 轴方向且带键槽'],
    undefined,undefined,faces).map(r=>r.status),['pass','fail','unknown']);
  const shorter = faces.filter((_,i) => ![0,5,6,10].includes(i));
  assert.deepEqual(verify(['中段外圆直径 20 mm','两端轴向长度 15 mm','轴肩长度 15 mm'],undefined,undefined,shorter).map(r=>r.status),['pass','pass','unknown']);
  const eccentric = structuredClone(faces);
  const end = eccentric[10].surface;
  if (end.kind === 'cylinder') end.center[1] = 1;
  assert.ok(verify(rows,undefined,undefined,eccentric).every(r=>r.status === 'unknown'));
  const wall = faces[6].surface;
  if (wall.kind === 'cylinder') wall.partial = true;
  assert.ok(verify(rows, undefined, undefined, faces).every(r => r.status === 'unknown'));
});

function flange(count = 8, angleError = 0) {
  const faces: Face[] = [];
  for (const z of [0, 20]) faces.push({ mesh: 0, face: faces.length, low: [-82.5,-82.5,z], high: [82.5,82.5,z],
    surface: { kind: 'plane', normal: [0,0,1], offset: z } });
  function cylinder(x: number, y: number, radius: number, inward: boolean) {
    faces.push({ mesh: 0, face: faces.length, low: [x-radius,y-radius,0], high: [x+radius,y+radius,20],
      surface: { kind: 'cylinder', axis: [0,0,1], center: [x,y,10], point: [x,y,0], radius, inward } });
  }
  cylinder(0,0,82.5,false);
  if (count) cylinder(0,0,40,true);
  for (let i = 0; i < count; i++) {
    const angle = 2*Math.PI*i/count + (i === 1 ? angleError : 0);
    cylinder(62.5*Math.cos(angle),62.5*Math.sin(angle),9,true);
  }
  return plate(faces);
}

const rows = ['保持法兰外径和板厚不变', '中心孔直径 80 mm', '分度圆直径 125 mm', '均布 8 个 Ø18 mm 安装孔'];
test('an unresolved inspected face cannot pass by matching preview geometry', () => {
  const row = '外径 165 mm';
  assert.equal(verify([row],flange())[0].status, 'pass');
  const readings = new Map([[row, { values: [], reason: 'No matching anchor for a' }]]);
  assert.equal(verify([row],flange(),undefined,[],readings)[0].status, 'unknown');
});

test('a drawing pin is evidence, never part of a dimension', () => {
  const rect = splitConfirmed(['【参考】轮廓【附图3 左上起 X5.0% Y20.0% W90.0% H45.0%】'])
  assert.deepEqual(rect.references,[{title:'轮廓',evidence:{image:3,x:5,y:20,width:90,height:45}}])
  const mixed = splitConfirmed(['【参考】圆角参照样品【附图2 左上起 X40.0% Y50.0%】','外径 165 mm']);
  assert.deepEqual(mixed.references, [{title:'圆角参照样品', evidence:{image:2,x:40,y:50}}]);
  assert.deepEqual(mixed.numeric,['外径 165 mm']);
  assert.deepEqual(sourceChecks(['【参考】壁厚 5 mm'], []), []);
  const row = '外径 165 mm【附图1 左上起 X35.0% Y42.0%】';
  const [reading] = verify([row], flange());
  assert.equal(reading.status, 'pass');
  assert.equal(reading.title, '外径 165 mm');
  assert.deepEqual(reading.evidence, {image:1,x:35,y:42});
  assert.deepEqual(sourceChecks(['外径 165 mm'], [row]), []);
  assert.equal(verify([row.replace('35.0','135')],flange())[0].status, 'unknown');
});
test('rotating the whole pattern leaves sizes intact but moves the angular datum', () => {
  const pattern = flange()!;
  assert.match(orientationReview(rows, pattern)!, /角向未指定/);
  assert.equal(orientationReview([...rows, '角向自由'], pattern), undefined);
  assert.equal(orientationReview([...rows, '首孔中心位于 X 正向'], pattern), undefined);
  for (const h of pattern.ring) h.angle += Math.PI / 180;
  const checks = verify(['分度圆直径 125 mm','均布 8 个 Ø18 mm 安装孔','首孔中心位于 X 正向',
    '首孔中心相对 X 正向 1°','首孔中心相对 X 正向顺时针 1°','安装孔径 18 ± 0.2 mm','孔径 18 ± 0.2 mm'],pattern);
  assert.deepEqual(checks.map(c=>c.status), ['pass','pass','fail','pass','fail','pass','unknown']);
  assert.match(checks[2].actual,/1\.0908 mm/);
  pattern.ring[2].diameter = 18.3;
  assert.deepEqual(verify(['安装孔径 18 ± 0.2 mm'],pattern)[0].faces,[pattern.ring[2].face]);
});
test('comments do not duplicate confirmed dimensions or supply a verdict', () => {
  assert.deepEqual(sourceChecks(['center_through_hole | 基准 Z 轴 | 中心通孔直径 80 mm | 用户确认 | 已确认',
    'rim | 原点 | 外径 165 mm | 用户确认 | 已确认'], ['中心通孔直径 80 mm']), ['外径 165 mm']);
  assert.deepEqual(sourceChecks(['直径 80 mm — 用户确认；以半径 40 mm 建模', '高度 30 mm — 用户确认',
    '实心无孔 — 用户确认；不添加孔或移除特征', '外径 165 mm — 用户确认'], ['直径 80 mm', '高度 30 mm', '实心无孔']), ['外径 165 mm']);
  assert.deepEqual(sourceChecks(['外径、板厚、中心通孔直径为用户确认的独立参数，基体与通孔同轴沿 Z，底面中心在原点，依据：用户确认建模要求，状态：已确认',
    '安装孔组在分度圆上均布，首孔位于 X 正向，依据：用户确认建模要求，状态：已确认', '需核对安装间隙'], rows), ['需核对安装间隙']);
  const checks = sourceChecks(['中心孔直径80mm，状态：已确认','外径 165 mm，依据：图纸，状态：已确认','外径165mm','高度 30 mm，状态：已确认'], rows);
  assert.deepEqual(checks,['外径 165 mm','高度 30 mm']);
  assert.deepEqual(verify(checks,flange()).map(x=>x.status),['pass','fail']);
});
test('checks through walls and the positive X datum of the bolt circle', () => {
  const checks = ['上述 8 个安装孔均贯穿板厚', '首孔中心位于 X 正向'];
  assert.deepEqual(verify(checks,flange()).map(r=>r.status), ['pass','pass']);
  assert.equal(verify(checks,flange(6))[0].status, 'fail');
  const rotated = flange()!;
  for (const h of rotated.ring) h.angle += Math.PI / 8;
  assert.equal(verify(checks,rotated)[1].status, 'fail');
});
test('a solid cylinder has no bore before drilling', () => {
  const solid = flange(0);
  assert.deepEqual(verify(['直径 165 mm', '高度 20 mm', '实心无孔', '中心通孔直径 80 mm'], solid).map(r => r.status),
    ['pass','pass','pass','fail']);
  assert.deepEqual(verify(['无孔', '中心通孔直径 80 mm', '外径和高度保持不变'], flange(), solid).map(r => r.status),
    ['fail','pass','pass']);
});
test('checks nominal geometry against the previous version and confirmed values', () => {
  assert.deepEqual(verify(rows, flange(), flange(4)).map(r => r.status), ['pass','pass','pass','pass']);
  assert.deepEqual(verify(rows, flange(8, 0.04)).map(r => r.status), ['unknown','pass','pass','fail']);
  assert.deepEqual(verify(['中心孔直径 82 mm', '分度圆直径 120 mm', rows[3], '保持强度'], flange(4)).map(r => r.status),
    ['fail','fail','fail','unknown']);
  assert.ok(verify(rows, undefined).every(r => r.status === 'unknown'));
  assert.deepEqual(verify(['最小净距≥13.5 mm', '最小净距≥14 mm'], flange()).map(r => r.status), ['pass', 'fail']);
});

test('qualified round dimensions are measured independently of wording, target and drawing size', () => {
  const model = flange(6)!;
  const labels = ['法兰外径 16.5 cm','法兰盘厚度 20 mm','盘厚 2 cm','安装孔直径 18 mm',
    '螺栓孔数量 6 个','安装孔分布圆直径 125 mm','圆盘中心孔径 8 cm','安装孔 Ø18 mm',
    '法兰外径 165.1 mm ±0.2 mm','安装孔半径 9 mm'];
  assert.deepEqual(verify(labels,model).map(r=>r.status), labels.map(()=>'pass'));
  assert.deepEqual(verify(['盘厚 21 mm','螺栓孔径 18.3 mm','法兰外径 166 mm','安装孔数量 4 个',
    '安装孔直径约 18 mm','法兰外径 165','侧壁安装孔直径 18 mm','盘厚 20 mm 且孔径 18 mm'],model)
    .map(r=>r.status),['fail','fail','fail','fail','unknown','unknown','unknown','unknown']);
  model.ring[3].diameter = 18.2;
  const [bad,within] = verify(['安装孔直径 18 mm','安装孔直径 18 ± 0.25 mm'],model);
  assert.equal(bad.status,'fail');
  assert.deepEqual(bad.faces,[model.ring[3].face]);
  assert.equal(within.status,'pass');
  model.circle = undefined;
  assert.equal(verify(['安装孔直径 18 mm'],model)[0].status,'unknown');
  assert.equal(verify(['安装孔直径 18 mm'],flange(0))[0].status,'fail');
});

test('STEP on a stepped mounting body verifies local geometry without matching by requested value', async () => {
  const { readFile } = await import('node:fs/promises');
  const { createRequire } = await import('node:module');
  const { readFaces } = await import('../src/scene/changes');
  const occt = await createRequire(import.meta.url)('occt-import-js')();
  const bytes = await readFile(new URL('./fixtures/stepped-boss.step', import.meta.url));
  const model = occt.ReadStepFile(bytes, null);
  const faces = readFaces(model.meshes.map((m: any) => ({ positions: m.attributes.position.array,
    normals: m.attributes.normal.array, index: m.index.array, faces: m.brep_faces })));
  const rows = ['中心孔 · 贯通直径 12 mm','安装孔组 · 孔中心距 72 mm','安装孔 · 贯通直径 6 mm',
    '中心圆形台阶 · 外圆直径 28 mm','基体与安装耳 · 厚度 7 mm','安装孔 · 直径 9 mm',
    '安装孔组 · 中心连线方向相对 +X 正向逆时针角 0°','安装孔组 · 分度圆直径 7.2 cm','安装孔 · 数量 2 个',
    '安装孔 · 孔径 12 mm','局部 · 直径 12 mm','中心凸台 · 高度 11 mm'];
  const check = (input: Face[]) => verify(rows, plate(input), undefined, input).map(r => r.status);
  assert.deepEqual(check(faces), ['pass','pass','pass','pass','pass','fail','pass','pass','pass','fail','unknown','pass']);
  assert.ok(check([...faces, {...faces[0],mesh:2}]).every(s => s === 'unknown'));
  const hole = faces.find(f => f.surface.kind === 'cylinder' && f.surface.inward && f.high[2] === 7)!;
  assert.equal(check([...faces,hole])[1], 'unknown');
});

test('English rows verify like their Chinese counterparts and keep their wording', () => {
  const english = ['Keep flange outer diameter and plate thickness unchanged', 'Center hole · diameter 80 mm', 'Bolt circle · diameter 125 mm', 'Evenly spaced 8 × Ø18 mm mounting holes'];
  assert.deepEqual(verify(english, flange(), flange(4)).map(r => r.status), ['pass','pass','pass','pass']);
  assert.deepEqual(verify(english, flange(8, 0.04)).map(r => r.status), ['unknown','pass','pass','fail']);
  assert.deepEqual(verify(english, flange()).map(r => r.title), english);
  const rows = ['Center through hole · diameter 80 mm ±0.1 mm', 'Flange body · outer diameter 165 mm', 'Flange body · thickness 20 mm',
    'Mounting holes · count 8', 'Mounting holes · hole diameter 18 mm ±0.2 mm', '8 mounting holes through full thickness',
    'First hole center · at +X', 'Center hole to mounting holes · minimum clearance ≥ 13.5 mm', 'Outer diameter unchanged'];
  assert.deepEqual(verify(rows, flange(), flange()).map(r => r.status), rows.map(() => 'pass'));
  assert.deepEqual(verify(['Mounting holes · count 6', 'First hole center · 1° clockwise from +X', 'Center hole to mounting holes · minimum clearance ≥ 14 mm',
    'Flange body · thickness 21 mm'], flange()).map(r => r.status), ['fail','fail','fail','fail']);
  assert.deepEqual(verify(['Solid cylinder', 'Diameter 165 mm', 'Height 20 mm'], flange(0)).map(r => r.status), ['pass','pass','pass']);
  assert.match(orientationReview(english, flange())!, /角向未指定/);
  assert.equal(orientationReview([...english, 'First hole center · at +X'], flange()), undefined);
  assert.deepEqual(sourceChecks(['center_hole | Z axis | Center hole · diameter 80 mm | user confirmed | confirmed',
    'Mounting holes evenly spaced, basis: user drawing, status: confirmed', 'Outer diameter unchanged, status: confirmed'], []),
  ['Center hole · diameter 80 mm', 'Outer diameter unchanged']);
});

test('English rows on a stepped body and a shaft bind the same features', async () => {
  const { readFile } = await import('node:fs/promises');
  const { createRequire } = await import('node:module');
  const { readFaces } = await import('../src/scene/changes');
  const occt = await createRequire(import.meta.url)('occt-import-js')();
  const model = occt.ReadStepFile(await readFile(new URL('./fixtures/stepped-boss.step', import.meta.url)), null);
  const faces = readFaces(model.meshes.map((m: any) => ({ positions: m.attributes.position.array,
    normals: m.attributes.normal.array, index: m.index.array, faces: m.brep_faces })));
  const rows = ['Center hole · through diameter 12 mm', 'Mounting hole pattern · hole center distance 72 mm', 'Center round step · outer circle diameter 28 mm',
    'Base and mounting ears · thickness 7 mm', 'Mounting holes · count 2', 'Center boss · height 11 mm', 'Mounting holes · diameter 9 mm'];
  assert.deepEqual(verify(rows, plate(faces), undefined, faces).map(r => r.status), ['pass','pass','pass','pass','pass','pass','fail']);
  const shaft: Face[] = [];
  for (const x of [-42,-30,-15,15,30,42]) shaft.push({mesh:0,face:shaft.length,low:[x,-10,-10],high:[x,10,10],surface:{kind:'plane',normal:[1,0,0],offset:x}});
  for (const [x,end,r] of [[-42,-30,4],[-30,-15,6],[-15,15,10],[15,30,6],[30,42,5]])
    shaft.push({mesh:0,face:shaft.length,low:[x,-r,-r],high:[end,r,r],surface:{kind:'cylinder',axis:[1,0,0],point:[0,0,0],center:[(x+end)/2,0,0],radius:r,inward:false}});
  assert.deepEqual(verify(['Middle shaft segment · radius 10 mm', 'Middle segment · length 31 mm', 'Axis along X', 'Shaft segments axis along Y axis'],
    undefined, undefined, shaft).map(r => r.status), ['pass','fail','pass','fail']);
  const box: Face[] = [0,23,70].map((x,face) => ({mesh:0,face,low:[x,0,0],high:[x,90,20],surface:{kind:'plane',normal:[1,0,0],offset:x}}));
  assert.deepEqual(verify(['Overall · total length along X 70 mm', 'Overall · total length along X 8 cm'], undefined, undefined, box).map(r => r.status), ['pass','fail']);
});
