import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDesignRecord, type DesignFeature, type DesignRecord } from '../shared/design-record.js';

function fixture(): DesignRecord {
  const frame: DesignFeature['frame'] = { origin: [3, 7, 11], x_axis: [1, 0, 0], y_axis: [0, 0, -1], z_axis: [0, 1, 0] };
  return {
    version: 2, engine: 'Model', root: 'drilled',
    parameters: [{ name: 'width', value: 20 }, { name: 'D', value: 0.4, unit: 'cm', unit_scale: 10 }],
    nodes: [
      { id: 'base', id_source: 'name', label: 'stock', op: 'box', frame, inputs: [],
        params: { width: 20, height: 7, depth: 20 }, parameter_refs: { width: ['width'] }, direct_parameters: { width: 'width' } },
      { id: 'tool', id_source: 'auto', op: 'cylinder', frame, inputs: [], params: { radius: 2, height: 10 },
        parameter_refs: { radius: ['D'] }, parameter_scales: { radius: { parameter: 'D', op: 'divide', constant: 2 } } },
      { id: 'drilled', id_source: 'section', label: 'Bore', role: 'hole', op: 'cut', frame,
        inputs: ['base', 'tool'], params: {}, parameter_refs: {} },
    ],
  };
}

test('preserves explicit bindings, unit conversion and ordered operands without binding equal literals', () => {
  const record = fixture();
  assert.deepEqual(parseDesignRecord(record), record);
  assert.equal(record.nodes[0].direct_parameters?.depth, undefined);
  assert.equal(record.nodes[1].direct_parameters, undefined);
  record.nodes[1].parameter_scales!.radius = { parameter: 'D', op: 'multiply', constant: 0.5 };
  assert.deepEqual(parseDesignRecord(record), record);
});

test('accepts rounding in canonical dimensions without treating raw units, tiny values or overflow as equivalent', () => {
  const r = fixture(), tool = r.nodes[1];
  r.parameters[1].value = 0.1;
  tool.parameter_scales!.radius = { parameter: 'D', op: 'multiply', constant: 0.2 };
  tool.params.radius = (0.1 * 0.2) * 10;
  assert.notEqual(tool.params.radius, (0.1 * 10) * 0.2);
  assert.deepEqual(parseDesignRecord(r), r);
  tool.params.radius = 0.02;
  assert.equal(parseDesignRecord(r), undefined);
  tool.params.radius = 0.2 + 1e-12;
  assert.equal(parseDesignRecord(r), undefined);
  tool.parameter_scales!.radius.constant = 1e-25;
  tool.params.radius = 2e-25;
  assert.equal(parseDesignRecord(r), undefined);
  tool.parameter_scales!.radius.constant = Number.MAX_VALUE;
  r.parameters[1].value = 2;
  assert.equal(parseDesignRecord(r), undefined);
  delete tool.parameter_scales;
  tool.direct_parameters = { radius: 'D' };
  tool.params.radius = 20.000000000000004;
  assert.deepEqual(parseDesignRecord(r), r);
  tool.params.radius = 2;
  assert.equal(parseDesignRecord(r), undefined);
});

test('preserves repeated workplane dependencies without giving composite offsets a direct driver', () => {
  const r = fixture();
  r.root = 'pad';
  r.nodes[0] = { id: 'base', id_source: 'auto', op: 'circle_profile', inputs: [], frame: r.nodes[0].frame,
    params: { radius: 5, center: [0, 0, 0], normal: [0, 0, 1] }, parameter_refs: {} };
  r.nodes.splice(1, 2, { id: 'pad', id_source: 'auto', op: 'extrude', inputs: ['base'], frame: r.nodes[0].frame,
    params: { x: 20, y: 22, z: 10 }, parameter_refs: { x: ['width'], y: ['width'], z: ['width'] },
    direct_parameters: { x: 'width' }, parameter_scales: { z: { parameter: 'width', op: 'divide', constant: 2 } } });
  assert.deepEqual(parseDesignRecord(r), r);
  r.nodes[1].direct_parameters!.y = 'width';
  assert.equal(parseDesignRecord(r), undefined);
  delete r.nodes[1].direct_parameters!.y;
  r.nodes[1].parameter_refs['vector.2'] = ['width'];
  assert.equal(parseDesignRecord(r), undefined);
});

