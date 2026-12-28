"""CAStudio adapter. Upstream runtime/exporter remain unmodified APIs."""
import argparse, base64, hashlib, json, sys, tempfile
import ast, io, re, tokenize
from collections import Counter
from functools import lru_cache
from itertools import islice
from pathlib import Path

PATTERN_CALLS = ("linear_pattern_rsolidlist", "radial_pattern_rsolidlist")
MAX_CAPTURE_BYTES = 64 * 1024 * 1024
MAX_STOCK_BYTES = 8 * 1024 * 1024
PRETTY_CAPTURE_BYTES = 2 * 1024 * 1024


def dump(path, data):
    Path(path).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def stock_operand(references, body, design, *, manual=False, prism_node=None):
    """Pair the observed Model DAG with the recorder's ordered postorder IDs."""
    from cadflow import Shape
    if type(body) is not Shape or design["engine"] != "Model":
        return
    observed = {}
    for shape, _ in references:
        if type(shape) is Shape and shape._session is body._session and shape._design is not None:
            key = id(shape._design)
            if observed.setdefault(key, shape) is not shape:
                return
    nodes = design["nodes"]
    paired = {}
    stack = [(body._design, False)]
    visiting = set()
    while stack:
        op, done = stack.pop()
        key = id(op)
        if key in paired:
            continue
        if not done:
            if op is None or key in visiting or key not in observed:
                return
            visiting.add(key)
            stack.append((op, True))
            stack.extend((child, False) for child in reversed(op.inputs))
            continue
        visiting.remove(key)
        if len(paired) >= len(nodes):
            return
        node = nodes[len(paired)]
        if (node["op"] != op.op or node["params"] != op.params or node["frame"] != op.frame
                or node["inputs"] != [paired[id(child)] for child in op.inputs]):
            return
        paired[key] = node["id"]
    if (len(paired) != len(nodes) or len(set(paired.values())) != len(nodes)
            or paired[id(body._design)] != design["root"]):
        return
    if prism_node is not None:
        return next((node, observed[key]) for key, node in paired.items() if node == prism_node)

    def unplaced(op):
        while op.op in ("translate", "rotate", "mirror"):
            op, = op.inputs
        return op

    stock = unplaced(body._design)
    bits = set()
    while stock.op == "cut":
        base, tool = stock.inputs
        if unplaced(tool).op != "cylinder":
            break
        bits.add(id(unplaced(tool)))
        stock = unplaced(base)
    if bits and stock.op not in ("box", "cylinder"):
        if manual:
            # The first body operand and all its ancestors precede the tools.
            for key in paired:
                if key in bits:
                    return
                if key == id(stock):
                    break
        return paired[id(stock)], observed[id(stock)]


def graph_stock_operand(references, body, design):
    """Follow the recorded body operand to the start of the cylindrical cut suffix."""
    from cadflow._engine.geometry.core import Solid
    if type(body) is not Solid:
        return
    nodes = {n["id"]: n for n in design["nodes"]}
    placements = {"make_translate_rshape", "make_rotate_rshape", "make_mirror_rshape"}

    def unplaced(key):
        while nodes[key]["op"] in placements:
            key, = nodes[key]["inputs"]
        return key

    key = unplaced(design["root"])
    bits = set()
    while nodes[key]["op"] == "make_cut_rsolid":
        inputs = nodes[key]["inputs"]
        tools = [unplaced(t) for t in inputs[1:]]
        if not tools or any(nodes[t]["op"] != "make_cylinder_rsolid" for t in tools):
            break
        bits.update(tools)
        key = unplaced(inputs[0])
    if not bits or nodes[key]["op"] in ("make_box_rsolid", "make_cylinder_rsolid"):
        return

    return graph_operand(references, body, design, key, bits)


def graph_operand(references, body, design, key, bits):
    from cadflow._engine.geometry.core import Solid
    if type(body) is not Solid:
        return
    nodes = design["nodes"]
    # design_record assigns IDs in ordered postorder, including repeated input_refs.
    # Pair the live operations only when an opaque witness is actually needed.
    paired = {}
    stack = [(body._get_runtime("graph.node"), False)]
    while stack:
        op, done = stack.pop()
        if id(op) in paired:
            continue
        if op is None or op.output_count != 1 or len(paired) >= len(nodes):
            return
        operands = ordered_inputs(op)
        if not done:
            stack.append((op, True))
            stack.extend((child, False) for child in reversed(operands))
            continue
        row = design["nodes"][len(paired)]
        if row["op"] != op.op or row["inputs"] != [paired[id(child)] for child in operands]:
            return
        paired[id(op)] = row["id"]
        if row["id"] == key:
            # Every ancestor of the first body operand precedes it in postorder.
            if bits.intersection(paired.values()):
                return
            stock = op
    if len(paired) != len(nodes) or paired[id(body._get_runtime("graph.node"))] != design["root"]:
        return
    observed = {id(s): s for s, _ in references if type(s) is Solid
                and s._get_runtime("graph.node") is stock and s._get_runtime("graph.output_slot") == 0}
    if len(observed) == 1:
        return key, next(iter(observed.values()))


