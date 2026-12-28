"""Run a CadFlow entry once and capture the exported solid's construction history."""
import bisect
from _thread import get_ident
from contextlib import contextmanager
import hashlib
import io
import json
import math
from pathlib import Path
import re
import runpy
import sys
import time
import tokenize
import weakref
from bridge import PATTERN_CALLS, capture_payload, current_analysis, design_capture, record_identity, returns_operand
from bridge import ScriptJoins, apply_sections, graph_sections, operation_title, ordered_inputs, remember_section, section_at

def canonical(path):
    # Windows may spell the same local path with or without the extended prefix.
    resolved = Path(path).resolve()
    if sys.platform == "win32" and re.match(r"^\\\\\?\\[A-Za-z]:\\", str(resolved)):
        return Path(str(resolved)[4:])
    return resolved


receipt = None
if sys.argv[1] == "--capture-receipt":
    receipt = Path(sys.argv[2])
    del sys.argv[1:3]
observed = {}
entry = Path(sys.argv[1])
sys.argv = sys.argv[1:]
sys.path[0] = str(entry.parent)
workspace = canonical(Path.cwd())
inputs_path = workspace / ".cadflow-preview" / "inputs.json"
inputs = json.loads(inputs_path.read_text(encoding="utf8")) if inputs_path.exists() else {}
specs = inputs.get("declared", [])
declared = {p["name"] for p in specs}
parameters = inputs.get("parameters", []) + [
    {k: v for k, v in p.items() if k != "line"} for p in specs
]
# Preserve the original Model ID seeds even where a scoped display title differs.
markers, id_seeds = {}, {}
source_text = entry.read_text(encoding="utf-8", errors="replace")
titles = graph_sections(source_text)
sections = {}
joins = ScriptJoins(source_text, titles)
for line, text in enumerate(source_text.splitlines(), 1):
    match = re.match(r"\s*#\s*-+\s*feature:\s*(.*?)\s*-+\s*$", text, re.I)
    if match:
        markers[line] = match[1]
lines = list(markers)
operations = {"union": "合并", "cut": "切除", "intersect": "求交", "extrude": "拉伸",
              "fillet": "圆角", "chamfer": "倒角", "revolve": "旋转成形", "translate": "平移",
              "rotate": "旋转", "mirror": "镜像", "scale": "缩放", "cylinder": "圆柱", "box": "长方体",
              "sphere": "球体", "torus": "圆环", "cone": "圆锥", "shell": "抽壳", "loft": "放样",
              "closed_wire": "闭合轮廓", "face": "构面", "fit_surface": "曲面拟合", "blend_surface": "过渡曲面",
              "sweep": "扫掠", "smooth_fillet": "光顺圆角", "sew": "缝合", "shell_to_solid": "形成实体"}
nodes = {}


def legacy_id_seed(frame):
    while frame:
        if frame.f_code.co_filename == str(entry):
            index = bisect.bisect_right(lines, frame.f_lineno)
            if index:
                return markers[lines[index - 1]]
        frame = frame.f_back
    return ""


def history(body):
    result, indices = [], {}
    def visit(shape, delta=(0,0,0)):
        key = (id(shape),delta)
        if key in indices:
            return indices[key]
        op, a, section = recipes[id(shape)]
        if op == 'translate':
            return visit(a['shape'],tuple(d+float(a[k]) for d,k in zip(delta,'xyz')))
        if op in ('box','cylinder'):
            dims = [float(a[k]) for k in (('width','depth','height') if op=='box' else ('radius','height'))]
            base = list(delta)
            if op=='box':
                base[0] += dims[0]/2
                base[1] += dims[1]/2
            node = dict(op=op,dims=dims,base=base,axis=[0,0,1])
        else:
            keys = {'cut':('body','tool'),'union':('left','right')}[op]
            node = dict(op=op,inputs=[visit(a[k],delta) for k in keys])
        node['label'] = re.sub(r'[^\w]', '_', section)[:48]
        indices[key] = len(result)
        result.append(node)
        return indices[key]

    def curve(shape):
        op, a, _ = recipes[id(shape)]
        if op=='circle_profile' and tuple(a['normal'])==(0,0,1):
            return dict(kind='circle',center=list(map(float, a['center'])),radius=float(a['radius']))
        if op in ('polyline','interpolate') and not a.get('closed') and not a.get('periodic'):
            points = [list(map(float, p)) for p in a['points']]
            if len(points)==2 or op=='interpolate':
                return dict(kind='line' if len(points)==2 else 'spline',points=points)
        raise ValueError('unsupported section')

    op, a, section = recipes[id(body)]
    if op in ('loft','sweep') and not a['solid']:
        shapes = a['profiles'] if op=='loft' else [a['profile'],a['path']]
        return dict(version=1,surface=dict(op=op,curves=[curve(x) for x in shapes]))
    visit(body)
    return dict(version=1,nodes=result)