test('validates exclusive affine dimensions and placements in canonical mm', () => {
  const r = fixture();
  const tool = r.nodes[1];
  tool.parameter_refs.height = ['D'];
  tool.parameter_affines = { height: { parameter: 'D', scale: 2, offset_mm: 2 } };
  const move: DesignFeature = { id: 'place', id_source: 'auto', op: 'translate', frame: tool.frame,
    inputs: ['drilled'], params: { x: -3, y: 6, z: 0 }, parameter_refs: { x: ['D'], y: ['D', 'width'] },
    parameter_affines: { x: { parameter: 'D', scale: -2, offset_mm: 5 } } };
  r.nodes.push(move);
  r.root = 'place';
  assert.deepEqual(parseDesignRecord(r), r);
  tool.params.height = 10.000000000000002;
  assert.deepEqual(parseDesignRecord(r), r);
  for (const change of [
    { parameter: 'width' }, { scale: 0, offset_mm: 10 }, { scale: Infinity },
    { offset_mm: NaN }, { offset_mm: 2.000001 }, { extra: 1 },
  ]) {
    const bad = structuredClone(r);
    Object.assign(bad.nodes[1].parameter_affines!.height, change);
    assert.equal(parseDesignRecord(bad), undefined);
  }
  for (const mutate of [
    (n: DesignFeature) => { n.parameter_refs.height.push('width'); },
    (n: DesignFeature) => { delete n.parameter_refs.height; },
    (n: DesignFeature) => { n.direct_parameters = { height: 'D' }; },
    (n: DesignFeature) => { n.parameter_scales!.height = { parameter: 'D', op: 'multiply', constant: 2.5 }; },
    (n: DesignFeature) => { n.params.height = 2.8; },
  ]) {
    const bad = structuredClone(r);
    mutate(bad.nodes[1]);
    assert.equal(parseDesignRecord(bad), undefined);
  }
  r.parameters[1].unit = 'deg';
  assert.equal(parseDesignRecord(r), undefined);
  r.parameters[1].unit = 'mm';
  assert.equal(parseDesignRecord(r), undefined);
  r.parameters[1].unit = 'cm';
  move.op = 'rotate';
  move.params = { origin: [0, 0, 0], axis: [0, 0, 1], degrees: -3 };
  move.parameter_refs = { degrees: ['D'] };
  move.parameter_affines = { degrees: { parameter: 'D', scale: -2, offset_mm: 5 } };
  assert.equal(parseDesignRecord(r), undefined);
  move.parameter_refs = { 'axis.2': ['D'] };
  move.parameter_affines = { 'axis.2': { parameter: 'D', scale: 1, offset_mm: -3 } };
  assert.equal(parseDesignRecord(r), undefined);
});

test('combinations require an exact ordered mapping of distinct length inputs, in canonical units', () => {
  const record = fixture(), tool = record.nodes[1];
  tool.parameter_refs.height = ['width', 'D'];
  tool.parameter_combinations = {height: {terms: [{parameter: 'width', scale: 0.75}, {parameter: 'D', scale: -2}], offset_mm: 3}};
  assert.deepEqual(parseDesignRecord(record), record);
  const rule = tool.parameter_combinations.height;
  for (const invalid of [
    {...rule, offset_mm: 3.01}, {...rule, terms: [...rule.terms].reverse()},
    {...rule, terms: [rule.terms[0], rule.terms[0]]}, {...rule, terms: rule.terms.slice(0, 1)},
    {...rule, terms: [{parameter: 'width', scale: 0}, rule.terms[1]], offset_mm: 18},
    {...rule, terms: [{parameter: 'width', scale: Number.MAX_VALUE}, rule.terms[1]]},
    {...rule, formula: 'arbitrary code'}, null,
  ]) {
    const bad = {...tool, parameter_combinations: {height: invalid}};
    assert.equal(parseDesignRecord({...record, nodes: [record.nodes[0], bad, record.nodes[2]]}), undefined);
  }
  record.parameters[0].unit = 'deg';
  assert.equal(parseDesignRecord(record), undefined);
  delete record.parameters[0].unit;
  tool.parameter_combinations.radius = rule;
  assert.equal(parseDesignRecord(record), undefined);
  delete tool.parameter_combinations.radius;
  delete tool.parameter_refs.height;
  assert.equal(parseDesignRecord(record), undefined);
});

