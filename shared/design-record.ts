/** Portable, single-result CadFlow build history stored under manifest.design_record. */
export type DesignValue = number | string | boolean | null | DesignValue[] | { [key: string]: DesignValue };

type Vector = [number, number, number];

/** Right-handed local axes and origin in world coordinates. */
export type DesignFrame = { origin: Vector; x_axis: Vector; y_axis: Vector; z_axis: Vector };

/** A declared input at build time. Its name is unique within the record. */
export type DesignParameter = {
  name: string; value: number; unit?: string; label?: string;
  /** Multiplier from the declared unit to the numeric CAD argument unit (mm or degrees), when known. */
  unit_scale?: number;
};

/** A verified single-parameter product or quotient. Apply the unit_scale before the operation. */
export type ParameterScale = { parameter: string; op: 'multiply' | 'divide'; constant: number };

/** A length in mm equal to the canonical parameter value times scale plus offset_mm. */
export type ParameterAffine = { parameter: string; scale: number; offset_mm: number };

/** Optional capture evidence, never part of the public design graph. */
export type ExactSlope = { node: string; path: string; parameter: string; numerator: number; denominator: number };

/** Ordered sum of distinct length inputs (converted to mm before scaling), plus a constant. */
export type ParameterCombination = { terms: { parameter: string; scale: number }[]; offset_mm: number };

/** Ordered operands point to earlier features. Dotted paths such as center.0 refer to numeric leaves of params. */
export type DesignFeature = {
  id: string;
  /** Only 'name' identifies a unique named result across edits. Section and auto ids include an occurrence index. */
  id_source: 'name' | 'section' | 'auto';
  op: string;
  inputs: string[];
  params: Record<string, DesignValue>;
  frame: DesignFrame;
  parameter_refs: Record<string, string[]>;
  /** Exact Var or bare identifier arguments only. No expression or value-based matches. */
  direct_parameters?: Record<string, string>;
  /** Explicit parameter * constant or parameter / constant. Paths are disjoint from direct_parameters. */
  parameter_scales?: Record<string, ParameterScale>;
  /** Only verified single-input positions and dimensions. Mutually exclusive with direct and scale rules. */
  parameter_affines?: Record<string, ParameterAffine>;
  /** Two to sixteen inputs in parameter_refs order. Paths are disjoint from other mappings. */
  parameter_combinations?: Record<string, ParameterCombination>;
  /** Inputs whose effect on this operation or frame could not be traced completely. */
  untraced_parameters?: string[];
  label?: string;
  /** Circular tool used in a cut or union. Contact, penetration and through depth still require geometry checks. */
  role?: 'hole' | 'boss';
};

/** A validated reference path can carry a dependency without a recorded expression. */
export function hasParameterMapping(node: DesignFeature, path: string): boolean {
  return [node.direct_parameters, node.parameter_scales, node.parameter_affines, node.parameter_combinations]
    .some(map => map && Object.hasOwn(map, path));
}

/** Operation names and argument conventions belong to the indicated CadFlow API. */
export type DesignRecord = {
  version: 2;
  engine: 'Model' | 'GraphSession';
  root: string;
  parameters: DesignParameter[];
  nodes: DesignFeature[];
};

/** Older automatic captures could record only the symbolic part of a mixed grid expression.
 * Keep independent uses and the evaluated geometry without changing the archived graph. */
export function withholdDerivedGridRules(record: DesignRecord) {
  const affected = new Set<string>();
  for (const node of record.nodes) {
    if (node.op !== 'bezier_surface' && node.op !== 'make_bezier_surface_rface' && node.op !== 'make_bspline_surface_rface') continue;
    for (const rules of [node.parameter_scales,node.parameter_affines,node.parameter_combinations]) {
      for (const path of Object.keys(rules ?? {}))
        if (lengthPath(node.op,path)) for (const name of node.parameter_refs[path]) affected.add(name);
    }
  }
  if (!affected.size) return {record,affected};
  // A placement may be read independently of its grid. Retain the dependencies
  // but never offer a partial driver for the same input on another node.
  const nodes = record.nodes.map(node => {
    const untraced = new Set(node.untraced_parameters);
    const blocked = new Set<string>();
    for (const [path,names] of Object.entries(node.parameter_refs)) {
      for (const name of names) if (affected.has(name)) {
        untraced.add(name);
        blocked.add(path);
      }
    }
    if (!blocked.size) return node;
    const copy = {...node,untraced_parameters:[...untraced]};
    for (const key of ['direct_parameters','parameter_scales','parameter_affines','parameter_combinations'] as const) {
      if (!node[key]) continue;
      const kept = {...node[key]};
      for (const path of blocked) delete kept[path];
      if (Object.keys(kept).length) Object.assign(copy,{[key]:kept});
      else delete copy[key];
    }
    return copy;
  });
  return {record:{...record,nodes},affected};
}

/** Keep a reference input only when every recorded use has a known mapping. */
export function verifiedReferenceInputs(record: DesignRecord, observed: readonly string[]) {
  const approved = new Set(observed);
  for (const node of record.nodes) {
    for (const name of node.untraced_parameters ?? []) approved.delete(name);
    for (const [path, names] of Object.entries(node.parameter_refs)) {
      if (!hasParameterMapping(node, path)) for (const name of names) approved.delete(name);
    }
  }
  return approved;
}