recipes = {}


def no_script_parameters():
    # The launcher's numeric declarations omit boolean controls. Ignore marker
    # text inside strings, but do not infer an empty declaration from missing input.
    if inputs != {"declared": [], "parameters": []} or entry.with_suffix(".parameters.json").exists():
        return False
    return not any(t.type == tokenize.COMMENT and re.match(r"#\s*(?:ui:|-{2,}\s*params\b)", t.string, re.I)
                   for t in tokenize.generate_tokens(io.StringIO(source_text).readline))


model_operations = {}
graph_shapes = {}
graph_moves = {"make_translate_rshape", "make_rotate_rshape", "make_mirror_rshape"}


def graph_observation(shape):
    item = graph_shapes.get(id(shape))
    if (item and item[0]() is shape and item[1] is shape._get_runtime("graph.node")
            and item[2] == id(shape.wrapped) and shape._get_runtime("graph.output_slot") == 0):
        return item


def observe_graph(frame, node):
    # The recorder has already flattened operands and attached the live output.
    # Keep separate unplaced candidates for the bore and prism boundaries.
    if frame.f_back.f_globals.get("__name__") != "cadflow._engine.geometry.operations":
        return
    args = frame.f_locals
    outputs = args.get("output_list")
    if not outputs or "session" not in args or "input_list" not in args:
        return
    if len(outputs) != 1 or type(outputs[0]) is not Solid:
        return
    shape = outputs[0]
    key = id(shape)
    graph_shapes.pop(key, None)
    if (args["session"].graph.get_node(node.node_id) is not node
            or shape._get_runtime("graph.node") is not node or node.output_count != 1):
        return
    stock = prism = None
    if node.op in graph_moves or node.op in ("make_cut_rsolid", "make_union_rsolid"):
        operands = args["input_list"]
        ordered = ordered_inputs(node)
        if not operands or len(operands) != len(ordered):
            return
        for operand, parent in zip(operands, ordered):
            seen = graph_observation(operand)
            if not seen or seen[1] is not parent or args["session"].graph.get_node(parent.node_id) is not parent:
                return
        kinds = set()
        for tool in ordered[1:]:
            while tool.op in graph_moves:
                tool, = ordered_inputs(tool)
            kinds.add(tool.op)
        base = operands[0]
        inherited, previous_prism = graph_observation(base)[3:]
        if node.op != "make_union_rsolid" and kinds <= {"make_cylinder_rsolid"}:
            if inherited is not None:
                stock = inherited
            elif ordered[0].op not in ("make_box_rsolid", "make_cylinder_rsolid") and ordered[0].op not in graph_moves:
                stock = base
        if kinds <= {"make_box_rsolid", "make_extrude_rsolid", "make_cylinder_rsolid"}:
            prism = previous_prism if previous_prism is not None or ordered[0].op in graph_moves else base
    # Shape and operation hashes need not be stable or even defined.
    graph_shapes[key] = (weakref.ref(shape, lambda ref: graph_shapes.pop(key, None)), node, id(shape.wrapped), stock, prism)


def script_stock(body):
    if not manual or entry.with_suffix(".parameters.json").exists():
        return
    if type(body) is cad.Shape:
        if id(body) in nodes and nodes[id(body)][0] is body:
            return ((item[0], {}) for key, item in nodes.items()
                    if model_operations.get(key) == (item[0]._design, id(item[0]._handle)))
    elif type(body) is Solid:
        seen = graph_observation(body)
        if seen:
            return [(base, {}) for base in seen[3:] if base is not None and graph_observation(base)] or None


measurement_seconds = 0.2