test('Model finishes preserve ordered input edge measurements and dimension bindings across v2 captures', () => {
  const selected_edges = [
    {index: 7, length: 8, center: [4, 0, 0], endpoints: [[8, 0, 0], [0, 0, 0]]},
    {index: 0, length: 4 * Math.PI, center: [0, 0, 3], endpoints: [[2, 0, 3], [2, 0, 3]]},
  ];
  for (const [op, dimension] of [['fillet', 'radius'], ['chamfer', 'distance']]) {
    const record = fixture();
    const finish: DesignFeature = {id: 'finish', id_source: 'auto', op, inputs: [record.root], frame: record.nodes[0].frame,
      params: {[dimension]: 4}, parameter_refs: {[dimension]: ['D']}, direct_parameters: {[dimension]: 'D'}};
    record.nodes.push(finish);
    record.root = finish.id;
    assert.deepEqual(parseDesignRecord(record), record);
    finish.params = {[dimension]: 4, edges: null, edge_indices: null};
    assert.deepEqual(parseDesignRecord(record), record);
    for (const selector of ['edges', 'edge_indices']) {
      finish.params = {[dimension]: 4, edges: null, edge_indices: null, [selector]: [7, 0]};
      assert.deepEqual(parseDesignRecord(record), record);
      finish.params.selected_edges = selected_edges;
      assert.deepEqual(parseDesignRecord(JSON.parse(JSON.stringify(record))), record);
    }
  }
});

test('edge measurements require an explicit matching selection and finite geometry on a Model finish', () => {
  const record = fixture();
  const edge = {index: 0, length: 8, center: [4, 0, 0], endpoints: [[0, 0, 0], [8, 0, 0]]};
  const other = {...edge, index: 3, center: [4, 1, 0], endpoints: [[0, 1, 0], [8, 1, 0]]};
  const params = {radius: 1, edges: [0], edge_indices: null, selected_edges: [edge]};
  const finish: DesignFeature = {id: 'finish', id_source: 'auto', op: 'fillet', inputs: [record.root],
    frame: record.nodes[0].frame, params, parameter_refs: {}};
  record.nodes.push(finish);
  record.root = finish.id;
  assert.ok(parseDesignRecord(record));
  for (const change of [
    {edges: null}, {edge_indices: [0]}, {edges: [], selected_edges: []}, {selected_edges: null}, {selected_edges: edge},
    {edges: [0, 3]}, {edges: [3, 0], selected_edges: [edge, other]}, {edges: [0, 0], selected_edges: [edge, edge]},
    ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '0'].map(index => ({edges: [index], selected_edges: [{...edge, index}]})),
    ...[null, {...edge, index: 1}, {...edge, extra: 1}, {...edge, length: 0}, {...edge, length: -1}, {...edge, length: Infinity},
      {...edge, center: [4, 0]}, {...edge, center: [4, 0, NaN]}, {...edge, endpoints: [[0, 0, 0]]},
      {...edge, endpoints: [[0, 0], [8, 0, 0]]}, {...edge, endpoints: [[0, 0, 0], [8, 0, Infinity]]},
    ].map(bad => ({selected_edges: [bad]})),
  ]) {
    finish.params = {...params, ...change};
    assert.equal(parseDesignRecord(record), undefined, JSON.stringify(change));
  }
  finish.op = 'smooth_fillet';
  finish.params = {...params, setback: 1};
  assert.equal(parseDesignRecord(record), undefined);
});