def prism_stock_node(design):
    """Find the unplaced body below the whole prismatic suffix, including shared profile checks."""
    if design["version"] != 2:
        return
    nodes = {n["id"]: n for n in design["nodes"]}
    graph = design["engine"] == "GraphSession"
    moves = {"make_translate_rshape", "make_rotate_rshape", "make_mirror_rshape"} if graph else {"translate", "rotate", "mirror"}
    booleans = {"make_cut_rsolid", "make_union_rsolid"} if graph else {"cut", "union"}
    prisms = {"make_box_rsolid", "make_extrude_rsolid"} if graph else {"box", "extrude"}
    supported = prisms | {"make_cylinder_rsolid" if graph else "cylinder"}

    def unplaced(key):
        while nodes[key]["op"] in moves:
            key, = nodes[key]["inputs"]
        return nodes[key]

    base = unplaced(design["root"])
    tools = set()
    needs_prism = False
    while True:
        candidate = base
        # A finish belongs to the suffix only when the Boolean below it replays in full.
        while not graph and candidate["op"] in ("fillet", "chamfer"):
            parent, = candidate["inputs"]
            candidate = unplaced(parent)
        if candidate["op"] not in booleans:
            break
        body, *operands = candidate["inputs"]
        if not operands:
            return
        kinds = {unplaced(key)["op"] for key in operands}
        if not kinds <= supported:
            break
        # A finish after drilling cannot be represented by the pre-cut bore witness.
        needs_prism |= candidate is not base or candidate["op"] in ("union", "make_union_rsolid") or bool(kinds & prisms)
        tools.update(operands)
        base = unplaced(body)
    if not needs_prism:
        return
    op = base["op"]
    if graph:
        if not op.endswith("_rsolid") or op in prisms or op in {
                "make_cylinder_rsolid", "make_sphere_rsolid", "make_cone_rsolid", "make_revolve_rsolid"}:
            return
    elif op not in {"fillet", "smooth_fillet", "chamfer", "shell", "shell_to_solid", "twisted_sweep", "loft", "sweep",
                    "cut", "union", "intersect"} or base["params"].get("solid") is False:
        return
    frozen = {base["id"]}
    for node in reversed(design["nodes"]):
        if node["id"] in tools:
            if node["id"] in frozen:
                return
            tools.update(node["inputs"])
        elif node["id"] in frozen:
            frozen.update(node["inputs"])
    return base["id"]


class StockTooLarge(Exception):
    """The selected operand cannot fit in one stock proof."""


def capture_stock(references, body, design, export_step, *, manual=False, prism_node=None):
    graph = design["engine"] == "GraphSession"
    if graph:
        stock = (graph_operand(references, body, design, prism_node, set()) if prism_node is not None
                 else graph_stock_operand(references, body, design))
    else:
        stock = stock_operand(references, body, design, manual=manual, prism_node=prism_node)
    if not stock:
        return
    node, shape = stock
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "stock.step"
        if graph:
            from cadflow._engine.geometry.kernel.ocp_export import export_step_shapes
            export_step_shapes([shape.wrapped], str(path))
        else:
            export_step(shape._session, shape._handle, str(path))
        return stock_proof(path, node, prism_node is not None)


def stock_proof(path, node, prism):
    with path.open("rb") as stream:
        data = stream.read(MAX_STOCK_BYTES + 1)
    if len(data) > MAX_STOCK_BYTES:
        raise StockTooLarge("prism_stock" if prism else "stock")
    if prism and data:
        from OCP.BRepCheck import BRepCheck_Analyzer
        from OCP.TopAbs import TopAbs_SOLID
        from OCP.TopExp import TopExp_Explorer
        restored = read_step(path)
        solids = TopExp_Explorer(restored, TopAbs_SOLID)
        if not solids.More() or not BRepCheck_Analyzer(restored).IsValid():
            return
        solids.Next()
        if solids.More():
            return
    if data:
        return dict(node=node, step=base64.b64encode(data).decode("ascii"))


def current_analysis(references):
    revision = getattr(references, "analysis_revision", None)
    return type(revision) is int and revision == 4


def design_capture(references, body, declared, parameters, design, export_step=None, *, heading_ids=(), script_stock=None):
    """Coverage describes observed inputs, never the completeness of their formulas."""
    take = getattr(references, "take_workplanes", None)
    workplanes = take(body, design) if take else None
    if not current_analysis(references) or references.declared != declared:
        return None
    take_patterns = getattr(references, "take_patterns", None)
    patterns = None
    if design.get("engine") == "GraphSession" and callable(take_patterns):
        patterns = take_patterns(body, design)
    manual = (script_stock is not None and not declared and not parameters
              and design.get("version") == 2 and design.get("parameters") == [])
    if not declared and not (workplanes or heading_ids or manual or patterns):
        return None
    if declared and (getattr(references, "flow", None) is None
            or not any(shape is body or (isinstance(shape, tuple) and any(item is body for item in shape))
                       for shape, _ in references)):
        return None
    values = {p["name"]: p["value"] for p in design["parameters"]}
    if (len(parameters) != len(declared) or {p["name"] for p in parameters} != declared
            or any(type(p["value"]) not in (int, float) or values.get(p["name"]) != p["value"] for p in parameters)):
        return None
    coverage = dict(version=1, analysis=references.analysis_revision, parameters=sorted(declared))
    if patterns:
        coverage["patterns"] = patterns
    control = getattr(references, "control_analysis_revision", None)
    if declared and type(control) is int and control == 2:
        coverage["control_analysis"] = control
        grid = getattr(references, "surface_grid_analysis_revision", None)
        if type(grid) is int and grid == 1 and any(
                node["op"] in ("bezier_surface", "make_bezier_surface_rface", "make_bspline_surface_rface")
                for node in design["nodes"]):
            coverage["surface_grid_analysis"] = grid
        take_slopes = getattr(references, "take_exact_slopes", None)
        if callable(take_slopes):
            slopes = take_slopes(body, design)
            if slopes:
                coverage["exact_slopes"] = slopes
    if workplanes:
        coverage["workplanes"] = workplanes
    if heading_ids:
        coverage["heading_ids"] = heading_ids
    if (declared or manual) and export_step and design["engine"] in ("Model", "GraphSession"):
        try:
            observed = tuple(script_stock) if manual else references
            stock = capture_stock(observed, body, design, export_step, manual=manual)
            if stock:
                coverage["stock"] = stock
            elif manual or coverage.get("control_analysis") == 2:
                node = prism_stock_node(design)
                if node is not None:
                    prism = capture_stock(observed, body, design, export_step, manual=manual, prism_node=node)
                    if prism:
                        coverage["prism_stock"] = prism
        except StockTooLarge as error:
            coverage["_omitted"] = error.args[0]
            return coverage
        except (ImportError, OSError, RuntimeError, KeyError, TypeError, ValueError, AttributeError) as error:
            print(f"Optional stock unavailable: {error}", file=sys.stderr)
    return coverage if declared or workplanes or heading_ids or patterns or "stock" in coverage or "prism_stock" in coverage else None