/** The static sheet matcher accepts one direct or scaled input per weight. */
export function referenceWeightInputs(surface: DesignFeature, approved: ReadonlySet<string>) {
  const inputs = new Map<string,string>();
  for (const path of Object.keys(surface.parameter_refs)) {
    if (!/^weights\.\d+\.\d+$/.test(path)) continue;
    const name = surface.direct_parameters?.[path] ?? surface.parameter_scales?.[path]?.parameter;
    if (name && approved.has(name)) inputs.set(path,name);
  }
  return inputs;
}

const plain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const positive = (v: unknown): v is number => finite(v) && v > 0;
const text = (v: unknown): v is string => typeof v === 'string' && v.length <= 256 && !!v.trim() && !/[\u0000-\u001f]/.test(v);
const key = (v: unknown): v is string => text(v) && !['__proto__', 'prototype', 'constructor'].includes(v);
const vector = (v: unknown): v is Vector => Array.isArray(v) && v.length === 3 && finite(v[0]) && finite(v[1]) && finite(v[2]);
const direction = (v: unknown): v is Vector => vector(v) && Math.hypot(...v) > 0;
const fields = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));

function frame(v: unknown): v is DesignFrame {
  if (!plain(v) || !fields(v, ['origin', 'x_axis', 'y_axis', 'z_axis']) || !vector(v.origin)) return false;
  const { x_axis: x, y_axis: y, z_axis: z } = v;
  if (!vector(x) || !vector(y) || !vector(z)) return false;
  const unit = (a: Vector) => Math.abs(Math.hypot(...a) - 1) <= 1e-8;
  return unit(x) && unit(y) && unit(z) && Math.abs(x[0]*y[0] + x[1]*y[1] + x[2]*y[2]) <= 1e-8
    && Math.hypot(x[1]*y[2]-x[2]*y[1]-z[0], x[2]*y[0]-x[0]*y[2]-z[1], x[0]*y[1]-x[1]*y[0]-z[2]) <= 1e-8;
}

function data(v: unknown, depth = 0): v is DesignValue {
  if (depth > 16) return false;
  if (v === null || typeof v === 'boolean' || finite(v)) return true;
  if (typeof v === 'string') return v.length <= 4096;
  if (Array.isArray(v)) return v.length <= 65536 && v.every(item => data(item, depth + 1));
  return plain(v) && Object.entries(v).every(([k, item]) => key(k) && data(item, depth + 1));
}

// Unit conversion and a single multiply/divide can round in different orders.
// Keep the bound relative so a small nonzero argument never matches zero.
function sameArgument(actual: number, expected: number, termMagnitude = 0) {
  return Number.isFinite(expected) && (actual === expected
    || Math.abs(actual - expected) <= 2 * Number.EPSILON * Math.max(Math.abs(actual), Math.abs(expected), termMagnitude));
}

const lengthUnits = new Map([['mm', 1], ['cm', 10], ['m', 1000], ['in', 25.4], ['ft', 304.8]]);

/** Optional call evidence from a fresh GraphSession capture, never a V2 node or a reconstructed array. */
export type ObservedPattern = {seed:string; outputs:string[]; count:number; frame:DesignFrame} & (
  | {op:'linear_pattern_rsolidlist'; direction:Vector; spacing:{mm:number; direct?:string}}
  | {op:'radial_pattern_rsolidlist'; center:Vector; axis:Vector; total_rotation_angle:number}
);

/**
 * Check call evidence against the complete validated DAG, whose nodes all reach the root.
 * Reject the optional batch on conflicting ownership. Boolean consumption is a separate export decision.
 */
