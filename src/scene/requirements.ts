import type { Face, Surface } from './changes';
import { dimension, type RowReading } from './measurements';
import { tr } from '../../shared/i18n';
import { canonicalRow } from '../../shared/constraint-rows';

type Cylinder = Face & { surface: Extract<Surface, { kind: 'cylinder' }> };
type Reading = ReturnType<typeof requirement> & { status: 'pass' | 'fail' | 'unknown'; actual: string; faces: Face[] };
// Keep the wire format of confirmed messages readable by older clients.
export function requirement(row: string) {
  const pin = /【附图([1-9]\d*) 左上起 X(\d+(?:\.\d+)?)% Y(\d+(?:\.\d+)?)%(?: W(\d+(?:\.\d+)?)% H(\d+(?:\.\d+)?)%)?】$/.exec(row);
  if (!pin || Number(pin[2]) > 100 || Number(pin[3]) > 100) return { title: row };
  const image=Number(pin[1]), x=Number(pin[2]), y=Number(pin[3]);
  if (!pin[4]) return { title:row.slice(0,pin.index).trim(), evidence:{image,x,y} };
  const width=Number(pin[4]), height=Number(pin[5]);
  if (!width || !height || x+width>100.11 || y+height>100.11) return {title:row};
  return { title:row.slice(0,pin.index).trim(), evidence:{image,x,y,width,height} };
}
const mm = (value: number) => Number(value.toFixed(4));
// Float32 fitting noise only. These are nominal CAD dimensions, not manufacturing tolerances.
const same = (a: number, b: number) => Math.abs(a - b) < 0.0001;

export function splitConfirmed(rows: string[]) {
  const numeric: string[] = [];
  const references: ReturnType<typeof requirement>[] = [];
  for (const row of rows) {
    if (row.includes('【参考】')) references.push(requirement(row.replaceAll('【参考】','').trim()));
    else numeric.push(row);
  }
  return { numeric, references };
}

// Source comments also carry provenance. A confirmation records intent, never a measurement.
export function sourceChecks(notes: string[], confirmed: string[]) {
  const key = (s:string) => s.replace(/[\s。]/g,'').toLowerCase();
  const seen = new Set(confirmed.map(row => key(requirement(row.replace(/^【参考】/, '')).title)));
  const rows: string[] = [];
  for (const note of notes) {
    // Feature | datum | requirement | evidence | review status
    const fields = note.split('|').map(s => s.trim());
    const requirement = fields.length === 5 && /^(?:已确认|confirmed)$/i.test(fields[4]) ? fields[2] : note;
    const text = requirement.split(/[,，;；]\s*(?:依据|状态|basis|status)\s*[:：]|—\s*(?:用户确认|user confirmed)/i)[0].trim();
    // Descriptive feature annotations stay on the feature tree. Explicit user
    // requirements and numerical checks must still be evaluated independently.
    if (/(?:状态|status)\s*[:：]\s*(?:已确认|confirmed)/i.test(note) && !/[0-9≥≤<>]|不变|无孔|实心/.test(canonicalRow(text))) continue;
    if (!text || text.startsWith('【参考】') || seen.has(key(text))) continue;
    seen.add(key(text));
    rows.push(text);
  }
  return rows;
}

/** Only classify an unambiguous single plate with full round through holes. */
export function plate(faces: Face[]) {
  const cylinders = faces.filter((f): f is Cylinder => f.surface.kind === 'cylinder');
  if (cylinders.some(f => f.surface.partial)) return;
  const outside = cylinders.filter(f => !f.surface.inward);
  if (outside.length !== 1 || faces.some(f => f.mesh !== outside[0].mesh || f.surface.kind === 'free')) return;
  const rim = outside[0], axis = rim.surface.axis.findIndex(x => Math.abs(x) > 0.999999);
  if (axis < 0) return;
  const x = (axis + 1) % 3, y = (axis + 2) % 3;
  const planes = faces.filter(f => f.surface.kind === 'plane');
  if (planes.length !== 2 || planes.some(f => !same(f.low[axis], f.high[axis]))) return;
  const thickness = rim.high[axis] - rim.low[axis];
  if (cylinders.some(f => !same(f.low[axis], rim.low[axis]) || !same(f.high[axis], rim.high[axis])
    || Math.abs(f.surface.axis[axis]) < 0.999999
    || [x, y].some(i => f.high[i] - f.low[i] < 1.98 * f.surface.radius))) return;
  const holes = cylinders.filter(f => f.surface.inward).map(face => {
    const dx = face.surface.center[x] - rim.surface.center[x], dy = face.surface.center[y] - rim.surface.center[y];
    return { face, diameter: 2 * face.surface.radius, radius: Math.hypot(dx, dy), angle: Math.atan2(dy, dx) };
  });
  const bore = holes.find(h => same(h.radius, 0));
  const ring = holes.filter(h => h !== bore).sort((a, b) => a.angle - b.angle);
  const circle = ring.length >= 2 && ring.every(h => same(h.radius, ring[0].radius)) ? 2 * ring[0].radius : undefined;
  const even = circle !== undefined && ring.every((h, i) => same((h.angle - ring[0].angle - i * 2 * Math.PI / ring.length) * h.radius, 0));
  const gap = bore && ring.length ? Math.min(...ring.map(h => h.radius - (h.diameter + bore.diameter) / 2)) : undefined;
  return { rim, axis, thickness, outer: 2 * rim.surface.radius, bore, ring, circle, even, gap };
}