def capture_payload(record, **options):
    """Bind first-stage omissions to the STEP payload hashed by the launcher."""
    coverage = record.get("design_capture")
    omitted = []
    if coverage and "_omitted" in coverage:
        omitted.append(coverage.pop("_omitted"))
        record["trim"] = omitted[0]
        if not coverage["parameters"] and not any(k in coverage for k in ("workplanes", "heading_ids", "patterns")):
            record["design_capture"] = coverage = None
    # Measure compact UTF-8 first to avoid building a second, indented large
    # manifest. Keep the original launcher formatting for small receipts.
    compact = dict(options, ensure_ascii=False, indent=None, separators=(",", ":"))
    payload = json.dumps(record, **compact).encode("utf8")
    if len(payload) <= min(PRETTY_CAPTURE_BYTES, MAX_CAPTURE_BYTES):
        original = json.dumps(record, **options).encode("utf8")
        if len(original) <= min(PRETTY_CAPTURE_BYTES, MAX_CAPTURE_BYTES):
            return original
    if not coverage or len(payload) <= MAX_CAPTURE_BYTES:
        return payload
    tail = ("heading_ids", "stock") if coverage["parameters"] else ("stock", "heading_ids")
    for field in ("prism_stock", "patterns", "exact_slopes", *tail):
        if field not in coverage:
            continue
        del coverage[field]
        omitted.append(field)
        if not coverage["parameters"] and not any(k in coverage for k in ("workplanes", "heading_ids", "patterns", "stock")):
            del record["design_capture"]
        if "source_sha256" in record:
            # Both launchers receipt the key's presence. Count the receipt in the budget.
            record.setdefault("design_capture", None)
            record["trim"] = ",".join(omitted)
        payload = json.dumps(record, **compact).encode("utf8")
        if len(payload) <= MAX_CAPTURE_BYTES:
            break
    return payload


def volume(shape):
    from OCP.GProp import GProp_GProps
    from OCP.BRepGProp import BRepGProp
    p = GProp_GProps()
    BRepGProp.VolumeProperties_s(shape, p)
    return p.Mass()


def read_step(path):
    from OCP.STEPControl import STEPControl_Reader
    from OCP.IFSelect import IFSelect_RetDone
    reader = STEPControl_Reader()
    if reader.ReadFile(str(path)) != IFSelect_RetDone:
        raise ValueError("Cannot read STEP")
    reader.TransferRoots()
    return reader.OneShape()


def graph_history(session):
    """Reduce the engine DAG to numeric operations. Never replay project code at export."""
    leaf, = session.result_node_ids
    nodes, indices = [], {}
    def visit(key):
        if key in indices:
            return indices[key]
        item = session.graph.get_node(key)
        op, a = item.op, item.params
        ctx = item.context or {}
        if any(list(ctx.get(k,v))!=v for k,v in dict(origin=[0,0,0], x_axis=[1,0,0],
                                                y_axis=[0,1,0], z_axis=[0,0,1]).items()):
            raise ValueError('local frame')
        if op in ('make_box_rsolid','make_cylinder_rsolid'):
            box = op == 'make_box_rsolid'
            dims = [a[k] for k in (('width','height','depth') if box else ('radius','height'))]
            node = dict(op='box' if box else 'cylinder',dims=dims,base=a['bottom_face_center'],
                        axis=a.get('axis',[0,0,1]))
        else:
            kind = {'make_cut_rsolid':'cut','make_union_rsolid':'union'}[op]
            node = dict(op=kind,inputs=[visit(i.node_id) for i in item.inputs])
        indices[key] = len(nodes)
        nodes.append(node)
        return indices[key]
    visit(leaf)
    return dict(version=1, nodes=nodes, engine='GraphSession')


def returns_operand(result, operands):
    """Boolean operands can be nested sequences. Only object identity implies an elided call."""
    return any(item is result or (isinstance(item, (list, tuple)) and returns_operand(result, item))
               for item in operands)


def record_identity(references, result, operation, source):
    # capture_result has a single shape operand, not a scalar argument. Keep
    # selector uncertainty from the engine, never rebind the producing node.
    if operation == "capture_result":
        source = {"untraced": source.get("untraced", ())}
    references.append((result, dict(source, identity=operation)))