export function parseObservedPatterns(value:unknown, record:DesignRecord, observed:ReadonlySet<string>):ObservedPattern[]|undefined {
  if (record.engine!=='GraphSession' || !Array.isArray(value) || !value.length || value.length>record.nodes.length/2) return;
  const nodes=new Map(record.nodes.map(n=>[n.id,n]));
  const members=new Set<string>();
  const result:ObservedPattern[]=[];
  for (const row of value) {
    if (!plain(row) || !key(row.seed) || !nodes.has(row.seed) || !frame(row.frame)
      || !Array.isArray(row.outputs) || row.outputs.length!==row.count || row.outputs.length<2
      || row.outputs.length>nodes.size-members.size || !row.outputs.every(key)) return;
    const base={seed:row.seed,outputs:row.outputs,count:row.outputs.length,frame:row.frame};
    const common=['seed','outputs','count','frame','op'];
    let pattern:ObservedPattern;
    if (row.op==='linear_pattern_rsolidlist') {
      if (!fields(row,[...common,'direction','spacing']) || !direction(row.direction)
        || !plain(row.spacing) || !fields(row.spacing,['mm','direct']) || !positive(row.spacing.mm)) return;
      const {mm,direct}=row.spacing;
      if (direct!==undefined) {
        if (!key(direct) || !observed.has(direct)) return;
        const p=record.parameters.find(p=>p.name===direct);
        if (!p || lengthUnits.get(p.unit ?? 'mm')!==(p.unit_scale ?? 1) || p.value*(p.unit_scale ?? 1)!==mm) return;
      }
      pattern={...base,op:row.op,direction:row.direction,spacing:direct===undefined ? {mm} : {mm,direct}};
    } else if (row.op==='radial_pattern_rsolidlist') {
      if (!fields(row,[...common,'center','axis','total_rotation_angle']) || !vector(row.center)
        || !direction(row.axis) || !positive(row.total_rotation_angle)) return;
      pattern={...base,op:row.op,center:row.center,axis:row.axis,total_rotation_angle:row.total_rotation_angle};
    } else return;
    for (const [i,id] of pattern.outputs.entries()) {
      const n=nodes.get(id);
      if (!n || members.has(id) || n.inputs.length!==1 || n.inputs[0]!==pattern.seed || n.untraced_parameters
        || !(['origin','x_axis','y_axis','z_axis'] as const).every(k=>n.frame[k].every((v,j)=>v===pattern.frame[k][j]))) return;
      members.add(id);
      const refs=Object.keys(n.parameter_refs);
      const {vector:move,origin,axis,angle}=n.params;
      if (i===0) {
        if (n.op!=='make_translate_rshape' || !vector(move) || move.some(v=>v!==0) || refs.length) return;
      } else if (pattern.op==='radial_pattern_rsolidlist') {
        if (n.op!=='make_rotate_rshape' || refs.length || !vector(origin) || !vector(axis)
          || origin.some((v,j)=>v!==pattern.center[j]) || axis.some((v,j)=>v!==pattern.axis[j])
          || angle!==pattern.total_rotation_angle/pattern.count*i) return;
      } else {
        if (n.op!=='make_translate_rshape' || !vector(move)) return;
        const norm=Math.hypot(...pattern.direction);
        const {mm,direct}=pattern.spacing;
        if (!Number.isFinite(norm) || refs.length!==(direct ? pattern.direction.filter(v=>v!==0).length : 0)) return;
        for (const [j,v] of pattern.direction.entries()) {
          const factor=i*(v/norm), path='vector.'+j;
          if (!sameArgument(move[j],factor*mm)) return;
          if (!direct || !v) continue;
          const scale=n.parameter_scales?.[path];
          if (n.direct_parameters?.[path]===direct && factor===1) continue;
          if (!scale || scale.parameter!==direct || !sameArgument(scale.op==='multiply' ? scale.constant : 1/scale.constant,factor)) return;
        }
      }
    }
    result.push(pattern);
  }
  return result;
}

function lengthPath(op: string, path: string) {
  switch (op) {
    case 'box': return /^(width|height|depth)$/.test(path);
    case 'make_box_rsolid': return /^(width|height|depth|bottom_face_center\.[012])$/.test(path);
    case 'cylinder': return /^(radius|height)$/.test(path);
    case 'make_cylinder_rsolid': return /^(radius|height|bottom_face_center\.[012])$/.test(path);
    case 'sphere': case 'fillet': return path === 'radius';
    case 'cone': return /^(radius[12]|height)$/.test(path);
    case 'make_cone_rsolid': return /^(bottom_radius|top_radius|height|bottom_face_center\.[012])$/.test(path);
    case 'make_point_rvertex': case 'translate': case 'extrude': return /^[xyz]$/.test(path);
    case 'make_translate_rshape': return /^vector\.[012]$/.test(path);
    case 'make_extrude_rsolid': case 'chamfer': return path === 'distance';
    case 'smooth_fillet': return path === 'setback';
    case 'shell': return path === 'thickness';
    case 'rotate': case 'revolve': case 'make_rotate_rshape': case 'make_revolve_rsolid': case 'mirror':
      return /^origin\.[012]$/.test(path);
    case 'make_mirror_rshape': return /^plane_origin\.[012]$/.test(path);
    case 'scale': return /^center\.[012]$/.test(path);
    case 'make_line_redge': case 'make_segment_wire': return /^(start|end)\.[012]$/.test(path);
    case 'arc': case 'make_three_point_arc_redge': case 'make_three_point_arc_wire':
      return /^(start|middle|end)\.[012]$/.test(path);
    case 'make_angle_arc_redge': case 'make_angle_arc_wire': case 'make_sphere_rsolid':
    case 'circle_profile': case 'make_circle_redge': case 'make_circle_face': case 'make_circle_wire':
      return /^(radius|center\.[012])$/.test(path);
    case 'make_rectangle_face': case 'make_rectangle_wire': return /^(width|height|center\.[012])$/.test(path);
    case 'helix': case 'make_helix_redge': case 'make_helix_wire': return /^(radius|height|pitch|center\.[012])$/.test(path);
    case 'polyline': case 'make_polyline_wire': case 'interpolate': case 'make_interpolated_spline_redge':
    case 'make_interpolated_spline_wire': return /^points\.\d+\.[012]$/.test(path);
    case 'bspline': case 'make_spline_redge': case 'make_spline_wire': return /^control_points\.\d+\.[012]$/.test(path);
    case 'fit_surface': case 'bezier_surface': case 'fit_point_grid_rface': return /^points\.\d+\.\d+\.[012]$/.test(path);
    case 'make_bezier_surface_rface': case 'make_bspline_surface_rface':
      return /^control_points\.\d+\.\d+\.[012]$/.test(path);
    default: return false;
  }
}