test('Graph finishes preserve ordered selector ancestry and unknowns without manufacturing measured edges', () => {
  const frame = fixture().nodes[0].frame;
  const stock = {id:'stock',id_source:'auto',op:'make_box_rsolid',frame,inputs:[],parameter_refs:{},
    params:{width:13,height:17,depth:8,bottom_face_center:[0,0,0]}};
  const edges = [7, -2].map(x=>({length:8,start:[x,2,0],end:[x,2,8]}));
  const selects = edges.map((edge,i)=>({id:'sel'+i,id_source:'section',label:'same caption',op:'make_select_redge',
    frame,inputs:['stock'],parameter_refs:{},untraced_parameters:['D'],params:{target_kind:'edge',
      geo_selector:{mode:'geo_exact',kind:'edge',metadata_geo:{edge_index:2},geom_type:'LINE',...edge,
        center:[edge.start[0],2,4],bbox:{min:edge.start,max:edge.end}}}}));
  for (const op of ['make_fillet_rsolid','make_chamfer_rsolid']) {
    const ids = ['runtime-z','runtime-a'];
    const refs = edges.map((edge,i)=>({graph_id:'graph',node_id:ids[i],output_slot:0,kind:'EDGE',topo_id:'topo'+i,
      selector_hint:{kind:'edge',tags:['edge.boundary'],...edge}}));
    const dimension = op === 'make_fillet_rsolid' ? 'radius' : 'distance';
    const params = {[dimension]:1.5,edge_count:2,selected_edge_node_ids:ids,selected_edges:refs};
    const finish = {id:'finish',id_source:'auto',op,frame,inputs:['stock','sel0','sel1'],parameter_refs:{},params};
    const record = {version:2,engine:'GraphSession',root:'finish',parameters:[{name:'D',value:8}],
      nodes:[stock,...selects,finish]};
    const expected = structuredClone(record);
    assert.deepEqual(parseDesignRecord(record),expected);
    const withFinish = (change:object)=>({...record,nodes:[stock,...selects,{...finish,...change}]});
    const withParams = (change:object)=>withFinish({params:{...params,...change}});
    const moves = Array.from({length:2048}, (_,i)=>({id:'move'+i,id_source:'auto',op:'make_translate_rshape',
      frame,inputs:[i ? 'move'+(i-1) : stock.id],params:{vector:[i%2 ? -1 : 1,0,0]},parameter_refs:{}}));
    const placed = moves.at(-1)!.id;
    const placedSelects = selects.map(node=>({...node,inputs:[placed]}));
    const placedFinish = {...finish,inputs:[placed,'sel0','sel1']};
    assert.ok(parseDesignRecord({...record,nodes:[stock,...moves,...placedSelects,placedFinish]}));
    const line = {...stock,op:'make_line_redge',params:{start:[0,0,0],end:[1,0,0]}};
    assert.equal(parseDesignRecord({...record,nodes:[line,...moves,...placedSelects,placedFinish]}),undefined);
    // Bulk selection snapshots the source's topology before selector nodes exist.
    const bulk = refs.map(ref=>({...ref,node_id:'runtime-stock'}));
    assert.ok(parseDesignRecord(withParams({selected_edges:bulk})));
    for (const invalid of [
      withFinish({inputs:['stock','sel1','sel0']}),withFinish({inputs:['stock','sel0','sel0']}),
      withFinish({op:'make_shell_rsolid'}),withFinish({op:'fillet'}),
      withFinish({parameter_refs:{'selected_edges.0.selector_hint.length':['D']}}),
      withParams({edge_count:1}),withParams({[dimension]:0}),withParams({selected_edges:refs.slice(1)}),
      withParams({selected_edge_indices:[0,1]}),withParams({selected_edge_node_ids:undefined}),
      withParams({selected_edge_node_ids:[ids[1],ids[0]]}),withParams({selected_edge_node_ids:[ids[1],ids[1]]}),
      withParams({selected_edges:[bulk[0],{...bulk[1],node_id:'other-stock'}]}),
      ...[{graph_id:'foreign'},{kind:'FACE'},{topo_id:refs[1].topo_id},{output_slot:1},{index:0},
        {selector_hint:{...refs[0].selector_hint,end:[1,2,3]}},{selector_hint:{...refs[0].selector_hint,length:9}},
      ].map(change=>withParams({selected_edges:[{...refs[0],...change},refs[1]]})),
      {...record,nodes:[stock,{...stock,id:'other'},{...selects[0],inputs:['other']},selects[1],finish]},
      {...record,nodes:[stock,{...selects[0],parameter_refs:{'geo_selector.length':['D']},
        direct_parameters:{'geo_selector.length':'D'}},selects[1],finish]},
      ...[-1,0.5,Number.MAX_SAFE_INTEGER+1,'2'].map(edge_index=>({...record,nodes:[stock,
        {...selects[0],params:{target_kind:'edge',geo_selector:{...selects[0].params.geo_selector,metadata_geo:{edge_index}}}},
        selects[1],finish]})),
    ]) assert.equal(parseDesignRecord(invalid),undefined);
  }
});