@lru_cache(maxsize=32)
def graph_sections(source):
    """Index standalone feature headers by executable line, respecting block scope."""
    sections, active = {}, {}
    start = True
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        line, column = token.start
        if token.type == tokenize.COMMENT and start:
            header = re.fullmatch(r"#\s*-+\s*(feature|params)\b\s*(?::\s*(.*?))?\s*-+\s*", token.string, re.I)
            if header:
                title = header[2] if header[1].lower() == "feature" else ""
                title = re.sub(r"[\x00-\x1f]", " ", title or "").strip()
                active = {k: v for k, v in active.items() if k < column}
                active[column] = (title.encode("utf-16-le")[:512].decode("utf-16-le", errors="ignore"), True)
        elif token.type == tokenize.NEWLINE:
            start = True
        elif token.type not in (tokenize.NL, tokenize.INDENT, tokenize.DEDENT, tokenize.ENDMARKER):
            if start:
                statement = line
                separator = False
                active = {k: v for k, v in active.items() if k <= column}
                title, fresh = active.get(column, ("", False))
                direct = fresh and token.string not in ("with", "def", "class", "if", "for", "while", "try")
                if fresh and token.string in ("with", "def", "class"):
                    # A loop or branch may just prepare operands for a later operation.
                    del active[column]
                    active[column + 1] = (title, False)
                elif fresh:
                    active[column] = (title, False)
                elif token.string in ("def", "class"):
                    active[column] = ("", False)
                start = False
            if active and (title := active[max(active)][0]):
                # A physical line cannot distinguish semicolon-separated
                # statements, even if one of them exports before the next runs.
                if separator and direct and statement is not None and token.type != tokenize.COMMENT:
                    for previous in range(statement, line):
                        if previous in sections:
                            sections[previous] = (title, direct, None)
                    statement = None
                separator = token.string == ";"
                sections[line] = (title, direct, statement)
    return sections


def section_at(frame, entry, titles, resolve_source=None):
    """Use the nearest titled entry line, including callers of unheaded helpers."""
    origin = frame
    while frame:
        filename, line = frame.f_code.co_filename, frame.f_lineno
        cell = resolve_source(filename, line) if resolve_source else None
        if cell and cell.path.resolve() == entry:
            title = graph_sections(cell.text).get(line - cell.line_offset)
        elif filename == str(entry):
            title = titles.get(line)
        else:
            title = None
        if title:
            # Caller titles still supply legacy display text, never direct evidence.
            text, direct, statement = title
            key = (cell.cell if cell else None, statement) if frame is origin and direct and statement else None
            return text, direct, key
        frame = frame.f_back
    return "", False, False


def operation_node(shape):
    if hasattr(type(shape), "_get_runtime"):
        return shape._get_runtime("graph.node")
    return getattr(shape, "_design", None)


def ordered_inputs(node):
    if "input_refs" not in node.params:
        return node.inputs
    by_id = {item.node_id: item for item in node.inputs}
    return [by_id[ref["node_id"]] for ref in node.params["input_refs"]]


def operation_title(op, section, operands, sections):
    title, direct = section[:2]
    if direct or op not in ("cut", "union", "intersect", "make_cut_rsolid", "make_union_rsolid", "make_intersect_rsolid"):
        return title
    # A preceding header may belong only to the last tool. Never vote by
    # frequency, or use a variable name as evidence of shared intent.
    purposes = {sections.get(id(node), (None, ""))[1] for node in operands[1:]}
    return purposes.pop() if len(purposes) == 1 else ""


def remember_section(sections, result, section):
    for shape in result if isinstance(result, (list, tuple)) else (result,):
        node = operation_node(shape)
        if node is not None:
            title = operation_title(node.op, section, ordered_inputs(node), sections)
            sections.setdefault(id(node), (node, title, section[2]))