/** Check a whole witness against already parsed, unit-normalized bindings. */
export function exactSurfaceSlopes(value: unknown, record: DesignRecord, observed: ReadonlySet<string>): ExactSlope[] | undefined {
  if (!Array.isArray(value) || !value.length) return;
  const nodes = new Map(record.nodes.map(node => [node.id, node]));
  const seen = new Set<string>();
  const slopes: ExactSlope[] = [];
  for (const item of value) {
    if (!plain(item) || !fields(item, ['node', 'path', 'parameter', 'numerator', 'denominator'])) return;
    const {node, path, parameter, numerator, denominator} = item;
    if (typeof node !== 'string' || typeof path !== 'string' || typeof parameter !== 'string' || !observed.has(parameter)
      || !finite(numerator) || !Number.isSafeInteger(numerator) || numerator === 0
      || !finite(denominator) || !Number.isSafeInteger(denominator) || denominator <= 1) return;
    const feature = nodes.get(node);
    if (!feature || !['bezier_surface', 'fit_surface', 'fit_point_grid_rface', 'make_bezier_surface_rface', 'make_bspline_surface_rface'].includes(feature.op)
      || !lengthPath(feature.op, path)) return;
    const key = node + '\0' + path + '\0' + parameter;
    if (seen.has(key)) return;
    seen.add(key);
    const scale = feature.parameter_scales?.[path];
    const affine = feature.parameter_affines?.[path];
    const slope = scale?.op === 'multiply' && scale.parameter === parameter ? scale.constant
      : affine?.parameter === parameter ? affine.scale
      : feature.parameter_combinations?.[path]?.terms.find(term => term.parameter === parameter)?.scale;
    if (numerator / denominator !== slope) return;
    let a = Math.abs(numerator), b = denominator;
    while (b) [a, b] = [b, a % b];
    if (a !== 1) return;
    let odd = denominator;
    while (odd % 2 === 0) odd /= 2;
    if (odd === 1) return;
    slopes.push({node, path, parameter, numerator, denominator});
  }
  return slopes;
}

function dependencies(node: Record<string, unknown>, names: Map<string, number>, lengths: Set<string>) {
  const refs = node.parameter_refs;
  const direct = node.direct_parameters === undefined ? {} : node.direct_parameters;
  const scales = node.parameter_scales === undefined ? {} : node.parameter_scales;
  const affines = node.parameter_affines === undefined ? {} : node.parameter_affines;
  const combinations = node.parameter_combinations === undefined ? {} : node.parameter_combinations;
  if (!plain(refs) || !plain(direct) || !plain(scales) || !plain(affines) || !plain(combinations)) return false;
  const rules = [...Object.keys(direct), ...Object.keys(scales), ...Object.keys(affines), ...Object.keys(combinations)];
  if (new Set(rules).size !== rules.length || rules.some(k => !Object.hasOwn(refs, k))) return false;
  for (const [path, refsAtPath] of Object.entries(refs)) {
    const parts = path.split('.');
    if (parts[0] === 'uv_outer' || parts[0] === 'uv_holes') return false;
    let item: unknown = node.params;
    for (const part of parts) {
      if (!key(part) || !(plain(item) || Array.isArray(item)) || !Object.hasOwn(item, part)) return false;
      if (Array.isArray(item)) {
        if (!/^(0|[1-9]\d*)$/.test(part)) return false;
        item = item[Number(part)];
      } else item = item[part];
    }
    if (!finite(item) || !Array.isArray(refsAtPath) || !refsAtPath.length
      || new Set(refsAtPath).size !== refsAtPath.length || !refsAtPath.every(name => names.has(name))) return false;
    const parameter = refsAtPath[0], numeric = names.get(parameter)!;
    if (Object.hasOwn(direct, path) && (refsAtPath.length !== 1 || direct[path] !== parameter || !sameArgument(item, numeric))) return false;
    if (Object.hasOwn(scales, path)) {
      const scale = scales[path];
      if (!plain(scale) || !fields(scale, ['parameter', 'op', 'constant']) || refsAtPath.length !== 1
        || scale.parameter !== parameter || (scale.op !== 'multiply' && scale.op !== 'divide')
        || !finite(scale.constant) || scale.constant === 0
        || !sameArgument(item, scale.op === 'multiply' ? numeric * scale.constant : numeric / scale.constant)) return false;
    }
    if (Object.hasOwn(affines, path)) {
      const affine = affines[path];
      if (!plain(affine) || !fields(affine, ['parameter', 'scale', 'offset_mm']) || refsAtPath.length !== 1
        || affine.parameter !== parameter || !lengths.has(parameter) || typeof node.op !== 'string' || !lengthPath(node.op, path)
        || !finite(affine.scale) || affine.scale === 0 || !finite(affine.offset_mm)) return false;
      // Match CADFlow's roundoff limit when folding pole offsets nearly cancels a term.
      const term = numeric * affine.scale;
      const pole = node.op === 'bezier_surface' || node.op === 'make_bezier_surface_rface' || node.op === 'make_bspline_surface_rface';
      if (!sameArgument(item, term + affine.offset_mm, pole ? Math.max(Math.abs(term), Math.abs(affine.offset_mm)) : 0)) return false;
    }
    if (Object.hasOwn(combinations, path)) {
      const rule = combinations[path];
      if (!plain(rule) || !fields(rule, ['terms', 'offset_mm']) || !finite(rule.offset_mm)
        || typeof node.op !== 'string' || !lengthPath(node.op, path) || !Array.isArray(rule.terms)
        || rule.terms.length !== refsAtPath.length || refsAtPath.length < 2 || refsAtPath.length > 16) return false;
      let sum = 0, magnitude = 0;
      for (const [i, term] of rule.terms.entries()) {
        const name = refsAtPath[i];
        if (!plain(term) || !fields(term, ['parameter', 'scale']) || term.parameter !== name
          || !lengths.has(name) || !finite(term.scale) || term.scale === 0) return false;
        const contribution = names.get(name)! * term.scale;
        sum += contribution;
        magnitude += Math.abs(contribution);
      }
      // Contributions can cancel when a position is near the origin.
      const tolerance = 1e-12 * Math.max(1, Math.abs(item), Math.abs(rule.offset_mm), magnitude);
      if (!finite(magnitude) || Math.abs(item - (sum + rule.offset_mm)) > tolerance) return false;
    }
  }
  return true;
}