/** An unspecified degree of freedom is a review question, not a failed dimension. */
export function orientationReview(confirmed: string[], current: ReturnType<typeof plate>) {
  const rows = confirmed.map(canonicalRow);
  if (!current?.even || !rows.some(row => /均布|均匀分布|分度圆|PCD/i.test(row))) return;
  if (rows.some(row => /首孔|起始角|角向|周向|可自由旋转|无需定向/.test(row))) return;
  return tr('孔组角向未指定。若需对孔装配，请确认首孔方向或引用配合件。', 'Hole pattern clocking is not specified. If the holes must align with a mating part, confirm the first-hole direction or reference the mating part.');
}

/** Axis-aligned stock, optionally pierced by full through bores. Infer spans without looking at targets. */
function planarEnvelope(faces: Face[]) {
  const planes = faces.filter(f => f.surface.kind === 'plane');
  const holes = faces.filter((f): f is Cylinder => f.surface.kind === 'cylinder');
  if (planes.length !== 6 || faces.length !== 6 + holes.length || faces.some(f => f.mesh !== planes[0].mesh)) return;
  const spans = [0,1,2].map(i => {
    const sides = planes.filter(f => same(f.low[i], f.high[i])).sort((a,b) => a.low[i]-b.low[i]);
    const low = sides[0]?.low[i], high = sides[1]?.high[i];
    return {i, low, high, size: high-low, faces: sides};
  }).sort((a,b) => b.size-a.size);
  if (spans.some(s => s.faces.length !== 2 || !(s.size > 0) || planes.some(f => !s.faces.includes(f)
    && (!same(f.low[s.i],s.low) || !same(f.high[s.i],s.high))))) return;
  const [x,y,z] = spans;
  if (holes.some(({surface:s,low,high}) => !s.inward || s.partial || Math.abs(s.axis[z.i]) < .999999 ||
    !same(low[z.i],z.low) || !same(high[z.i],z.high) || [x,y].some(a =>
      s.center[a.i]-s.radius <= a.low || s.center[a.i]+s.radius >= a.high))) return;
  return { spans, holes };
}

// Resolve regions by axial order before looking at any requested value.
function shaftSegments(faces: Face[]) {
  const walls = faces.filter((f): f is Cylinder => f.surface.kind === 'cylinder');
  if (walls.length < 2 || faces.length !== 2 * walls.length + 1) return;
  const first = walls[0], axis = first.surface.axis.findIndex(v => Math.abs(v) > 0.999999);
  if (axis < 0 || faces.some(f => f.mesh !== first.mesh || f.surface.kind === 'free')) return;
  if (walls.some(({surface:s}) => s.partial || s.inward || Math.abs(s.axis[axis]) < 0.999999
    || s.center.some((v,i) => i !== axis && !same(v,first.surface.center[i])))) return;
  walls.sort((a,b) => a.low[axis] - b.low[axis]);
  const planes = faces.filter(f => f.surface.kind === 'plane').sort((a,b) => a.low[axis] - b.low[axis]);
  if (planes.some((p,i) => !same(p.low[axis],p.high[axis])
    || (i > 0 && !same(walls[i-1].high[axis],p.low[axis]))
    || (i < walls.length && !same(walls[i].low[axis],p.low[axis])))) return;
  return { walls, axis };
}