class ScriptJoins:
    """Additional heading evidence for a single script assignment, never a driver."""

    def __init__(self, source, titles):
        self.calls = {}
        self.seen = {}
        self.roots = {}
        self.composite = set()
        if not titles:
            return
        try:
            tree = ast.parse(source)
        except (SyntaxError, ValueError, RecursionError) as error:
            print(f"Optional script heading analysis unavailable: {error}", file=sys.stderr)
            return
        # One observed producer need not be the whole assigned result. Only
        # inspect the RHS root so coordinate and profile arguments stay valid.
        containers = (ast.Tuple, ast.List, ast.Set, ast.Dict, ast.ListComp, ast.SetComp,
                      ast.DictComp, ast.GeneratorExp)
        self.composite = {(None, stmt.lineno) for stmt in ast.walk(tree)
                          if isinstance(stmt, (ast.Assign, ast.AnnAssign)) and isinstance(stmt.value, containers)}
        if not hasattr(sys._getframe().f_code, "co_positions"):
            return
        lines = source.split("\n")
        pending = list(tree.body)
        while pending:
            stmt = pending.pop()
            if isinstance(stmt, ast.With):
                pending.extend(stmt.body)
                continue
            if not (isinstance(stmt, ast.Assign) and len(stmt.targets) == 1
                    and isinstance(stmt.targets[0], ast.Name) and isinstance(stmt.value, ast.Call)
                    and titles.get(stmt.lineno, (None, False, None))[1:] == (True, stmt.lineno)):
                continue
            if lines[stmt.end_lineno - 1].encode("utf8")[stmt.end_col_offset:].lstrip().startswith(b";"):
                continue
            root = stmt.value
            if not root.args or not isinstance(root.args[0], ast.Name):
                continue
            expr = list(ast.walk(root))
            if any(isinstance(n, (ast.comprehension, ast.Lambda, ast.NamedExpr, ast.IfExp,
                                  ast.BoolOp, ast.Starred, ast.List, ast.Subscript)) for n in expr):
                continue
            calls = [n for n in expr if isinstance(n, ast.Call)]
            if len(calls) > 1 and all(isinstance(c.func, ast.Attribute) and isinstance(c.func.value, ast.Name)
                                      and all(k.arg for k in c.keywords) for c in calls):
                spans = {(c.lineno, c.end_lineno, c.col_offset, c.end_col_offset): c is root for c in calls}
                self.calls[(None, stmt.lineno)] = root.args[0].id, spans

    def observe(self, caller, result, section, sections):
        key = section[2]
        if key not in self.calls:
            return
        name, spans = self.calls[key]
        node = operation_node(result)
        span = next(islice(caller.f_code.co_positions(), caller.f_lasti // 2, None), None) if caller.f_lasti >= 0 else None
        if key not in self.seen:
            # The primary name is evaluated before any nested argument calls.
            value = caller.f_locals.get(name)
            primary = operation_node(value) if type(value) is type(result) else None
            if primary is None or id(primary) not in sections:
                self.calls.pop(key)
                return
            self.seen[key] = id(primary), {}
        primary, seen = self.seen[key]
        if node is None or id(node) in sections or span not in spans or span in seen:
            self.calls.pop(key)
            self.roots.pop(key, None)
            return
        seen[span] = id(node)
        if not spans[span] or len(seen) != len(spans):
            return
        # Every nested producer must feed the root. A previously recorded
        # input must join a fresh input directly, not merely feed a transform.
        nested = set(seen.values()) - {id(node)}
        inputs = ordered_inputs(node)
        if (not inputs or id(inputs[0]) != primary or not any(id(n) in nested for n in inputs[1:])
                or len({id(n) for n in inputs}) != len(inputs)):
            return
        pending = list(inputs)
        while pending:
            item = pending.pop()
            if id(item) in nested:
                nested.remove(id(item))
                pending.extend(ordered_inputs(item))
        if not nested:
            self.roots[key] = (id(node), len(spans))


def apply_sections(design, body, sections, legacy_names=None, joins=None):
    # Passing labels into design_record would re-key anonymous nodes. Follow
    # its operand links instead, including reordered and repeated input_refs.
    if not sections:
        return []
    features = {n["id"]: n for n in design["nodes"]}
    pending = [(operation_node(body), design["root"])]
    seen = set()
    direct = set()
    # Count actual producers across the capture, including siblings outside
    # this export. Multiple observations of one node share its existing entry.
    owners = Counter(key for _, _, key in sections.values() if key)
    while pending:
        node, key = pending.pop()
        if key in seen:
            continue
        seen.add(key)
        feature = features[key]
        if title := sections.get(id(node), (None, ""))[1]:
            feature["label"] = title
            statement = sections[id(node)][2]
            if ((owners[statement] == 1 and (joins is None or statement not in joins.composite))
                    or (joins and joins.roots.get(statement) == (id(node), owners[statement]))):
                direct.add(key)
        elif legacy_names is not None and design["engine"] == "Model" and "label" in feature:
            # Script Model labels historically supplied anonymous ID stems.
            # Discard stale display text without touching those identifiers.
            if id(node) in legacy_names:
                feature["label"] = legacy_names[id(node)]
            else:
                # The legacy marker seeded an opaque ID, not an authored
                # title for this operand. V2 requires labels on named nodes.
                feature["id_source"] = "auto"
                del feature["label"]
        pending.extend(zip(ordered_inputs(node), feature["inputs"]))
    return [key for key in features if key in direct]


def run_with_history(cad, execute, result_key, declared, references, notebook, sections=None):
    """Trace public operations in this single-use build process only."""
    import functools, inspect, math
    from castudio_runtime.recording.graph import get_active_session
    from castudio_runtime.recording.source_mapping import resolve_source
    originals, nodes, refs, sessions = {}, [], {}, {}
    entry = Path(notebook).resolve()

    def notebook_frame(frame):
        filename = frame.f_code.co_filename
        if filename == str(entry):
            return True
        cell = resolve_source(filename, frame.f_lineno)
        return cell is not None and cell.path.resolve() == entry

    def trace(fn, op, *, labels_only=False):
        signature = inspect.signature(fn)

        @functools.wraps(fn)
        def call(*args, **kwargs):
            result = fn(*args, **kwargs)
            if source_sections and fn.__name__ != "capture_result":
                if not returns_operand(result, args) and not returns_operand(result, kwargs.values()):
                    remember_section(sections, result, section_at(sys._getframe(1), entry, source_sections, resolve_source))
            if labels_only:
                return result
            if declared and callable(getattr(cad, "design_dependencies", None)):
                refs_at_call = cad.design_dependencies(fn, sys._getframe(1), declared)
                if (result is (args[0] if args else kwargs.get("shape"))
                        or (fn.__name__ == "capture_result" and result is kwargs.get("value"))
                        or (op in ("cut", "union") and returns_operand(result, args))):
                    record_identity(references, result, fn.__name__, refs_at_call)
                    return result
                outputs = tuple(result) if fn.__name__ in PATTERN_CALLS else result
                references.append((outputs, refs_at_call))
            if op is None:
                return result
            if len(sessions)<512:
                sessions[id(result)] = get_active_session()
            if len(nodes) >= 512:
                return result
            try:
                bound = signature.bind(*args, **kwargs)
                bound.apply_defaults()
                a = bound.arguments
                if op in ('box', 'cylinder'):
                    keys = ('width','height','depth') if op == 'box' else ('radius','height')
                    dims = [float(a[k]) for k in keys]
                    base = list(map(float, a['bottom_face_center']))
                    axis = list(map(float, a.get('axis', (0,0,1))))
                    if not all(map(math.isfinite, dims+base+axis)):
                        return result
                    node = dict(op=op, dims=dims, base=base, axis=axis)
                else:
                    inputs = [refs[id(item)][1] for x in args
                              for item in (x if isinstance(x,(tuple,list)) else [x])]
                    if len(inputs)<2:
                        return result
                    node = dict(op=op, inputs=inputs)
                refs[id(result)] = (result, len(nodes))
                nodes.append(node)
            except (KeyError, TypeError, ValueError, OverflowError):
                pass  # Unsupported inputs invalidate this branch, never the STEP build.
            return result
        return call

    source_sections = graph_sections(entry.read_text(encoding="utf8")) if sections is not None else {}
    try:
        # Additional graph operations contribute v2 references only. Keep
        # the legacy replay tree limited to its original primitive subset.
        if source_sections or (declared and callable(getattr(cad, "design_dependencies", None))):
            for name in ("make_cone_rsolid", "make_sphere_rsolid", "make_circle_redge", "make_circle_rwire",
                         "make_circle_rface", "make_line_redge", "make_three_point_arc_redge", "make_angle_arc_redge",
                         "make_polyline_rwire", "create_polyline_wire", "make_face_from_wire_rface",
                         "translate_shape", "rotate_shape", "mirror_shape", "extrude_rsolid", "revolve_rsolid",
                         "loft_rsolid", "capture_result",
                         *PATTERN_CALLS, "make_bezier_surface_rface", "make_bspline_surface_rface",
                         "sew_faces_rshell"):
                fn = getattr(cad, name, None)
                if callable(fn):
                    wrapped = trace(fn, None)
                    if fn.__name__ == "make_polyline_rwire":
                        apis = (cad, getattr(cad, "modeling", None), getattr(cad, "compat", None))
                    else:
                        apis = (cad, getattr(cad, "surface", None), getattr(cad, "surfaces", None))
                    for api in apis:
                        if getattr(api, name, None) is fn:
                            originals[api, name] = fn
                            setattr(api, name, wrapped)
        if source_sections and callable(getattr(cad, "intersect_rsolid", None)):
            originals[cad, "intersect_rsolid"] = cad.intersect_rsolid
            cad.intersect_rsolid = trace(cad.intersect_rsolid, None, labels_only=True)
        for name, op in [('make_box_rsolid','box'), ('make_cylinder_rsolid','cylinder'),
                         ('cut_rsolid','cut'), ('union_rsolid','union')]:
            originals[cad, name] = getattr(cad, name)
            setattr(cad, name, trace(originals[cad, name], op))
        capture_inputs = getattr(getattr(cad, "design", None), "_capture_inputs", None)
        if capture_inputs is not None:
            token = capture_inputs.set((declared, notebook_frame))
        model_refs = getattr(getattr(cad, "design", None), "_model_references", None)
        if model_refs is not None and (declared or source_sections):
            model_token = model_refs.set(references)
        # The two runtimes can be upgraded independently. Older runtimes only
        # witness scalar assignments that precede a captured CAD operation.
        observe = getattr(references, "observe_completed_cell", None)
        cell_token = None
        if declared and observe is not None:
            from castudio_runtime.runtime import executor
            completed = getattr(executor, "_cell_completed", None)
            if completed is not None:
                cell_token = completed.set(observe)
        try:
            run = execute()
        finally:
            if cell_token is not None:
                cell_token.var.reset(cell_token)
            if model_refs is not None and (declared or source_sections):
                model_refs.reset(model_token)
            if capture_inputs is not None:
                capture_inputs.reset(token)
        session = sessions.get(id(run.values.get(result_key)))
    finally:
        for (api, name), fn in originals.items():
            setattr(api, name, fn)
    ref = refs.get(id(run.values.get(result_key)))
    try:
        if session:
            session.clear_results()
            session.capture_result(value=run.values[result_key])
        graph = graph_history(session) if session else None
    except (KeyError, TypeError, ValueError, OverflowError, RecursionError):
        # A traced argument list lacks the graph's local frame and cannot substitute for it.
        return run, None
    if not ref:
        return run, graph
    for name, value in run.values.items():
        if id(value) in refs and name.isidentifier():
            nodes[refs[id(value)][1]]['label'] = name[:48]
    # Discard construction solids that do not contribute to the exported body.
    needed = {ref[1]}
    for i in reversed(range(ref[1]+1)):
        if i in needed:
            needed.update(nodes[i].get('inputs', []))
    indices = {old:new for new,old in enumerate(sorted(needed))}
    tree = [nodes[i] for i in indices]
    for node in tree:
        if 'inputs' in node:
            node['inputs'] = [indices[i] for i in node['inputs']]
    if graph:
        if len(graph['nodes']) == len(tree):
            for original, recorded in zip(tree, graph['nodes']):
                if original.get('label') and original['op']==recorded['op']:
                    recorded['label'] = original['label']
        return run, graph
    return run, dict(version=1, nodes=tree)


def build(notebook, output, template, params_from, receipt=None):
    import time
    started=time.monotonic()
    print('CAStudio: loading CAD runtime',flush=True)
    from castudio_runtime.runtime.runner import run_notebook
    from castudio_runtime.runtime.config import read_notebook_config
    from castudio_runtime.runtime.params import read_saved_params, list_parameters
    from castudio_runtime.product.packages import build_product_package, encode_product_package
    out = Path(output); out.mkdir(parents=True, exist_ok=True)
    print('CAStudio: executing notebook (cell cache disabled in stage 1)',flush=True)
    # The editor keeps its saved slider values under the original notebook's path; the frozen copy has a different path.
    saved=read_saved_params(read_notebook_config(Path(params_from)))
    # An overridden cell does not run, so a slider saved for one variable carries the cell's other parameters at their source values.
    specs=list_parameters(notebook); touched={s.cell for s in specs if s.name in saved}
    overrides={**{s.name:s.default for s in specs if s.cell in touched}, **saved}
    dump(out/'effective-parameters.json',overrides)
    import cadflow as cad
    # Face-only notebooks have no Part (the engine requires a solid Part body).
    surface_only = '# cadflow: surface' in Path(notebook).read_text(encoding='utf8').splitlines()
    result_key = 'tagged' if template == 'cylinder' else 'body'
    declared = {s.name for s in specs if s.kind != "bool"}
    recorder = getattr(cad, "design_record", None)
    export_step = getattr(getattr(cad, "NativeSession", None), "export_step", None)
    dependencies = getattr(cad, "design_dependencies", None)
    evidence = getattr(getattr(cad, "design", None), "_CaptureReferences", None)
    sections = {}
    entry = Path(notebook).resolve()
    titles = graph_sections(entry.read_text(encoding="utf8"))
    if evidence is not None and titles:
        from castudio_runtime.recording.source_mapping import resolve_source

        class NotebookReferences(evidence):
            def append(self, item):
                super().append(item)
                shape, _ = item
                if isinstance(shape, cad.Shape):
                    # Model's recording decorator appends while its caller still identifies the cell.
                    caller = sys._getframe(1)
                    if caller.f_globals.get("__name__") == "cadflow.design":
                        caller = caller.f_back
                    remember_section(sections, shape, section_at(caller, entry, titles, resolve_source))

        evidence = NotebookReferences
    references = evidence(declared, notebook) if evidence is not None else []
    current = current_analysis(references)
    run, tree = run_with_history(cad, lambda: run_notebook(Path(notebook),overrides=overrides,product=not surface_only),
                                 result_key, declared, references, notebook, sections)
    run_seconds=time.monotonic()-started
    print('CAStudio: notebook completed '+json.dumps([c.status for c in run.cells]),flush=True)
    if not surface_only:
        print('CAStudio: building scene package',flush=True)
        package=build_product_package(run.product)
        print('CAStudio: encoding scene package',flush=True)
        payload = encode_product_package(package)
        (out/f"{template}.scadpkg").write_bytes(payload)
    v = run.values
    snapshot = {k: x for k, x in v.items() if k.isupper() and isinstance(x, (int, float, bool))}
    design = coverage = None
    if callable(getattr(cad, "design_record", None)) and (not specs or callable(getattr(cad, "design_dependencies", None))):
        parameters = []
        for spec in specs:
            if spec.kind == "bool" or spec.name not in v:
                continue
            # Skipped operations and branches may leave no graph expression
            # declaring a slider. Saved overrides can already be plain numbers.
            value, unit = v[spec.name], spec.unit
            if spec.declared == "var" and hasattr(value, "default"):
                unit = value.unit.symbol if value.unit is not None else None
                value = value.default
            # A declared slider need not use the uppercase naming convention.
            if type(value) in (int, float):
                snapshot[spec.name] = value
            parameter = dict(name=spec.name, value=value)
            if unit:
                parameter["unit"] = unit
            if spec.label:
                parameter["label"] = spec.label
            parameters.append(parameter)
        try:
            design = cad.design_record(v[result_key], names=v, parameters=parameters, references=references)
            heading_ids = apply_sections(design, v[result_key], sections)
            if (current and evidence and cad.design_record is recorder and cad.design_dependencies is dependencies
                    and all(getattr(cad.design, key, None) is not None for key in ("_capture_inputs", "_model_references"))):
                coverage = design_capture(references, v[result_key], declared, parameters, design,
                                          export_step if receipt else None, heading_ids=heading_ids)
        except (KeyError, TypeError, ValueError, OverflowError, RecursionError) as error:
            print(f"Design record unavailable: {error}", file=sys.stderr)
    build_solid(template, cad, v, run, out, notebook, overrides, started, run_seconds, tree, surface_only, design, snapshot, coverage, receipt, saved=saved)


def build_solid(template, cad, v, run, out, notebook, overrides, started, run_seconds, tree, surface_only, design, snapshot, coverage=None, receipt=None, *, saved):
    """The notebook solid is published as STEP, STL and a build record, after a validity and single-solid check."""
    import time
    from OCP.BRepCheck import BRepCheck_Analyzer
    from OCP.TopAbs import TopAbs_SOLID
    from OCP.TopExp import TopExp_Explorer
    step = out/f"{template}.step"
    print("CAStudio: writing STEP",flush=True)
    body = v["tagged" if template == "cylinder" else "body"]
    native = isinstance(body, cad.Shape)
    if native:
        body.export_step(str(step))
    else:
        cad.export_step(body, str(step))
    print("CAStudio: writing STL",flush=True)
    stl = out/f"{template}.stl"
    if native:
        body.export_stl(str(stl))
    else:
        cad.export_stl(body, str(stl))
    print(f'CAStudio: checking exported {template}',flush=True)
    shape = read_step(step)
    if not BRepCheck_Analyzer(shape).IsValid():
        raise ValueError("Invalid exported CAD")
    it = TopExp_Explorer(shape, TopAbs_SOLID); solids = 0
    while it.More():
        solids += 1; it.Next()
    from OCP.TopAbs import TopAbs_FACE
    surface = solids == 0 and TopExp_Explorer(shape, TopAbs_FACE).More()
    if surface_only and not surface:
        raise ValueError('Surface notebook requires an open face or shell')
    if not surface_only and solids != 1:
        raise ValueError(f"{template} body must be one connected CAD solid")
    record = dict(schema_version=1, template=template, engine="cadflow 0.2.0",
        source_sha256=hashlib.sha256(step.read_bytes()).hexdigest(),
        notebook_sha256=hashlib.sha256(Path(notebook).read_bytes()).hexdigest(),
        parameters=snapshot, saved_parameter_overrides=saved,
        geometry_kind="surface" if surface else "solid", volume_mm3=0 if surface else volume(shape), parameter_overrides=overrides,
        cells=[dict(key=c.key, name=c.name, status=c.status) for c in run.cells],
        timings={"notebook_seconds":run_seconds,"total_seconds":time.monotonic()-started})
    if tree:
        record['native_tree'] = tree
    if design:
        record['design_record'] = design
        if coverage:
            record['design_capture'] = coverage
    elif not callable(getattr(cad, "design_record", None)) or not callable(getattr(cad, "design_dependencies", None)):
        record['design_status'] = 'unavailable'
    else:
        record['design_status'] = 'failed'
    write_build_record(out/f"{template}.build.json", step, record, receipt)


def write_build_record(path, step, record, receipt):
    payload = capture_payload(record, ensure_ascii=False, indent=2)
    if len(payload) > MAX_CAPTURE_BYTES:
        # The notebook reader must be able to load the STEP metadata even
        # when the history alone exceeds its limit. No capture remains to receipt.
        for field in ("design_record", "native_tree", "design_capture", "trim"):
            record.pop(field, None)
        record["design_status"] = "too-large"
        payload = capture_payload(record, ensure_ascii=False, indent=2)
    path.write_bytes(payload)
    if receipt:
        dump(receipt, {step.name: hashlib.sha256(payload).hexdigest()} if "design_capture" in record else {})
    if len(payload) <= PRETTY_CAPTURE_BYTES:
        print("CASTUDIO_RESULT="+json.dumps(record, ensure_ascii=True), flush=True)
    else:
        print(f"CAStudio: wrote {path.name} ({len(payload)} bytes)", flush=True)


def serve(workspace, port, parent, entry):
    print('CAStudio: loading parametric CAD editor runtime',flush=True)
    # The migrated editor lives inside CAStudio; reject cross-site HTTP/WS writes.
    from castudio_runtime.editor import server
    original = server.create_app
    class LocalOnly:
        def __init__(self, app): self.app = app
        async def __call__(self, scope, receive, send):
            if scope['type'] in ('http', 'websocket'):
                headers = dict(scope.get('headers', []))
                origin = headers.get(b'origin', b'').decode()
                host = headers.get(b'host', b'').decode()
                valid_hosts = {f'127.0.0.1:{port}', f'localhost:{port}'}
                allowed = {f'http://127.0.0.1:{port}', f'http://localhost:{port}', parent}
                if host not in valid_hosts or (origin and origin not in allowed):
                    if scope['type']=='websocket': await send({'type':'websocket.close', 'code':1008})
                    else:
                        await send({'type':'http.response.start','status':403,'headers':[]})
                        await send({'type':'http.response.body','body':b'Local CAStudio requests only'})
                    return
            await self.app(scope,receive,send)
    def create_app(state):
        from starlette.responses import JSONResponse
        from starlette.routing import Route
        from castudio_runtime.runtime.params import read_saved_params
        async def settled(request):
            expected = await request.json()
            if expected.get('notebook') != entry or not state.notebook or state.notebook.name != entry:
                return JSONResponse({'ready': False, 'error': f'请切回 {entry} 后发布'}, status_code=409)
            current = {c['id']: c for c in state.cells}
            checks = [current.get(c['id'], {}).get('code', '').strip() == c['code'].strip() for c in expected.get('cells', [])]
            values = state.snapshot()['parameters']
            checks.extend(values.get(k) == v for k,v in expected.get('parameters', {}).items())
            for item in expected.get('modules', []):
                target = (state.workspace/item['path']).resolve()
                if not target.is_relative_to(state.workspace.resolve()):
                    return JSONResponse({'ready': False, 'error': 'Invalid module'}, status_code=400)
                checks.append(target.read_text(encoding='utf-8') == item['code'])
            busy = state._rebuild_inflight or bool(state._pending_params) or any(c.get('status') in ('running','queued') for c in current.values())
            return JSONResponse({'ready': bool(current) and all(checks) and not busy})
        app = original(state)
        app.router.routes.insert(0, Route('/api/castudio/settled', settled, methods=['POST']))
        return LocalOnly(app)
    server.create_app = create_app
    return server.serve_workspace(Path(workspace), host="127.0.0.1", port=port, open_browser=False,
                                  notebook=Path(workspace)/entry)


if __name__ == '__main__':
    p=argparse.ArgumentParser();sub=p.add_subparsers(dest='op',required=True)
    s=sub.add_parser('serve');s.add_argument('workspace');s.add_argument('port',type=int);s.add_argument('parent');s.add_argument('entry')
    b=sub.add_parser('build');b.add_argument('notebook');b.add_argument('output');b.add_argument('template',choices=['cylinder','plate','blank']);b.add_argument('params_from')
    b.add_argument('--capture-receipt')
    a=p.parse_args()
    if a.op=='serve': serve(a.workspace,a.port,a.parent,a.entry)
    elif a.op=='build': build(a.notebook,a.output,a.template,a.params_from,a.capture_receipt)