test('retains a linear Model history through 16,384 nodes and rejects the next node', () => {
  const record = fixture();
  const frame = record.nodes[0].frame;
  for (let i = record.nodes.length; i <= 16_384; i++) {
    const id = 'move' + i;
    record.nodes.push({id, id_source:'auto', op:'translate', frame, inputs:[record.root],
      params:{x:1,y:0,z:0}, parameter_refs:{}});
    record.root = id;
    if (record.nodes.length === 16_384) assert.equal(parseDesignRecord(record), record);
  }
  assert.equal(parseDesignRecord(record), undefined);
});

test('counts ordered input slots even when the same operand occurs repeatedly', () => {
  const {frame} = fixture().nodes[0];
  const profile = {id:'profile', id_source:'auto', op:'polyline', frame, inputs:[], parameter_refs:{},
    params:{points:[[0,0,0],[1,0,0],[0,1,0]],closed:true}};
  const inputs = Array<string>(16_384).fill(profile.id);
  const loft = {id:'loft', id_source:'auto', op:'loft', frame, inputs, parameter_refs:{}, params:{solid:true,ruled:true}};
  const record = {version:2, engine:'Model', root:loft.id, parameters:[], nodes:[profile,loft]};
  assert.equal(parseDesignRecord(record), record);
  inputs.push(profile.id);
  assert.equal(parseDesignRecord(record), undefined);
});

test('bounds aggregate references across wide GraphSession cuts sharing thousands of tools', () => {
  const {frame} = fixture().nodes[0];
  const box = (id:string, x:number, z:number, width:number, height:number, depth:number) =>
    ({id, id_source:'auto', op:'make_box_rsolid', frame, inputs:[], parameter_refs:{},
      params:{width,height,depth,bottom_face_center:[x,0,z]}});
  const tools = Array.from({length:4094}, (_,i) => box('tool'+i, i*2-4093, -1, 1, 260, 1));
  const bodies = Array.from({length:128}, (_,i) => box('body'+i, 0, i*2, 8200, 1, 4));
  const cuts = bodies.map((body,i) => ({id:'cut'+i, id_source:'auto', op:'make_cut_rsolid', frame,
    inputs:[body.id,...tools.map(tool=>tool.id)], parameter_refs:{}, params:{tool_count:tools.length}}));
  const root = {id:'result', id_source:'auto', op:'make_union_rsolid', frame, inputs:cuts.map(cut=>cut.id),
    parameter_refs:{}, params:{input_count:cuts.length}};
  const record = {version:2, engine:'GraphSession', root:root.id, parameters:[], nodes:[...tools,...bodies,...cuts,root]};
  // 128 cuts with 4,095 inputs each plus 128 union operands.
  assert.equal(parseDesignRecord(record), record);
  root.inputs.push(bodies[0].id);
  root.params.input_count++;
  assert.equal(parseDesignRecord(record), undefined);
});