@contextmanager
def measurement_budget():
    # Share measured work across exports, excluding modeling, meshing and I/O.
    global measurement_seconds
    start = time.perf_counter()
    try:
        yield start + measurement_seconds
    finally:
        measurement_seconds = max(0, measurement_seconds - (time.perf_counter() - start))


graph_booleans = {"make_cut_rsolid": "cut", "make_union_rsolid": "union", "make_intersect_rsolid": "intersect"}
graph_bases = {"make_box_rsolid", "make_cylinder_rsolid", "make_cone_rsolid", "make_sphere_rsolid",
               "make_extrude_rsolid", "make_revolve_rsolid", "make_loft_rsolid", "make_sweep_rsolid"}
graph_finishes = graph_moves | {"make_fillet_rsolid", "make_chamfer_rsolid", "make_shell_rsolid"}
graph_chains = {}
same_operand_calls = set()


def graph_prefix(shape, node):
    item = graph_chains.get(id(shape))
    if (item and node is not None and node.output_count == 1 and item[0]() is shape
            and item[1]() is node and item[2] == id(shape.wrapped)
            and shape._get_runtime("graph.output_slot") == 0):
        return item[3:]


def extend_graph_chain(frame, node, same_operand):
    # Keep a bounded prefix per live Solid. A skipped cut can reattach the
    # original Python object to a new node before the recorder returns.
    args = frame.f_locals
    outputs = args["output_list"]
    if len(outputs) != 1 or type(outputs[0]) is not Solid or node.output_count != 1:
        return
    result = outputs[0]
    graph = args["session"].graph
    if (graph.get_node(node.node_id) is not node or result._get_runtime("graph.node") is not node
            or result._get_runtime("graph.output_slot") != 0):
        return
    step, report = 1, None
    op = graph_booleans.get(node.op)
    if op or node.op in graph_finishes:
        inputs = args["input_list"]
        if not inputs or not node.inputs or "input_refs" in node.params:
            return
        stock, parent = inputs[0], node.inputs[0]
        if (type(stock) is not Solid or parent.output_count != 1 or graph.get_node(parent.node_id) is not parent
                or (stock is not result and stock._get_runtime("graph.node") is not parent)):
            return
        prefix = graph_prefix(stock, parent)
        if not prefix:
            return
        step, report = prefix
        step += 1
        if op:
            if len(inputs) < 2 or len(inputs) != len(node.inputs) or (stock is result and not same_operand):
                return
            for tool, producer in zip(inputs[1:], node.inputs[1:]):
                if (type(tool) is not Solid or tool is result or producer.output_count != 1
                        or graph.get_node(producer.node_id) is not producer
                        or tool._get_runtime("graph.node") is not producer or tool._get_runtime("graph.output_slot") != 0):
                    return
            report = graph_comparison(report, step, op, stock, result)
    elif node.op not in graph_bases:
        return
    key = id(result)
    graph_chains[key] = (weakref.ref(result, lambda ref: graph_chains.pop(key, None)),
                         weakref.ref(node), id(result.wrapped), step, report)


def graph_comparison(previous, step, op, stock, result):
    # No OCP integration or face selection. Solid's direct children are faces.
    report = previous.copy() if previous else dict(source="GraphSession", scope="primary-chain", total=0,
        compared=0, finalSolids=1, sameOperandCount=0, examples=[])
    report["total"] += 1
    if "stopped" in report:
        return report
    if report["compared"] == 32:
        report["stopped"] = "operationLimit"
        return report
    if measurement_seconds <= 0:
        report["stopped"] = "timeLimit"
        return report
    with measurement_budget() as deadline:
        try:
            before = len(stock.get_children())
            if time.perf_counter() >= deadline:
                report["stopped"] = "timeLimit"
                return report
            after = before if stock is result else len(result.get_children())
        except Exception:
            report["stopped"] = "measurementUnavailable"
            return report
    if min(before, after) <= 0:
        report["stopped"] = "nonSolid"
    elif max(before, after) > 512:
        report["stopped"] = "faceLimit"
    else:
        report["compared"] += 1
        if stock is result:
            report["sameOperandCount"] += 1
            if len(report["examples"]) < 4:
                example = dict(step=step, operation=op, label=operations[op], kind="sameOperand",
                               solidsBefore=1, solidsAfter=1, facesBefore=before, facesAfter=after)
                report["examples"] = [*report["examples"], example]
    return report