// Count only unambiguous, axis-aligned features on one solid. A STEP seam
// can split one semicircular end into several cylindrical patches.
function countedFeatures(subject: string, faces: Face[]) {
  const slot = /^(?:长圆槽|长圆孔|腰形孔|腰型孔|腰形槽|腰型槽)$/.test(subject);
  const boss = /^(?:侧面|侧壁|外侧|顶部|顶面|底面)?(?:圆形|圆柱形?|圆)凸台$/.test(subject);
  if ((!slot && !boss) || faces.some(f => f.mesh !== faces[0].mesh || f.surface.kind === 'free')) return;
  const planes = faces.filter(f => f.surface.kind === 'plane');
  const walls = faces.filter((f): f is Cylinder => f.surface.kind === 'cylinder' && f.surface.inward === slot);
  const groups: Face[][] = [];
  for (const axis of [0, 1, 2]) {
    const transverse = [0, 1, 2].filter(i => i !== axis);
    const aligned = walls.filter(f => Math.abs(f.surface.axis[axis]) > 0.999999);
    if (!slot) {
      for (const wall of aligned) {
        if (wall.surface.partial) continue;
        // A protrusion needs a planar end cap and a wider supporting
        // shoulder facing the same way. A shaft alone has neither pair.
        for (const sign of [-1, 1]) {
          const cap = sign > 0 ? wall.high[axis] : wall.low[axis];
          const base = sign > 0 ? wall.low[axis] : wall.high[axis];
          const parallel = planes.filter(p => p.surface.kind === 'plane' && p.surface.normal[axis] * sign > 0.999999);
          const end = parallel.find(p => same(p.low[axis], cap) && transverse.every(i =>
            same(p.low[i], wall.low[i]) && same(p.high[i], wall.high[i])));
          if (end && parallel.some(p => same(p.low[axis], base) && transverse.every(i =>
            p.low[i] < wall.low[i] && p.high[i] > wall.high[i]))) groups.push([wall, end]);
        }
      }
      continue;
    }
    const ends: Cylinder[][] = [];
    for (const wall of aligned.filter(w => w.surface.partial)) {
      const group = ends.find(([a]) => same(a.surface.radius, wall.surface.radius) &&
        same(a.low[axis], wall.low[axis]) && same(a.high[axis], wall.high[axis]) &&
        transverse.every(i => same(a.surface.center[i], wall.surface.center[i])));
      if (group) group.push(wall);
      else ends.push([wall]);
    }
    const halves = ends.filter(end => same(end.reduce((s,f) => s + (f.surface.sweep ?? 0), 0), Math.PI));
    for (const left of halves) for (const right of halves) {
      const a = left[0], b = right[0], radius = a.surface.radius;
      if (!same(radius,b.surface.radius) || !same(a.low[axis],b.low[axis]) || !same(a.high[axis],b.high[axis])) continue;
      for (const along of transverse) {
        const across = transverse.find(i => i !== along)!;
        const start = a.surface.center[along], end = b.surface.center[along], mid = a.surface.center[across];
        if (end <= start || !same(mid,b.surface.center[across]) ||
          left.some(f => f.high[along] > start + 1e-4) || right.some(f => f.low[along] < end - 1e-4)) continue;
        const side = (sign: number) => planes.find(p => p.surface.kind === 'plane' && p.surface.normal[across] * sign < -0.999999 &&
          same(p.low[across], mid + sign * radius) && same(p.low[along],start) && same(p.high[along],end) &&
          same(p.low[axis],a.low[axis]) && same(p.high[axis],a.high[axis]));
        const top = side(1), bottom = side(-1);
        if (top && bottom) groups.push([...left,...right,top,bottom]);
      }
    }
  }
  const selected = groups.flat();
  if (!groups.length || new Set(selected).size !== selected.length) return;
  // Unclassified walls could be additional instances. Never infer their absence.
  if (walls.some(w => !!w.surface.partial === slot && !selected.includes(w))) return;
  return { count: groups.length, selected };
}

// Normalize only the object and dimension name. Keep the full value, unit and
// tolerance for dimension(), and never pick a feature by matching the target.
function roundDimension(title: string) {
  return title.replace(/[\s·]/g, '')
    .replace(/^(?:平板法兰|法兰盘|法兰|圆盘)的?(?=中心孔|中心通孔|安装孔|螺栓孔|分度圆|分布圆|内径|盘厚|板厚|PCD)/i, '')
    .replace(/^(?:法兰盘|平板法兰|法兰|圆盘|盘|板)的?(?=厚)/, '圆盘')
    .replace(/^(?:法兰盘|平板法兰|法兰)的?(?=外径|直径)/, '圆盘')
    .replace(/^(?:安装孔|螺栓孔)?(?:分布圆|分度圆)(?:直径)?|^PCD/i, '分度圆直径')
    .replace(/^((?:中心|安装|螺栓)(?:通)?孔)(?:径|(?=[ØΦφ⌀]))/, '$1直径');
}