function clampedAxis(degree: unknown, knots: unknown, mults: unknown, poles: number): knots is number[] {
  if (!positive(degree) || !Number.isInteger(degree) || degree > 25 || degree >= poles
    || !Array.isArray(knots) || knots.length < 2 || knots.length > poles
    || !Array.isArray(mults) || mults.length !== knots.length) return false;
  let count = degree + 1;
  const last = knots.length - 1;
  for (let i = 0; i <= last; i++) {
    if (!finite(knots[i]) || (i && knots[i] <= knots[i-1])) return false;
    const m = mults[i];
    if (i === 0 || i === last) {
      if (m !== degree + 1) return false;
    } else {
      if (!positive(m) || !Number.isInteger(m) || m > degree) return false;
      count += m;
    }
  }
  return count === poles && finite(knots[last] - knots[0]);
}

function fixedUvTrims({uv_outer, uv_holes}: Record<string, unknown>, u: number[], v: number[]) {
  function ring(vertices: unknown) {
    if (!Array.isArray(vertices) || vertices.length < 3 || !vertices.every(point =>
      Array.isArray(point) && point.length === 2 && finite(point[0]) && finite(point[1])
      && u[0] <= point[0] && point[0] <= u[u.length - 1] && v[0] <= point[1] && point[1] <= v[v.length - 1])) return false;
    // An optional closing point does not count toward the three required vertices.
    const first = vertices[0], last = vertices[vertices.length - 1];
    return vertices.length > 3 || first[0] !== last[0] || first[1] !== last[1];
  }
  return (uv_outer === undefined || ring(uv_outer))
    && (uv_holes === undefined || (Array.isArray(uv_holes) && uv_holes.length > 0 && uv_holes.every(ring)));
}

// Measurements are in the evaluated input body's coordinates. Older v2 selections have no measurements.
function selectedEdgesValid({edges, edge_indices, selected_edges}: Record<string, unknown>) {
  if (edges !== null && edge_indices !== null) return false;
  const indices = edges ?? edge_indices;
  if (!Array.isArray(indices) || !indices.length || new Set(indices).size !== indices.length
    || !Array.isArray(selected_edges) || selected_edges.length !== indices.length) return false;
  for (const [i, index] of indices.entries()) {
    const edge = selected_edges[i];
    if (!Number.isSafeInteger(index) || index < 0 || !plain(edge) || !fields(edge, ['index', 'length', 'center', 'endpoints'])
      || edge.index !== index || !positive(edge.length) || !vector(edge.center)
      || !Array.isArray(edge.endpoints) || edge.endpoints.length !== 2
      || !vector(edge.endpoints[0]) || !vector(edge.endpoints[1])) return false;
  }
  return true;
}