def write_observations(report, model, path, key, folder):
    key = key or hashlib.sha256(canonical(path).read_bytes()).hexdigest()
    payload = dict(report, model=model, source_sha256=key)
    (folder / f"{key}.observations.json").write_text(json.dumps(payload, allow_nan=False), encoding="utf8")


def observe_booleans(chain, model, path, key, folder, topologies):
    # Use the complete exported chain, before sampling animation frames. The
    # first recorded operation can itself have an unrecorded stock operand.
    steps = []
    for step, (shape, label, _, _) in enumerate(chain, 1):
        op = recipes[id(shape)][0]
        if op in ("cut", "union", "intersect"):
            steps.append((step, op, label, nodes[id(shape)][1], shape))
    if not steps or measurement_seconds <= 0:
        return
    with measurement_budget() as deadline:
        report = compare_model(steps, chain[-1][0], topologies, deadline)
    if report:
        write_observations(report, model, path, key, folder)


def compare_model(steps, body, topologies, deadline):
    volumes = {}
    report = dict(scope="primary-chain", compared=0, total=len(steps),
                  equalMetricCount=0, solidCountChangeCount=0, examples=[])

    def metric(shape, cache, name):
        identity = id(shape)
        if identity not in cache:
            if time.perf_counter() >= deadline:
                report["stopped"] = "timeLimit"
                return
            value = getattr(shape, name)
            if name == "topology":
                solids, faces = value["solids"], value["faces"]
                if type(solids) is not int or type(faces) is not int:
                    raise ValueError("Invalid topology counts")
                cache[identity] = value
                if solids <= 0 or faces <= 0:
                    report["stopped"] = "nonSolid"
                    return
                if faces > 512:
                    report["stopped"] = "faceLimit"
                    return
            else:
                if not math.isfinite(value):
                    raise ValueError("Nonfinite volume")
                cache[identity] = value
        return cache[identity]

    try:
        for step, op, label, stock, result in steps:
            if report["compared"] == 32:
                report["stopped"] = "operationLimit"
                break
            before = metric(stock, topologies, "topology")
            if before is None:
                break
            after = metric(result, topologies, "topology")
            if after is None:
                break
            kind = None
            if before["solids"] != after["solids"]:
                kind = "solidCountChanged"
                report["solidCountChangeCount"] += 1
            elif before["faces"] == after["faces"]:
                volume = metric(stock, volumes, "volume")
                if volume is None:
                    break
                remaining = metric(result, volumes, "volume")
                if remaining is None:
                    break
                if volume == remaining:
                    kind = "equalMetrics"
                    report["equalMetricCount"] += 1
            report["compared"] += 1
            if kind and len(report["examples"]) < 4:
                example = dict(step=step, operation=op, label=label[:96], kind=kind,
                               solidsBefore=before["solids"], solidsAfter=after["solids"],
                               facesBefore=before["faces"], facesAfter=after["faces"])
                if kind == "equalMetrics":
                    example["volume"] = volume
                report["examples"].append(example)
    except Exception:
        # Optional SDK measurements can fail after earlier comparisons succeeded.
        report["stopped"] = "measurementUnavailable"
    if not report["compared"]:
        return
    # A finishing operation may follow the last boolean. The final animation
    # frame also needs this query, so keep its result for the preview.
    final = topologies.get(id(body))
    if final is None and report.get("stopped") != "measurementUnavailable" and time.perf_counter() < deadline:
        try:
            final = body.topology
            topologies[id(body)] = final
        except Exception:
            pass  # The final count is optional even for a partial observation.
    if isinstance(final, dict) and type(final.get("solids")) is int and final["solids"] >= 0:
        report["finalSolids"] = final["solids"]
    return report