// Identify a stepped body from geometry alone. Dimensions and requested values
// never select the bore, shoulder or bolt group. An ambiguous datum stays open.
function steppedBody(faces: Face[]) {
  const walls = faces.filter((f): f is Cylinder => f.surface.kind === 'cylinder');
  const axis = walls[0]?.surface.axis.findIndex(v => Math.abs(v) > .999999) ?? -1;
  if (axis < 0 || faces.some(f => f.mesh !== faces[0].mesh)
    || walls.some(f => Math.abs(f.surface.axis[axis]) < .999999)) return;
  const x = (axis + 1) % 3, y = (axis + 2) % 3;
  const distance = (a: Cylinder, b: Cylinder) => Math.hypot(
    a.surface.center[x] - b.surface.center[x], a.surface.center[y] - b.surface.center[y]);
  const lo = faces.reduce((v,f) => Math.min(v,f.low[axis]), Infinity);
  const hi = faces.reduce((v,f) => Math.max(v,f.high[axis]), -Infinity);
  const plane = (z: number, sign: number) => faces.some(f => f.surface.kind === 'plane'
    && f.surface.normal[axis] * sign > .999999 && same(f.low[axis],z) && same(f.high[axis],z));
  if (!plane(lo,-1) || !plane(hi,1)) return;
  const holes = walls.filter(f => f.surface.inward && !f.surface.partial);
  const through = holes.filter(f => same(f.low[axis],lo) && same(f.high[axis],hi));
  if (through.length !== 1) return;
  const bore = through[0];
  const bosses = walls.filter(f => !f.surface.inward && !f.surface.partial
    && same(distance(bore,f),0) && f.surface.radius > bore.surface.radius
    && same(f.high[axis],hi) && f.low[axis] > lo && plane(f.low[axis],1));
  if (bosses.length !== 1) return;
  const boss = bosses[0];
  // Intermediate raised profiles need not reach the mounting face.
  const base = walls.filter(f => !f.surface.inward && same(f.low[axis],lo) && same(distance(f,bore),0));
  const top = base[0]?.high[axis] ?? boss.low[axis];
  const definedBase = base.length > 0 && base.every(f => same(f.high[axis],top) && same(f.surface.radius,base[0].surface.radius))
    && top <= boss.low[axis] + 1e-5 && plane(top,1);
  const others = holes.filter(f => f !== bore);
  // Resolve one evenly spaced pitch circle. A second group or blind bore is ambiguous.
  const angle = (f: Cylinder) => Math.atan2(f.surface.center[y] - bore.surface.center[y], f.surface.center[x] - bore.surface.center[x]);
  others.sort((a,b) => angle(a)-angle(b));
  const ring = others.length >= 2 && others.every((f,i) => same(f.low[axis],lo)
    && same(distance(f,bore),distance(others[0],bore))
    && same(angle(f)-angle(others[0]),i*2*Math.PI/others.length)
    && same(f.high[axis],top) && plane(top,1) && distance(f,bore) > f.surface.radius + boss.surface.radius)
    && !faces.some(f => f.surface.kind === 'free' && f.low[axis] < top - 1e-5)
    && !walls.some(f => f.surface.inward && f.surface.partial) ? others : undefined;
  const ears = ring?.map(h => walls.filter(f => !f.surface.inward && f.surface.partial
    && same(distance(f,h),0) && same(f.low[axis],lo) && same(f.high[axis],top)
    && f.surface.radius > h.surface.radius));
  return { bore, boss, ring, ears, axis, distance, base: definedBase ? base : undefined };
}