// Graph topology references are hints, not Model measurements. Runtime node IDs
// are distinct from design IDs. Only ordered design inputs establish lineage.
function graphEdgesValid(finish: DesignFeature, nodes: Map<string, DesignFeature>, solidSources: ReadonlySet<string>) {
  const [source, ...inputs] = finish.inputs;
  const dimension = finish.op === 'make_fillet_rsolid' ? 'radius' : 'distance';
  const {edge_count, selected_edges: refs, selected_edge_node_ids: ids} = finish.params;
  if (!fields(finish.params, [dimension,'edge_count','selected_edges','selected_edge_node_ids'])
    || !positive(finish.params[dimension]) || !inputs.length || edge_count !== inputs.length
    || new Set(finish.inputs).size !== finish.inputs.length
    || !Array.isArray(refs) || refs.length !== edge_count || !Array.isArray(ids) || ids.length !== edge_count
    || !ids.every(key) || new Set(ids).size !== edge_count
    || Object.keys(finish.parameter_refs).some(path=>path !== dimension)) return false;
  if (!solidSources.has(source)) return false;
  let graph: string | undefined, owner: string | undefined;
  const topology = new Set<string>(), runtime = new Set(ids);
  for (const [i, id] of inputs.entries()) {
    const selection = nodes.get(id), ref = refs[i];
    if (selection?.op !== 'make_select_redge' || selection.inputs.length !== 1 || selection.inputs[0] !== source
      || selection.params.target_kind !== 'edge' || !fields(selection.params,['target_kind','geo_selector'])
      || Object.keys(selection.parameter_refs).length) return false;
    const geo = selection.params.geo_selector;
    if (!plain(geo) || geo.mode !== 'geo_exact' || geo.kind !== 'edge' || !positive(geo.length)
      || !vector(geo.center) || !plain(geo.metadata_geo)
      || !fields(geo,['mode','kind','metadata_geo','bbox','geom_type','length','center','start','end'])
      || (geo.geom_type !== undefined && !text(geo.geom_type))) return false;
    const index = geo.metadata_geo.edge_index, box = geo.bbox;
    if (index !== undefined && (!finite(index) || !Number.isSafeInteger(index) || index < 0)) return false;
    if (box !== undefined && (!plain(box) || !fields(box,['min','max']) || !vector(box.min) || !vector(box.max)
      || box.min.some((v,j)=>v > (box.max as Vector)[j]))) return false;
    if (!plain(ref) || !fields(ref,['graph_id','node_id','output_slot','kind','topo_id','selector_hint'])
      || !key(ref.graph_id) || !key(ref.node_id) || !key(ref.topo_id) || ref.kind !== 'EDGE' || ref.output_slot !== 0
      || topology.has(ref.topo_id)) return false;
    topology.add(ref.topo_id);
    graph ??= ref.graph_id;
    if (ref.graph_id !== graph) return false;
    // Serialization precedes creation of missing selection nodes. An already
    // selected edge refers to its own runtime ID, otherwise to the source.
    if (ref.node_id !== ids[i]) {
      owner ??= ref.node_id;
      if (runtime.has(ref.node_id) || ref.node_id !== owner) return false;
    }
    const hint = ref.selector_hint;
    if (!plain(hint) || !fields(hint,['kind','tags','length','start','end','center']) || hint.kind !== 'edge'
      || !Array.isArray(hint.tags) || !hint.tags.every(text) || hint.length !== geo.length) return false;
    if (hint.center !== undefined) {
      if (!vector(hint.center) || hint.start !== undefined || hint.end !== undefined
        || geo.start !== undefined || geo.end !== undefined || !hint.center.every((v,j)=>v === (geo.center as Vector)[j])) return false;
    } else for (const end of ['start','end']) {
      const a = hint[end], b = geo[end];
      if (!vector(a) || !vector(b) || !a.every((v,j)=>v === b[j])) return false;
    }
  }
  return true;
}