def capture(body, path, caller):
    import cadflow as cad
    model = canonical(path).relative_to(workspace).as_posix()
    observed.pop(model, None)
    folder = workspace / ".cadflow-preview"
    folder.mkdir(exist_ok=True)
    record = {}
    try:
        record["native_tree"] = history(body)
    except (KeyError, TypeError, ValueError, OverflowError, RecursionError):
        pass  # Only a subset of operations have a v1 representation.
    if not callable(getattr(cad, "design_record", None)) or (declared and not callable(getattr(cad, "design_dependencies", None))):
        record["design_status"] = "unavailable"
    else:
        while caller and caller.f_code.co_filename != str(entry):
            caller = caller.f_back
        names = {**caller.f_globals, **caller.f_locals} if caller else {}
        labels = [(shape, id_seeds[key]) for key, (shape, *_) in nodes.items()]
        try:
            record["design_record"] = cad.design_record(body, names=names, labels=labels,
                                                        parameters=parameters, references=references)
            aliases = {}
            for name, value in names.items():
                if isinstance(value, cad.Shape) and name.isidentifier() and not name.startswith("_"):
                    aliases.setdefault(id(value._design), name)
            heading_ids = apply_sections(record["design_record"], body, sections, aliases, joins)
            if (current and capture_inputs is not None and caller and cad.design_record is recorder
                    and cad.design_dependencies is dependencies and trace_continuous and sys.gettrace() is trace_calls):
                def matches(p):
                    value = names.get(p["name"])
                    if isinstance(value, getattr(cad, "Var", ())):
                        if value.name != p["name"]:
                            return False
                        value = value.default
                    return type(value) in (int, float) and value == p["value"]
                if all(map(matches, specs)):
                    coverage = design_capture(references, body, declared, specs, record["design_record"],
                                              export_step if receipt else None, heading_ids=heading_ids,
                                              script_stock=script_stock(body))
                    if coverage:
                        record["design_capture"] = coverage
        except (KeyError, TypeError, ValueError, OverflowError, RecursionError) as error:
            record["design_status"] = "failed"
            print(f"Design record unavailable: {error}", file=sys.stderr)
    key = None
    if record:
        key = hashlib.sha256(canonical(path).read_bytes()).hexdigest()
        record["source_sha256"] = key
        payload = capture_payload(record, allow_nan=False)
        (folder/(key+'.json')).write_bytes(payload)
        if "design_capture" in record:
            observed[model] = hashlib.sha256(payload).hexdigest()
    if type(body) is Solid:
        try:
            prefix = graph_prefix(body, body._get_runtime("graph.node"))
            if prefix and prefix[1] and prefix[1]["compared"]:
                write_observations(prefix[1], model, path, key, folder)
        except Exception as error:
            print(f"Optional graph observations unavailable: {error}", file=sys.stderr)
        return
    chain = []
    while id(body) in nodes:
        shape, parent, name, section, owner = nodes[id(body)]
        chain.append((shape, (name + (" · " + section if section else ""))[:120], section, owner))
        body = parent
    if not chain:
        return
    chain.reverse()
    folder = workspace / ".cadflow-preview"
    folder.mkdir(exist_ok=True)
    topologies = {}
    try:
        observe_booleans(chain, model, path, key, folder, topologies)
    except Exception as error:
        print(f"Optional geometry observations unavailable: {error}", file=sys.stderr)
    count = min(24, len(chain))
    names = []
    size = 0
    for i in range(count):
        shape, label, _, _ = chain[round(i * (len(chain) - 1) / max(1,count - 1))]
        topology = topologies.get(id(shape)) or shape.topology
        if not topology.get("faces"):
            continue
        target = folder / f"{len(names)}.stl"
        shape.export_stl(str(target))
        size += target.stat().st_size
        if size > 32 * 1024 * 1024:
            return
        names.append(label)
    index = dict(model=model, names=names)
    (folder / "index.json").write_text(json.dumps(index, ensure_ascii=False), encoding="utf-8")
    if markers and len(chain) <= 64:
        # Keep only surviving faces. A later cut may trim an existing face
        # without changing its bounding box. Never assume STEP keeps face order.
        owners = {}
        for i, (shape, _, section, owner) in enumerate(chain):
            if i + 1 < len(chain) and chain[i + 1][2] == section:
                continue
            topology = topologies.get(id(shape)) or shape.topology
            if not topology.get("faces"):
                continue
            if topology["faces"] > 512:
                owners = {}
                break
            boxes = [tuple(round(x, 5) for x in face.bbox) for face in owner.faces(shape)]
            owners = {box: owners.get(box, section) for box in boxes}
        index["regions"] = [[name, *box] for box, name in owners.items() if name]
        (folder / "index.json").write_text(json.dumps(index, ensure_ascii=False), encoding="utf-8")