export function verify(rows: string[], current: ReturnType<typeof plate>, prior?: ReturnType<typeof plate>, faces: Face[] = [],
  published?: ReadonlyMap<string, RowReading>): Reading[] {
  const shaft = !current && shaftSegments(faces);
  const stepped = !current && !shaft && rows.length ? steppedBody(faces) : undefined;
  const box = !current && !shaft && planarEnvelope(faces);
  return rows.map(row => {
    const inspected = published?.get(row);
    const { title, evidence } = requirement(row);
    // A scalar reading can disprove a compound row, but cannot prove a visual inference.
    // A drawing pin or a named datum alone carries no such claim.
    const inferred = /推断|推测|推定|看似|疑似|目测|看起来|\b(?:inferred|assumed|appears?|looks?|seems?|visually)\b/i.test(title);
    const visual = /照片|图片|图中|图示|从图|按图|可见|渲染图|视图|\b(?:photo(?:graph)?|image|picture|render(?:ing)?|visible|view)\b/i.test(title);
    const relation = /位置|位于|朝向|[左右前后上下]侧|[上下前后]方|偏[左右上下]|形状|外形|轮廓|弧形|圆形|矩形|椭圆|凸起|凹陷|\b(?:position|located|left|right|above|below|behind|facing|shape|shaped|outline|profile|oval|round|curved|circular|rectangular)\b/i.test(title);
    if (inspected?.ok !== false && (inferred || (visual && relation)))
      return { title, evidence, actual: tr('图示关系待核对', 'Visual inference requires review'), status: 'unknown', faces: [] };
    if (inspected?.ok !== undefined) {
      return { title, evidence, actual: tr('STEP 实测 · ', 'STEP measured · ') + inspected.values.join(' / '), status: inspected.ok ? 'pass' : 'fail', faces: [] };
    }
    // An unresolved STEP binding must not acquire a verdict from a similarly sized preview feature.
    if (inspected) return { title, evidence, actual: unjudged(inspected.reason), status: 'unknown', faces: [] };
    return recognize(row);
  });
  function recognize(row: string): Reading {
    const { title, evidence } = requirement(row);
    // Parse the canonical wording; results keep the title as written.
    const wording = canonicalRow(title);
    const result = (actual: string, ok?: boolean, faces: Face[] = []): Reading =>
      ({ title, evidence, actual, status: ok === undefined ? 'unknown' : ok ? 'pass' : 'fail', faces });
    // Only a whole-part span with an explicit world axis can use the end planes.
    // A local feature's length or a tessellated curved extremum is not that measurement.
    const span = /^(?:(?:整体|整件|零件|外形|模型|整机|工件|零件整体)·?)?(?:沿)?([XYZ])轴?(?:方向|向)?(?:整体|外形)?(?:总长度?|总宽度?|总高度?|整体长度|外形尺寸)(?:为|=|：)?(\d+(?:\.\d+)?)(mm|毫米|cm|厘米)$/i.exec(wording.replace(/\s/g,'').replace(/。$/,''));
    if (span && faces.length && faces.every(f => f.mesh === faces[0].mesh)) {
      const axis = 'XYZ'.indexOf(span[1].toUpperCase());
      const lo = faces.reduce((v,f) => Math.min(v,f.low[axis]), Infinity);
      const hi = faces.reduce((v,f) => Math.max(v,f.high[axis]), -Infinity);
      const ends = [lo,hi].map(x => faces.find(f => f.surface.kind === 'plane' && same(f.low[axis],x) && same(f.high[axis],x)));
      if (ends[0] && ends[1] && hi > lo) {
        const target = Number(span[2]) * (/^(cm|厘米)$/i.test(span[3]) ? 10 : 1);
        return result(mm(hi-lo) + ' mm', same(hi-lo,target), [ends[0],ends[1]]);
      }
    }
    const compact = wording.replace(/[\s·]/g, '').replace(/。$/, '');
    const named = compact.replace(/^(中心孔|安装孔|螺栓孔)贯通直径/, '$1直径');
    const normalized = current ? roundDimension(named) : stepped ? named
      .replace(/^(中心(?:圆形|圆柱)?(?:台阶|凸台))(?:[（(]相对基体上表面[）)])?高度/, '$1轴向长度')
      .replace(/^(安装孔组|螺栓孔组)(?:孔)?中心距/, '$1间距长度')
      .replace(/^(安装耳|耳板)[（(](?:外圆|外圆弧)与(?:安装孔中心|安装孔)同心(?:且并合)?[）)]/, '$1')
      : wording;
    const spec = dimension(normalized);
    const meets = (v: number) => !!spec && (spec.tolerance === undefined
      ? same(v, spec.target) : Math.abs(v - spec.target) <= spec.tolerance + 1e-9);
    const compare = (values: number[], selected: Face[]) => {
      if (!spec || !values.length) return result(tr('缺少测量依据', 'No measurement basis'));
      const unit = spec.property === 'count' ? tr(' 个', '') : ' mm';
      return result(values.map(mm).join(' / ') + unit, values.every(meets), selected);
    };
    if (stepped && stepped.ring?.length === 2) {
      const { ring, axis, bore } = stepped;
      const [a,b] = ring.map(f => f.surface.center);
      const direction = /^(?:安装|螺栓)孔组(?:中心连线|孔中心连线)方向相对\+X正向逆时针角(\d+(?:\.\d+)?)°$/.exec(compact);
      if (direction && axis === 2) {
        const angle = (Math.atan2(b[1]-a[1],b[0]-a[0])*180/Math.PI + 180)%180;
        const delta = Math.abs(angle - Number(direction[1])%180);
        return result(mm(angle)+'°', same(Math.min(delta,180-delta),0),ring);
      }
      const offset = /^(?:安装|螺栓)孔组[（(]基体中心为位置基准[）)]中心连线中点偏移(\d+(?:\.\d+)?)mm$/.exec(compact);
      if (offset && stepped.base) {
        const d = Math.hypot(...a.map((v,i) => i === axis ? 0 : (v+b[i])/2-bore.surface.center[i]));
        return result(mm(d)+' mm',same(d,Number(offset[1])),[bore,...ring,...stepped.base]);
      }
    }
    if (stepped && spec) {
      const { bore, boss, ring, ears, axis, base, distance } = stepped;
      const pair = ring?.length === 2 ? ring : undefined;
      const diameter = spec.property === 'diameter' || spec.property === 'radius';
      const radial = (group: Cylinder[]) => compare(group.map(f => f.surface.radius * (spec.property === 'radius' ? 1 : 2)), group);
      if (diameter && /^(中心孔|中心通孔)$/.test(spec.subject)) return radial([bore]);
      if (/^中心(?:圆形|圆柱)?(?:台阶|凸台)$/.test(spec.subject)) {
        if (diameter) return radial([boss]);
        if (spec.property === 'length' && /轴向长度|高度/.test(compact) && base)
          return compare([boss.high[axis] - (compact.includes('相对基体上表面') ? base[0].high[axis] : boss.low[axis])], [boss,...base]);
      }
      if (ring && /^(安装|螺栓)(?:通)?孔组?$/.test(spec.subject)) {
        if (diameter) return radial(ring);
        if (spec.property === 'count') return compare([ring.length], ring);
      }
      if (pair && /^(安装|螺栓)孔组间距$/.test(spec.subject) && spec.property === 'length')
        return compare([distance(pair[0],pair[1])], pair);
      if (ring && /^(?:安装孔组?|螺栓孔组?)?分度圆$/.test(spec.subject) && spec.property === 'diameter')
        return compare([2*distance(bore,ring[0])], [bore,...ring]);
      const haveEars = ears && ears.every(group => group.length && group.every(f => same(f.surface.radius,group[0].surface.radius)));
      if (haveEars && diameter && /^(安装耳|耳板)$/.test(spec.subject)) return radial(ears.flat());
      if (base && spec.property === 'thickness' && (/^(基体|底板|基板)$/.test(spec.subject)
        || (haveEars && /^(基体与安装耳|安装耳)$/.test(spec.subject))))
        return compare([base[0].high[axis]-base[0].low[axis]], [...base,...(ears?.flat() ?? [])]);
    }
    if (spec?.property === 'count') {
      const features = countedFeatures(spec.subject, faces);
      if (features) return compare([features.count], features.selected);
    }
    if (spec && box && /^(?:整体|外形|板件|板|底板|垫板|底座|矩形板|主体|毛坯)$/.test(spec.subject)) {
      const index = ['length','width','thickness'].indexOf(spec.property);
      if (index >= 0) return compare([box.spans[index].size], box.spans[index].faces);
    }
    if (spec && /^(?:所有|全部|各)?(?:通孔|圆孔|孔组|通孔组)$/.test(spec.subject) && (current || box)) {
      const holes = box ? box.holes : [...(current!.bore ? [current!.bore.face] : []), ...current!.ring.map(h => h.face)];
      if (spec.property === 'count') return compare([holes.length], holes);
      if (spec.property === 'diameter' || spec.property === 'radius') {
        if (!holes.length) return result(tr('未检测到通孔', 'No through holes detected'), false);
        return compare(holes.map(f => f.surface.radius * (spec.property === 'diameter' ? 2 : 1)), holes);
      }
    }
    if (spec && current && /^(?:圆柱体?|圆盘|主体|外圆|中心孔|中心通孔)$/.test(spec.subject)) {
      const face = spec.subject.includes('孔') ? current.bore?.face : current.rim;
      if (!face) return result(tr('未检测到中心通孔', 'No center through hole detected'), false);
      if (spec.property === 'diameter' || spec.property === 'radius')
        return compare([face.surface.radius * (spec.property === 'diameter' ? 2 : 1)], [face]);
      if (spec.property === 'length' || spec.property === 'thickness') return compare([current.thickness], [face]);
    }
    if (shaft) {
      const { walls, axis } = shaft;
      const text = wording.replace(/\s/g,'').replace(/。$/,'');
      const aligned = /^(?:(?:各|所有)?轴段的?)?轴线沿([XYZ])轴(?:方向)?(?:(?:相互)?重合|放置|水平放置)?$/i.exec(text);
      if (aligned) return result(tr('同轴 · '+'XYZ'[axis]+' 轴', 'Coaxial · '+'XYZ'[axis]+' axis'), aligned[1].toUpperCase() === 'XYZ'[axis] && (!text.includes('水平') || axis !== 2),walls);
      if (!spec || !['diameter','length','radius'].includes(spec.property)) return result(tr('请指定轴段和尺寸类型', 'Specify the shaft segment and dimension type'));
      const n = walls.length;
      const region = spec.subject.replace(/^(?:两侧|单侧|每侧|左右两侧|两边|每边)的?/, '');
      const middle = (n-1)/2;
      const selected = /^中(?:间|央)?轴?段$/.test(region) && n%2 ? [walls[middle]]
        : /^(?:轴端|两端|端|最外)(?:最外)?(?:伸出|轴)?段?$/.test(region) ? [walls[0],walls[n-1]]
        : /^(?:相邻|中段相邻|中间段相邻)轴?段$/.test(region) && n%2 && n >= 5 ? [walls[middle-1],walls[middle+1]]
        : /^轴肩段?$/.test(region) ? walls.filter((wall,i) => i > 0 && i < n-1
          && (wall.surface.radius-walls[i-1].surface.radius)*(walls[i+1].surface.radius-wall.surface.radius)>0) : [];
      if (!selected.length || (region.startsWith('轴肩') && (selected.length !== 2
        || walls.indexOf(selected[0])+walls.indexOf(selected[1]) !== n-1))) return result(tr('无法唯一定位轴段', 'Cannot uniquely locate the shaft segment'));
      return compare(selected.map(f => spec.property === 'length' ? f.high[axis]-f.low[axis]
        : f.surface.radius * (spec.property === 'radius' ? 1 : 2)), selected);
    }
    if (!current) return result(tr('无法从当前 STEP 几何唯一定位特征', 'Cannot uniquely locate the feature in the current STEP geometry'));
    const { bore, ring, circle, even, outer, thickness, rim } = current;
    const text = wording.replace(/[\s·]/g, '').replace(/。$/, '');
    if (spec?.subject === '分度圆' && spec.property === 'diameter') {
      if (circle === undefined) return result(tr('无法唯一定位分度圆', 'Cannot uniquely locate the bolt circle'));
      return compare([circle], ring.map(h => h.face));
    }
    if (spec && /^(?:各|全部|所有)?(?:安装孔|螺栓孔)(?:组)?$/.test(spec.subject)) {
      if (ring.length && circle === undefined) return result(tr('孔组不唯一或不在同一分度圆', 'Hole pattern is ambiguous or not on one bolt circle'));
      const selected = ring.map(h => h.face);
      if (spec.property === 'count') return compare([ring.length], selected);
      if (spec.property === 'radius' || spec.property === 'diameter') {
        if (!ring.length) return result(tr('未检测到安装孔', 'No mounting holes detected'), false);
        const values = ring.map(h => spec.property === 'radius' ? h.diameter / 2 : h.diameter);
        const failed = selected.filter((_, i) => !meets(values[i]));
        return compare([...new Set(values)], failed.length ? failed : selected);
      }
    }
    const gap = /^(?:中心孔到安装孔的?)?最小净距(?:不小于|≥|>=|至少)(\d+(?:\.\d+)?)(?:mm|毫米)$/.exec(text);
    if (gap && current.gap !== undefined && bore)
      return result(mm(current.gap) + ' mm', current.gap >= Number(gap[1]) || same(current.gap, Number(gap[1])), [bore.face, ...ring.map(h => h.face)]);
    if (/^(?:无孔|实心|实心无孔|无孔实心|实心圆柱体?|无孔圆柱体?|实心圆柱体?[（(]无孔[）)])$/.test(text)) {
      const holes = [...(bore ? [bore.face] : []), ...ring.map(h => h.face)];
      return result(holes.length ? tr(holes.length + ' 个通孔', holes.length + (holes.length === 1 ? ' through hole' : ' through holes')) : tr('实心 · 无孔', 'Solid · no holes'), !holes.length, holes);
    }
    const keep = /^(?:保持)?(?:法兰|圆柱体?)?(外径(?:和|、)?(?:板厚|高度)|外径|板厚|厚度|高度)(?:保持)?不变$/.exec(text);
    if (keep) {
      if (!prior) return result(tr('缺少可比较的上一版', 'No previous version to compare'));
      const dimensions = [];
      if (keep[1].includes('外径')) dimensions.push([prior.outer, outer]);
      if (/[厚高]/.test(keep[1])) dimensions.push([prior.thickness, thickness]);
      return result(dimensions.map(([a,b]) => mm(a) + ' → ' + mm(b) + ' mm').join(' · '), dimensions.every(([a,b]) => same(a,b)), [rim]);
    }
    const size = /^(?:圆柱体?)?(中心孔(?:直径)?|中心通孔(?:直径)?|内径|分度圆(?:直径)?|螺栓孔分布圆直径|外径|直径|高度|板厚|厚度|PCD)[为=:：]?[ØΦφ⌀]?(\d+(?:\.\d+)?)(?:mm|毫米)$/i.exec(normalized.replace(/。$/, ''));
    const bolts = ring.map(h => h.face);
    const through = /^(?:上述)?(\d+)个(?:安装孔|螺栓孔)均?贯穿(?:板厚|全厚)$/.exec(text);
    if (through) {
      // plate() already requires both ends of every cylindrical wall to match the rim.
      if (ring.length && circle === undefined) return result(tr('无法唯一定位安装孔组', 'Cannot uniquely locate the mounting hole pattern'));
      return result(tr(ring.length + ' 个通孔 · 深 ' + mm(thickness) + ' mm', ring.length + (ring.length === 1 ? ' through hole' : ' through holes') + ' · depth ' + mm(thickness) + ' mm'), ring.length === Number(through[1]), bolts);
    }
    const angle = /^首孔(?:中心)?相对(?:X正向|[+]X方向)(逆时针|顺时针)?([+-]?\d+(?:\.\d+)?)(?:°|度)$/i.exec(text);
    if (angle || /^首孔(?:中心)?(?:位于|在)(?:X正向|[+]X方向)$/i.test(text)) {
      if (current.axis !== 2 || !even) return result(tr('需要沿 Z 轴的均布孔组', 'Requires an evenly spaced hole pattern along Z'));
      // A circular pattern has no build order in STEP. Check its angular datum.
      const degrees = angle ? Number(angle[2]) * (angle[1] === '顺时针' ? -1 : 1) : 0;
      if (!Number.isFinite(degrees) || (angle?.[1] && /^[+-]/.test(angle[2]))) return result(tr('请确认角度方向', 'Confirm the angle direction'));
      const distance = (h: typeof ring[number]) => 2 * h.radius * Math.abs(Math.sin((h.angle - degrees * Math.PI / 180) / 2));
      const nearest = ring.reduce((a,b) => distance(a) <= distance(b) ? a : b);
      const deviation = distance(nearest);
      return result(tr('最近孔 ' + mm(nearest.angle * 180 / Math.PI) + '° · 偏移 ' + mm(deviation) + ' mm', 'Nearest hole ' + mm(nearest.angle * 180 / Math.PI) + '° · offset ' + mm(deviation) + ' mm'), same(deviation, 0), [nearest.face]);
    }
    const diameter = /^(?:安装孔|螺栓孔|孔)(?:直径|径|[ØΦφ⌀])(\d+(?:\.\d+)?)±(\d+(?:\.\d+)?)(?:mm|毫米)$/.exec(text);
    if (diameter) {
      if (!ring.length || circle === undefined || (bore && text.startsWith('孔'))) return result(tr('请明确孔组或中心孔', 'Specify the hole pattern or the center hole'));
      const errors = ring.map(h => Math.abs(h.diameter - Number(diameter[1])));
      const failed = bolts.filter((_,i) => errors[i] > Number(diameter[2]));
      return result(tr('最大直径偏差 ', 'Max diameter deviation ') + mm(Math.max(...errors)) + ' mm', !failed.length, failed.length ? failed : bolts);
    }
    if (size) {
      if (/中心|内径/.test(size[1]) && !bore) return result(tr('未检测到中心通孔', 'No center through hole detected'), false);
      const [value, faces]: [number | undefined, Face[]] = /中心|内径/.test(size[1]) ? [bore?.diameter, bore ? [bore.face] : []]
        : /圆|PCD/i.test(size[1]) ? [circle, bolts] : [/外径|直径/.test(size[1]) ? outer : thickness, [rim]];
      return value === undefined ? result(tr('无法唯一定位目标特征', 'Cannot uniquely locate the target feature')) : result(mm(value) + ' mm', same(value, Number(size[2])), faces);
    }
    const holes = /^(均布|均匀分布)?(\d+)(?:个|×)(?:[ØΦφ⌀]|直径)(\d+(?:\.\d+)?)(?:mm|毫米)(?:安装孔|螺栓孔|通孔)$/.exec(text);
    if (holes) {
      if (ring.length && circle === undefined) return result(tr('孔组不唯一或不在同一分度圆', 'Hole pattern is ambiguous or not on one bolt circle'));
      const sizes = [...new Set(ring.map(h => mm(h.diameter)))];
      return result(ring.length + tr(' 孔', ring.length === 1 ? ' hole' : ' holes') + (sizes.length ? ' · Ø' + sizes.join(' / ') + ' mm' : '') + (even ? tr(' · 均布', ' · evenly spaced') : tr(' · 未均布', ' · not evenly spaced')),
        ring.length === Number(holes[2]) && ring.every(h => same(h.diameter, Number(holes[3]))) && (!holes[1] || even), bolts);
    }
    return result(tr('需指定测量对象和判定条件', 'Specify the measured feature and the acceptance condition'));
  }
}

/** The inspector's reason for an unjudged row, in the user's terms. */
function unjudged(reason?: string) {
  if (reason && /anchor|ambiguous subject|confirmed (face|location|point)|selected faces/i.test(reason))
    return tr('无法唯一定位被测对象，请核对特征和基准', 'Check which feature and datum the dimension refers to');
  if (reason && /ray|normal is measurement|pitch|projection|direction/i.test(reason))
    return tr('请核对测量方法和基准方向', 'Check the measurement method and datum direction');
  return reason?.startsWith('Face numbering changed') ? tr('模型结构已变化，原检测面无法对应，需重新检查', 'Model topology changed; the inspected faces no longer match. Re-run the check') : tr('检测未能判定，需重新检查', 'Inspection was inconclusive. Re-run the check');
}