test('rejects disconnected, cyclic and inconsistent records', () => {
  const bad: Array<(r: DesignRecord) => void> = [
    r => { r.root = 'tool'; },
    r => { r.nodes[2].inputs = ['tool', 'tool']; },
    r => { r.nodes[2].inputs = ['drilled', 'tool']; },
    r => { r.nodes[2].inputs[0] = 'absent'; },
    r => { r.nodes[1].id = 'base'; },
    r => { r.nodes[1].op = 'unknown_curve'; },
    r => { r.engine = 'GraphSession'; },
    r => { r.nodes.reverse(); },
    r => { r.nodes[1].frame.z_axis = [0, -1, 0]; },
    r => { r.nodes[1].frame.y_axis = [1, 0, 0]; },
    r => { r.nodes[1].params.radius = -2; },
    r => { r.nodes[1].params.height = Infinity; },
    r => { r.nodes[1].role = 'boss'; },
    r => { r.nodes[0].direct_parameters!.depth = 'width'; },
    r => { r.nodes[0].direct_parameters!.width = 'D'; },
    r => { r.nodes[0].params.width = 21; },
    r => { r.nodes[1].direct_parameters = { radius: 'D' }; },
    r => { r.nodes[1].parameter_scales!.radius.constant = 0; },
    r => { r.nodes[1].parameter_scales!.radius.parameter = 'width'; },
    r => { r.parameters[1].unit_scale = 1; },
    r => { r.parameters.push(r.parameters[0]); },
    r => { r.nodes[1].parameter_refs.missing = ['D']; },
    r => { r.nodes[1].parameter_refs.height = ['unknown']; },
    r => { r.nodes[1].params.extra = JSON.parse('{"__proto__": {"key": 7}}'); },
  ];
  for (const mutate of bad) {
    const record = fixture();
    mutate(record);
    assert.equal(parseDesignRecord(record), undefined, String(mutate));
  }
  for (const absent of [undefined, null, {}, { version: 1, nodes: [] }, { ...fixture(), version: 3 }])
    assert.equal(parseDesignRecord(absent), undefined);
});

test('resolves paths into exact curve controls and rejects paths to containers or array properties', () => {
  const r = fixture();
  r.root = 'curve';
  r.nodes = [{ id: 'curve', id_source: 'auto', op: 'bspline', frame: r.nodes[0].frame, inputs: [],
    params: { degree: 2, knots: [0, 1], multiplicities: [3, 3], weights: [1, 0.4, 1],
      control_points: [[0, 0, 0], [3, 20, 0], [5, 0, 0]], periodic: false },
    parameter_refs: { 'control_points.1.1': ['width'] }, direct_parameters: { 'control_points.1.1': 'width' } }];
  assert.deepEqual(parseDesignRecord(r), r);
  for (const path of ['control_points.1', 'control_points.length', 'control_points.0.3', 'control_points.__proto__']) {
    r.nodes[0].parameter_refs[path] = ['width'];
    assert.equal(parseDesignRecord(r), undefined);
    delete r.nodes[0].parameter_refs[path];
  }
});

function splineFixture() {
  const r = fixture();
  const control_points = [0, 2, 7, 20].map(x => [0, 4, 8].map(y => [x, y, x-y]));
  const weights = control_points.map(row => row.map(([x, y]) => 1 + (x+y)/10));
  const params = {control_points, weights, tag_prefix: 'skin', u_degree: 2, v_degree: 1,
    u_knots: [-8, -5, 1], v_knots: [4, 9, 12], u_mults: [3, 1, 3], v_mults: [2, 1, 2]};
  const face: DesignFeature = {id: 'net', id_source: 'auto', op: 'make_bspline_surface_rface', frame: r.nodes[0].frame,
    inputs: [], params, parameter_refs: {'control_points.3.1.2': ['width', 'D'], 'control_points.1.1.2': ['D']},
    parameter_combinations: {'control_points.3.1.2': {terms: [{parameter: 'width', scale: 1}, {parameter: 'D', scale: -1}], offset_mm: 0}},
    parameter_affines: {'control_points.1.1.2': {parameter: 'D', scale: -1, offset_mm: 2}}};
  const record: DesignRecord = {...r, engine: 'GraphSession', root: face.id, nodes: [face]};
  return {record, face, params, control_points, weights};
}