def remember_script_result(caller, result):
    section = section_at(caller, entry, titles)
    joins.observe(caller, result, section, sections)
    remember_section(sections, result, section)


def notice_trace_change(event, args):
    # A script can restore the same callback after unobserved operations.
    # Only a change on the thread running the entry interrupts this capture.
    global trace_continuous
    if event == "sys.settrace" and get_ident() == entry_thread:
        trace_continuous = False


def trace_calls(frame, event, arg):
    # setprofile also reports every C call and return during expression evaluation.
    # Request only Python returns that can contribute evidence or preview frames.
    code = frame.f_code
    if code is graph_recorder:
        # At return attach_graph_node has already overwritten the operand's slot.
        args = frame.f_locals
        output, inputs = args.get("outputs"), args.get("input_shapes")
        if (args.get("op") in graph_booleans and type(output) is Solid
                and isinstance(inputs, (list, tuple)) and inputs and inputs[0] is output):
            try:
                if graph_prefix(output, output._get_runtime("graph.node")):
                    same_operand_calls.add(id(frame))
            except Exception:
                pass  # Missing pre-attachment evidence excludes this identity case.
    elif not declared and not titles:
        if code.co_name not in ("build", "export_step") and frame.f_globals.get("__name__") != "cadflow.frontend":
            return
    elif not frame.f_globals.get("__name__", "").startswith("cadflow."):
        return
    frame.f_trace_lines = False
    return trace


def trace(frame, event, result):
    if event != "return":
        return
    op = frame.f_code.co_name
    if op == "export_step" and frame.f_globals.get("__name__", "").startswith("cadflow."):
        if frame.f_code is getattr(getattr(cad, "export_step", None), "__code__", None):
            try:
                capture(frame.f_locals["shapes"], frame.f_locals["filename"], frame.f_back)
            except Exception as error:
                print(f"Feature preview unavailable: {error}", file=sys.stderr)
            return
    module = frame.f_globals.get("__name__", "")
    if module == "cadflow.design":
        # The Model decorator attaches _design only after the frontend returns.
        if op == "build" and isinstance(result, cad.Shape):
            if manual and id(result) in nodes and frame.f_locals.get("operation") is result._design:
                model_operations[id(result)] = (result._design, id(result._handle))
            remember_script_result(frame.f_back, result)
        return
    if not module.startswith("cadflow."):
        return
    if op == "record_operation_if_active" and frame.f_code is graph_recorder:
        same_operand = id(frame) in same_operand_calls
        same_operand_calls.discard(id(frame))
        if result is None:
            return
        try:
            if manual:
                observe_graph(frame, result)
        except (AttributeError, KeyError, TypeError, ValueError, RuntimeError) as error:
            graph_shapes.clear()
            print(f"Optional graph stock unavailable: {error}", file=sys.stderr)
        if frame.f_back.f_globals.get("__name__") == "cadflow._engine.geometry.operations":
            try:
                extend_graph_chain(frame, result, same_operand)
            except Exception as error:
                print(f"Optional graph observations unavailable: {error}", file=sys.stderr)
    args = frame.f_locals
    owner = args.get("self")
    enumeration = None
    if observe_edges and result is not None and (op == "get_edges" or type(result).__name__ == "Solid"):
        enumeration = observe_edges(frame, result)
    if (titles and (hasattr(type(result), "_get_runtime") or isinstance(result, (tuple, list)))
            and not op.startswith(("_", "<")) and op != "capture_result"):
        caller = frame.f_back
        if caller and caller.f_globals.get("__name__") == "cadflow.design":
            caller = caller.f_back
        if (caller and not caller.f_globals.get("__name__", "").startswith("cadflow.")
                and result is not args.get("shape") and not returns_operand(result, args.get("solids", ()))):
            remember_script_result(caller, result)
    if declared and result is not None and not op.startswith(("_", "<")):
        caller = frame.f_back
        if caller and caller.f_globals.get("__name__") == "cadflow.design":
            caller = caller.f_back
        internal = False
        while caller and caller.f_globals.get("__name__", "").startswith("cadflow."):
            internal = True
            caller = caller.f_back
        pattern = op in PATTERN_CALLS and isinstance(result, list)
        if caller and (pattern or type(result).__name__ == "Shape" or hasattr(type(result), "_get_runtime")):
            identity = (result is args.get("shape") or (op == "capture_result" and result is args.get("value"))
                        or (op in ("cut_rsolid", "union_rsolid") and returns_operand(result, args["solids"])))
            if internal and not identity and hasattr(references, "declared"):
                evidence = cad.design_dependencies(None, caller, declared)
                if observe_edges and op == "attach_graph_node" and type(result).__name__ == "Edge":
                    observe_edges(frame, result, evidence)
                references.append((result, evidence))
            elif not internal and callable(getattr(cad, "design_dependencies", None)):
                fn = getattr(owner, op, None) if type(owner).__name__ in ("Model", "Workplane", "GraphSession") else frame.f_globals.get(op)
                if callable(fn):
                    if enumeration is not None:
                        source = cad.design_dependencies(fn, caller, declared, _all_edges=enumeration)
                    elif isinstance(result, cad.Shape) and hasattr(references, "operand_builders"):
                        source = cad.design_dependencies(fn, caller, declared, _operand_builders=references.operand_builders)
                    else:
                        source = cad.design_dependencies(fn, caller, declared)
                    if identity:
                        record_identity(references, result, op, source)
                    else:
                        references.append((tuple(result) if pattern else result, source))
    if module != "cadflow.frontend":
        return
    if type(owner).__name__ == "Shape" and op == "export_step":
        try:
            capture(owner, args["path"], frame.f_back)
        except Exception as error:
            print(f"Feature preview unavailable: {error}", file=sys.stderr)
    elif type(owner).__name__ == "Model" and type(result).__name__ == "Shape":
        # Follow the primary body. A tool contributes its feature name, never a standalone frame.
        parent = args.get("body", args.get("left", args.get("shape")))
        keys = ('width','height','depth','radius','body','tool','shape','left','right','x','y','z',
                'profiles','profile','path','solid','center','normal','points','closed','periodic')
        if result is parent or result is args.get("tool", args.get("right")):
            return
        tool = args.get("tool", args.get("right"))
        section = operation_title(op, section_at(frame.f_back, entry, titles),
                                  (parent, getattr(tool, "_design", None)), sections)
        recipes[id(result)] = (op,{k:args[k] for k in keys if k in args},section)
        if parent is None:
            candidates = args.get("profiles") or args.get("faces") or ()
            parent = args.get("shell", args.get("profile",args.get("face_a")))
            if parent is None and candidates:
                parent = candidates[0]
        id_seeds[id(result)] = id_seeds.get(id(tool)) or legacy_id_seed(frame.f_back)
        nodes[id(result)] = (result, parent, operations.get(op, op), section, owner)