function argumentsValid(op: string, p: Record<string, unknown>, count: number, engine: DesignRecord['engine']) {
  const points = (v: unknown) => Array.isArray(v) && v.length >= 2 && v.every(vector);
  const graphOp = /^(make_|fit_point_grid_|sew_faces_|fill_holes_|free_boundaries_|apply_tag_|add_|constrain_)/.test(op);
  if (graphOp !== (engine === 'GraphSession')) return false;
  if (op !== 'make_bspline_surface_rface' && (p.uv_outer !== undefined || p.uv_holes !== undefined)) return false;
  if (op === 'make_fillet_rsolid' || op === 'make_chamfer_rsolid') return count >= 2;
  if (p.selected_edges !== undefined && ((op !== 'fillet' && op !== 'chamfer') || !selectedEdgesValid(p))) return false;
  switch (op) {
    case 'box': case 'make_box_rsolid':
      return !count && positive(p.width) && positive(p.height) && positive(p.depth) && (op === 'box' || vector(p.bottom_face_center));
    case 'cylinder': case 'make_cylinder_rsolid':
      return !count && positive(p.radius) && positive(p.height)
        && (op === 'cylinder' || (vector(p.bottom_face_center) && direction(p.axis)));
    case 'sphere': case 'make_sphere_rsolid':
      return !count && positive(p.radius) && (op === 'sphere' || vector(p.center));
    case 'cone': case 'make_cone_rsolid': {
      const a = op === 'cone' ? p.radius1 : p.bottom_radius, b = op === 'cone' ? p.radius2 : p.top_radius;
      return !count && finite(a) && finite(b) && a >= 0 && b >= 0 && a !== b && positive(p.height)
        && (op === 'cone' || (vector(p.bottom_face_center) && direction(p.axis)));
    }
    case 'make_point_rvertex': return !count && finite(p.x) && finite(p.y) && finite(p.z);
    case 'make_line_redge': case 'make_segment_wire': return !count && vector(p.start) && vector(p.end);
    case 'make_rectangle_face': case 'make_rectangle_wire':
      return !count && positive(p.width) && positive(p.height) && vector(p.center) && direction(p.normal);
    case 'circle_profile': case 'make_circle_wire': case 'make_circle_redge': case 'make_circle_face':
      return !count && positive(p.radius) && vector(p.center) && direction(p.normal);
    case 'arc': case 'make_three_point_arc_redge': case 'make_three_point_arc_wire':
      return !count && vector(p.start) && vector(p.middle) && vector(p.end);
    case 'make_angle_arc_redge': case 'make_angle_arc_wire':
      return !count && positive(p.radius) && vector(p.center) && direction(p.normal) && finite(p.start_angle) && finite(p.end_angle);
    case 'polyline': case 'make_polyline_wire':
      return !count && points(p.points) && typeof p.closed === 'boolean';
    case 'interpolate': case 'make_interpolated_spline_redge': case 'make_interpolated_spline_wire':
      return !count && points(p.points) && typeof p.periodic === 'boolean' && positive(p.tolerance);
    case 'helix': case 'make_helix_redge': case 'make_helix_wire':
      return !count && positive(p.radius) && finite(p.height) && finite(p.pitch) && vector(p.center)
        && direction(op === 'helix' ? p.direction : p.dir);
    case 'bspline': case 'make_spline_redge': case 'make_spline_wire':
      return !count && points(p.control_points) && positive(p.degree) && Number.isInteger(p.degree)
        && Array.isArray(p.knots) && p.knots.length >= 2 && p.knots.every(finite)
        && Array.isArray(p.multiplicities) && p.multiplicities.length === p.knots.length
        && p.multiplicities.every(n => positive(n) && Number.isInteger(n))
        && (p.weights == null || (Array.isArray(p.weights) && p.weights.every(positive)
          && Array.isArray(p.control_points) && p.weights.length === p.control_points.length));
    case 'translate': case 'extrude':
      return count === 1 && finite(p.x) && finite(p.y) && finite(p.z) && (op === 'translate' || !!(p.x || p.y || p.z));
    case 'make_translate_rshape': return count === 1 && vector(p.vector);
    case 'make_extrude_rsolid': return count === 1 && direction(p.direction) && finite(p.distance) && p.distance !== 0;
    case 'rotate': case 'revolve': case 'make_rotate_rshape': case 'make_revolve_rsolid':
      return count === 1 && direction(p.axis) && vector(p.origin) && finite(op.startsWith('make_') ? p.angle : p.degrees);
    case 'mirror': return count === 1 && direction(p.normal) && vector(p.origin);
    case 'make_mirror_rshape': return count === 1 && direction(p.plane_normal) && vector(p.plane_origin);
    case 'scale': return count === 1 && vector(p.center) && finite(p.factor) && p.factor !== 0;
    case 'cut': case 'union': case 'intersect': case 'ruled_surface': case 'make_ruled_surface_rface':
    case 'make_sweep_rsolid': case 'make_2d_cut_rface': case 'make_2d_union_rface': case 'make_2d_intersect_rface':
      return count === 2;
    case 'sweep': return count === 2 && typeof p.solid === 'boolean' && typeof p.frenet === 'boolean';
    case 'make_cut_rsolid': return count >= 2 && p.tool_count === count - 1;
    case 'make_union_rsolid': case 'make_intersect_rsolid': return count >= 2 && p.input_count === count;
    case 'fillet': return count === 1 && positive(p.radius);
    case 'smooth_fillet': return count === 1 && positive(p.setback);
    case 'chamfer': return count === 1 && positive(p.distance);
    case 'shell': return count === 1 && finite(p.thickness) && p.thickness !== 0;
    case 'face': case 'shell_to_solid': case 'twisted_sweep': case 'make_face_from_wire_rface':
    case 'make_twisted_sweep_rsolid': case 'fill_holes_rshell': return count === 1;
    case 'make_face_from_wires_rface': return count > 0 && p.inner_wire_count === count - 1;
    case 'make_wire_from_edges_rwire': return count > 0 && p.edge_count === count;
    case 'make_loft_rshell': return count >= 2 && p.section_count === count;
    case 'make_loft_rsolid': return count >= 2 && p.profile_count === count;
    case 'loft': return count >= 2 && typeof p.solid === 'boolean' && typeof p.ruled === 'boolean';
    case 'sew': return count > 0 && positive(p.tolerance);
    case 'sew_faces_rshell': return count > 0 && p.face_count === count && positive(p.tolerance);
    case 'closed_wire': case 'filling_surface': case 'make_surface_patch_rface': return count > 0;
    case 'blend_surface': return count === 4;
    case 'gordon_surface': case 'make_gordon_surface_rface': return count >= 4;
    case 'make_bspline_surface_rface': {
      const grid = p.control_points;
      if (count || !fields(p, ['control_points', 'u_degree', 'v_degree', 'u_knots', 'v_knots', 'u_mults', 'v_mults',
        'weights', 'tag_prefix', 'uv_outer', 'uv_holes'])
        || (p.tag_prefix != null && typeof p.tag_prefix !== 'string')
        || !Array.isArray(grid) || grid.length < 2 || !grid.every(points)) return false;
      const width = grid[0].length;
      return grid.every(row => row.length === width)
        && clampedAxis(p.u_degree, p.u_knots, p.u_mults, grid.length)
        && clampedAxis(p.v_degree, p.v_knots, p.v_mults, width)
        && fixedUvTrims(p, p.u_knots, p.v_knots)
        && (p.weights == null || (Array.isArray(p.weights) && p.weights.length === grid.length
          && p.weights.every(row => Array.isArray(row) && row.length === width && row.every(positive))));
    }
    case 'fit_surface': case 'bezier_surface': case 'make_bezier_surface_rface': case 'fit_point_grid_rface': {
      const grid = op === 'make_bezier_surface_rface' ? p.control_points : p.points;
      return !count && Array.isArray(grid) && grid.length >= 2 && grid.every(points) && grid.every(row => row.length === grid[0].length);
    }
    case 'make_shell_rsolid': case 'apply_tag_rselection':
    case 'free_boundaries_rwirelist': return count > 0;
    default: return graphOp && /(_rsketch|_from_sketch_r(face|wire)|^make_select_r[a-z]+)$/.test(op);
  }
}