test('GraphSession B-spline faces require clamped bases sized to the local XYZ and weight grids', () => {
  const {record, face, params, control_points, weights} = splineFixture();
  assert.deepEqual(parseDesignRecord(record), record);
  assert.equal(parseDesignRecord({...record, engine: 'Model'}), undefined);
  for (const change of [
    {u_degree: 0}, {v_degree: 1.5}, {u_degree: 4}, {u_knots: [-8, -8, 1]}, {v_knots: [4, 13, 12]},
    {v_knots: [4, Infinity, 12]}, {u_knots: [-Number.MAX_VALUE, 0, Number.MAX_VALUE]},
    {u_mults: [2, 2, 3]}, {v_mults: [2, 1, 1]}, {v_mults: [2, 0, 2]}, {u_mults: [3, 2, 3]},
    {u_mults: [3, 1.5, 3]}, {v_mults: [2, 2]}, {u_mults: null}, {u_periodic: true}, {formula: 'x + 1'},
    {control_points: [control_points[0].slice(1), ...control_points.slice(1)]},
    {weights: weights.slice(1)}, {weights: [weights[0].slice(1), ...weights.slice(1)]},
    ...[0, -1, NaN, '1'].map(w => ({weights: [[w, 1, 1], ...weights.slice(1)]})),
  ]) {
    const bad = {...face, params: {...params, ...change}};
    assert.equal(parseDesignRecord({...record, nodes: [bad]}), undefined, JSON.stringify(change));
  }
  face.params = {...params, weights: null, u_degree: 3, u_knots: [3, 7], u_mults: [4, 4],
    v_degree: 2, v_knots: [-4, 0], v_mults: [3, 3]};
  assert.ok(parseDesignRecord(record));
  for (const [path, value] of Object.entries({'u_degree': 2, 'v_knots.0': 4, 'u_mults.1': 1, 'weights.2.1': weights[2][1]})) {
    const bad = {...face, params, parameter_refs: {[path]: ['D']},
      parameter_affines: {[path]: {parameter: 'D', scale: 1, offset_mm: value - 4}}, parameter_combinations: {}};
    assert.equal(parseDesignRecord({...record, nodes: [bad]}), undefined);
  }
});

test('only GraphSession B-spline faces accept fixed UV rings in their original knot domain', () => {
  const {record, face, params} = splineFixture();
  const uv_outer = [[-8,4], [1,4], [0,12], [-8,11]];
  const uv_holes = [[[-7,5], [-7,7], [-5,6]], [[-4,6], [-2,6], [-3,8]]];
  for (const cuts of [{uv_outer}, {uv_holes}, {uv_outer, uv_holes}]) {
    const trimmed = {...record, nodes: [{...face, params: {...params, ...cuts}}]};
    assert.deepEqual(parseDesignRecord(trimmed), trimmed);
  }
  const trimmed = {...face, params: {...params, uv_outer, uv_holes}};
  assert.equal(parseDesignRecord({...record, nodes: [{...trimmed, op: 'make_bezier_surface_rface'}]}), undefined);
  const model = fixture();
  model.nodes[0].params.uv_holes = uv_holes;
  assert.equal(parseDesignRecord(model), undefined);

  for (const path of ['uv_outer.0.1', 'uv_holes.0.0.1']) {
    const bound = {...trimmed, parameter_refs: {...face.parameter_refs, [path]: ['D']}};
    assert.equal(parseDesignRecord({...record, nodes: [bound]}), undefined);
  }
  const direct = {...trimmed, parameter_refs: {...face.parameter_refs, 'uv_outer.0.1': ['D']},
    direct_parameters: {'uv_outer.0.1': 'D'}};
  assert.equal(parseDesignRecord({...record, nodes: [direct]}), undefined);
});

test('UV trims require nonempty rings of at least three finite in-domain pairs', () => {
  const {record, face, params} = splineFixture();
  const a = [-6,5], b = [-3,6], hole = [a, b, [-5,8]];
  for (const ring of [null, [], [a,b], [a,b,a], [a,b,4], [a,b,[0]], [a,b,[0,6,7]], [a,b,['0',6]],
    [a,b,[NaN,6]], [a,b,[0,Infinity]], [a,b,[-9,6]], [a,b,[2,6]], [a,b,[0,3]], [a,b,[0,13]]]) {
    for (const cuts of [{uv_outer: ring}, {uv_holes: [hole, ring]}]) {
      assert.equal(parseDesignRecord({...record, nodes: [{...face, params: {...params, ...cuts}}]}), undefined, JSON.stringify(cuts));
    }
  }
  for (const uv_holes of [null, [], hole]) {
    assert.equal(parseDesignRecord({...record, nodes: [{...face, params: {...params, uv_holes}}]}), undefined);
  }
});