# Explicit workplanes need a capture even when there are no slider dependencies to trace.
import cadflow as cad
recorder = getattr(cad, "design_record", None)
export_step = getattr(getattr(cad, "NativeSession", None), "export_step", None)
dependencies = getattr(cad, "design_dependencies", None)
evidence = getattr(getattr(cad, "design", None), "_CaptureReferences", None)
references = evidence(declared, entry) if evidence is not None else []
observe_edges = getattr(references, "observe_edge_call", None) if declared else None
capture_inputs = getattr(getattr(cad, "design", None), "_capture_inputs", None)
if capture_inputs is not None:
    token = capture_inputs.set((declared, str(entry)))
current = current_analysis(references)
manual = bool(receipt and current and capture_inputs is not None and callable(dependencies)
              and callable(export_step) and no_script_parameters())
# Optional compatibility engine. A Model-only SDK need not ship it.
Solid = getattr(sys.modules.get("cadflow._engine.geometry.core"), "Solid", None)
graph_module = sys.modules.get("cadflow._engine.workflow.graph")
graph_recorder = getattr(getattr(graph_module, "record_operation_if_active", None), "__code__", None)
entry_thread = get_ident()
trace_continuous = True
sys.settrace(trace_calls)
try:
    if current and capture_inputs is not None:
        sys.addaudithook(notice_trace_change)
    runpy.run_path(str(entry), run_name="__main__")
finally:
    sys.settrace(None)
    if capture_inputs is not None:
        capture_inputs.reset(token)
    if receipt:
        receipt.write_text(json.dumps(observed), encoding="utf8")