const maxDesignNodes = 16_384;
// Even a one-character operand uses four JSON bytes including its delimiter.
// Preserve the densest old 2 MiB graphs while bounding repeated references.
const maxDesignInputs = 512 * 1024;

/**
 * Reads bounded JSON, requiring a complete, ordered DAG and resolved parameter references.
 * @param value The design_record field of a build manifest.
 * @returns The record or undefined. A record alone does not establish export support or geometric equivalence.
 */
export function parseDesignRecord(value: unknown): DesignRecord | undefined {
  if (!plain(value) || !fields(value, ['version', 'engine', 'root', 'parameters', 'nodes']) || value.version !== 2
    || (value.engine !== 'Model' && value.engine !== 'GraphSession') || !key(value.root)
    || !Array.isArray(value.parameters) || value.parameters.length > 1024
    || !Array.isArray(value.nodes) || !value.nodes.length || value.nodes.length > maxDesignNodes) return;
  let remainingInputs = maxDesignInputs;
  const solidSources = new Set<string>();
  const names = new Map<string, number>(), lengths = new Set<string>(), ids = new Map<string, DesignFeature>(), used = new Set<string>();
  for (const p of value.parameters) {
    if (!plain(p) || !fields(p, ['name', 'value', 'unit', 'unit_scale', 'label']) || !key(p.name) || names.has(p.name) || !finite(p.value)
      || (p.unit_scale !== undefined && (!positive(p.unit_scale) || !text(p.unit)))
      || (p.unit !== undefined && !text(p.unit)) || (p.label !== undefined && !text(p.label))) return;
    const numeric = p.value * (p.unit_scale ?? 1);
    if (!finite(numeric)) return;
    names.set(p.name, numeric);
    if (lengthUnits.get(p.unit ?? 'mm') === (p.unit_scale ?? 1)) lengths.add(p.name);
  }
  for (const n of value.nodes) {
    if (!plain(n) || !fields(n, ['id', 'id_source', 'op', 'inputs', 'params', 'frame', 'parameter_refs',
      'direct_parameters', 'parameter_scales', 'parameter_affines', 'parameter_combinations', 'untraced_parameters', 'label', 'role'])
      || (n.untraced_parameters !== undefined && (!Array.isArray(n.untraced_parameters)
        || !n.untraced_parameters.length || n.untraced_parameters.length > names.size
        || new Set(n.untraced_parameters).size !== n.untraced_parameters.length
        || !n.untraced_parameters.every(k => names.has(k))))
      || (n.id_source !== 'name' && n.id_source !== 'section' && n.id_source !== 'auto')
      || (n.id_source !== 'auto' && !text(n.label))
      || !key(n.id) || ids.has(n.id) || !key(n.op) || !/^[a-z][a-z0-9_]*$/.test(n.op)
      || !Array.isArray(n.inputs) || n.inputs.length > maxDesignNodes || n.inputs.length > remainingInputs || !frame(n.frame)
      || !plain(n.params) || !data(n.params) || !argumentsValid(n.op, n.params, n.inputs.length, value.engine)
      || !dependencies(n, names, lengths) || (n.label !== undefined && !text(n.label))) return;
    if (n.role !== undefined && !(n.role === 'hole' && ['cut', 'make_cut_rsolid'].includes(n.op))
      && !(n.role === 'boss' && ['union', 'make_union_rsolid'].includes(n.op))) return;
    remainingInputs -= n.inputs.length;
    for (const id of n.inputs) {
      if (!ids.has(id)) return;
      used.add(id);
    }
    const feature = n as DesignFeature;
    if ((n.op === 'make_fillet_rsolid' || n.op === 'make_chamfer_rsolid') && !graphEdgesValid(feature,ids,solidSources)) return;
    // Topological order lets every placement inherit its source's solid status once.
    if (n.op.endsWith('_rsolid') || (['make_translate_rshape','make_rotate_rshape','make_mirror_rshape'].includes(n.op)
      && solidSources.has(n.inputs[0]))) solidSources.add(n.id);
    ids.set(n.id,feature);
  }
  if (value.nodes.at(-1).id !== value.root || used.size !== ids.size - 1) return;
  return value as DesignRecord;
}
