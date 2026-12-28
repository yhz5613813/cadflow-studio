"""Exercise the preview launcher and real STEP exports with the active CadFlow runtime."""

import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

import cadflow as cad


launcher = Path(__file__).resolve().parents[1] / "resources/parametric/feature_preview.py"
bridge = runpy.run_path(str(launcher.with_name("bridge.py")))


class OlderReferences(list):
    analysis_revision = 4
    control_analysis_revision = 2
    declared = {"H"}
    flow = object()


body = object()
references = OlderReferences([(body, None)])
params = [dict(name="H", value=6)]
design = dict(version=2, parameters=params, nodes=[dict(op="make_bezier_surface_rface")])
coverage = bridge["design_capture"](references, body, references.declared, params, design)
assert coverage == dict(version=1, analysis=4, control_analysis=2, parameters=["H"])
coverage.update(heading_ids=["face"], stock={"step": "payload"})
record = dict(design_capture=coverage, padding="")
record["padding"] = "x" * (2 * 1024 * 1024 - len(json.dumps(record, separators=(",", ":")).encode()))
original = json.dumps(record, separators=(",", ":")).encode()
coverage["exact_slopes"] = [dict(node="face", path="points.1.0.2", parameter="H", numerator=2, denominator=3)]
capture_payload = bridge["capture_payload"]
assert json.loads(capture_payload(record)) == record and "exact_slopes" in coverage
with patch.dict(capture_payload.__globals__, MAX_CAPTURE_BYTES=len(original)):
    assert capture_payload(record) == original
assert "exact_slopes" not in coverage


with TemporaryDirectory(dir=Path.cwd()) as temp:
    workspace = Path(temp)
    preview = workspace / ".cadflow-preview"
    preview.mkdir()
    (preview / "inputs.json").write_text(json.dumps({
        "declared": [{"name": "D", "line": 2, "value": 6, "label": "Port diameter"}, {"name": "H", "line": 3, "value": 6}],
        "parameters": [{"name": "equal", "value": 6, "unit": "mm"}],
    }), encoding="utf8")
    entry = workspace / "model.py"
    entry.write_text('''import cadflow as cad
# ---- params ----
D = 6
H = 6
# ---- feature: stock ----
with cad.Model() as m:
    stock = m.box(30, 20, H)
    # ---- feature: bore ----
    drill = m.cylinder(D/2, H + 2)
    part = m.cut(stock, m.translate(drill, 10, 10, -1))
    part.export_step("plate.step")
    second = m.cylinder(float(D)/2, H + 2)
    both = m.cut(part, m.translate(second, 20, 10, -1))
    both.export_step("reuse.step")
    # ---- feature: angled outline ----
    plane = m.workplane(origin=(5, 7, 8), normal=(0, 1, 0))
    loop = plane.polyline([(0, 0, 0), (10, 0, 0), (D, H/2, 0)], closed=True)
    prism = plane.extrude(m.face(loop), (0, 0, H))
    prism.export_step("prism.step")
    angled = plane.extrude(m.face(loop), vector=(D/2, H+2, H*2))
    angled.export_step("angled.step")
    m.faces(stock)[0].export_step("detached.step")
    # ---- feature: feed ----
    feed = m.translate(m.cylinder(1, H+2), 5, 5, -1)
    # ---- feature: return ----
    drain = m.translate(m.cylinder(2, H+2), 20, 5, -1)
    first = m.cut(stock, feed)
    # ---- feature: finish collector ----
    collector = m.cut(first, drain)
    collector.export_step("collector.step")
    # ---- params ----
    note = """
    # ---- feature: sample text ----
    """
    plain = m.box(11, 12, H)
    plain.export_step("plain.step")
with cad.GraphSession() as session:
    source = cad.make_box_rsolid(D, 30, 10)
    turned = cad.rotate_shape(source, H, (2, -1, 3))
    cad.capture_result(value=turned)
    cad.export_step(turned, "returned.step")
    cad.export_step(cad.cut_rsolid(source, []), "empty-cut.step")
    cylinder = cad.make_cylinder_rsolid(D/2, 45)
    single = cad.union_rsolid([cylinder], clean=False)
    session.capture_result(value=single)
    cad.export_step(single, "single.step")
    wide = cad.make_box_rsolid(40, 25, H)
    narrow = cad.make_box_rsolid(28, 25, H)
    chosen = cad.capture_result(value=[wide, narrow][int(D > 5)])
    cad.export_step(chosen, "selected.step")
    r = cad.var("R", 3)
    body = cad.make_cylinder_rsolid(radius=r, height=H+2)
    body = cad.rotate_shape(body, H-6)
    cad.export_step(body, "graph.step")
    disk = cad.make_circle_rface((0, 0, 0), radius=D/2)
    column = cad.extrude_rsolid(disk, (0, 0, 1), distance=H+1)
    cad.export_step(column, "column.step")
    copies = cad.linear_pattern_rsolidlist(column, (0, -2, 0), 3, D)
    moved = copies.pop()
    cad.export_step(moved, "pitch.step")
    width = cad.var("D", D)
    rise = cad.var("H", H)
    row = cad.linear_pattern_rsolidlist(moved, (3, 0, -4), 2, spacing=width + rise / 2 + 1)
    cad.export_step(row[1], "combined.step")
    pattern_stock = cad.make_cylinder_rsolid(45, 6)
    line_bit = cad.make_cylinder_rsolid(1, 10, (-12, 3, -1))
    row_tools = cad.linear_pattern_rsolidlist(line_bit, (-3, 4, 0), 3, D)
    ring_bit = cad.make_cylinder_rsolid(1, 10, (26, 0, -1))
    ring_tools = cad.radial_pattern_rsolidlist(ring_bit, (0, 0, 0), (0, 0, -2), 4, 280)
    machined = cad.cut_rsolid(pattern_stock, row_tools, ring_tools, skip_non_intersecting=False)
    cad.export_step(machined, "patterns.step")
    # ---- feature: annular carrier ----
    carrier = cad.make_cylinder_rsolid(32, H)
    # ---- feature: coolant passages ----
    for offset in (-12, 12):
        # internal note, never a title
        tool = cad.make_cylinder_rsolid(D/2, H+2, (offset, 0, -1))
        carrier = cad.cut_rsolid(carrier, tool, skip_non_intersecting=False)
    cad.export_step(carrier, "passages.step")
    # ---- params ----
    note = """
    # ---- feature: unrelated example ----
    """
    spare = cad.make_cylinder_rsolid(5, H)
    cad.export_step(spare, "spare.step")
    def drill_at(x, y):
        return cad.make_cylinder_rsolid(2, 14, (x, y, -2))
    tools = []
    # ---- feature: blank plate ----
    base = cad.make_box_rsolid(50, 40, 10)
# ---- feature: staggered ports ----
    for x in (-12, 12):
        for y in (-8, 8):
            if x > 0:
                tools.append(drill_at(x, y))
            else:
                tools.append(drill_at(x, y + 2))
    perforated = cad.cut_rsolid(base, tools)
    cad.export_step(perforated, "perforated.step")
    # ---- feature: feed ----
    feed = cad.make_cylinder_rsolid(2, 14, (-9, 0, -2))
    # ---- feature: return ----
    drain = cad.make_cylinder_rsolid(3, 14, (9, 0, -2))
    first = cad.cut_rsolid(base, feed)
    both = cad.cut_rsolid(first, drain)
    cad.export_step(both, "separate.step")
    mixed = cad.cut_rsolid(base, [feed, [drain]])
    cad.export_step(mixed, "mixed.step")
    # ---- feature: skipped machining ----
    unchanged = cad.cut_rsolid(feed, [])
    # ---- params ----
    reused = cad.cut_rsolid(base, [unchanged, [unchanged]])
    cad.export_step(reused, "reused.step")
    # ---- feature: finished manifold ----
    manifold = cad.cut_rsolid(base, [feed, drain, drill_at(0, 8)])
    cad.export_step(manifold, "manifold.step")
with cad.GraphSession():
    sheet = cad.make_bezier_surface_rface([
        [(0, 0, 0), (0, 9, 0)],
        [(5, 0, 2*H/3), (5, 9, 2*H/3-4)],
        [(11, 0, 0.6666666666666666*H), (11, 9, 0)]])
    cad.export_step(sheet, "sheet.step")
with cad.GraphSession():
    height = cad.var("H", H, unit="mm")
    blended_rise = height/3 + H/3
    blended = cad.make_bezier_surface_rface([
        [(0, 0, 0), (0, 9, 0)],
        [(5, 0, blended_rise), (5, 9, blended_rise-4)],
        [(11, 0, H), (11, 9, 0)]])
    cad.export_step(blended, "blended.step")
cad.design_record = None
with cad.Model() as m:
    m.box(15, 20, H).export_step("legacy.step")
''', encoding="utf8")
    receipt = workspace / "receipt.json"
    subprocess.run([sys.executable, "-B", str(launcher), "--capture-receipt", str(receipt), str(entry)], cwd=workspace, check=True)

    def read(name, surface=False, untraced=()):
        step = workspace / name
        with cad.Model() as model:
            solid = model.import_step(str(step))
            assert solid.validate().ok
            if not surface:
                assert solid.topology["solids"] == 1 and solid.volume > 0
        key = hashlib.sha256(step.read_bytes()).hexdigest()
        record = json.loads((preview / (key + ".json")).read_text(encoding="utf8"))
        assert record["source_sha256"] == key
        if "design_record" in record:
            assert [n["untraced_parameters"] for n in record["design_record"]["nodes"]
                    if "untraced_parameters" in n] == list(untraced), record
        return record

    plate = read("plate.step")
    stock, drill, translated, part = plate["design_record"]["nodes"]
    # The header on the with block is inherited, even though its text matches the variable.
    assert stock["label"] == "stock" and stock["id"] == "name:stock:box"
    assert plate["design_capture"] == {"version": 1, "analysis": 4, "control_analysis": 2, "parameters": ["D", "H"],
                                       "heading_ids": [drill["id"]]}
    observed = json.loads(receipt.read_text(encoding="utf8"))
    sheet = read("sheet.step", surface=True)
    assert sheet["design_capture"]["surface_grid_analysis"] == 1
    face, = sheet["design_record"]["nodes"]
    assert "exact_slopes" not in face and "exact_slopes" not in sheet["design_record"]
    assert sorted(sheet["design_capture"]["exact_slopes"], key=lambda item: item["path"]) == [
        dict(node=face["id"], path=f"control_points.1.{column}.2", parameter="H", numerator=2, denominator=3)
        for column in (0, 1)]
    sheet_payload = (preview / (sheet["source_sha256"] + ".json")).read_bytes()
    assert observed["sheet.step"] == hashlib.sha256(sheet_payload).hexdigest()
    blended = read("blended.step", surface=True)
    assert blended["design_capture"]["surface_grid_analysis"] == 1
    face, = blended["design_record"]["nodes"]
    for path in ("control_points.1.0.2", "control_points.1.1.2"):
        assert face["parameter_refs"][path] == ["H"]
        assert all(path not in face.get(key, {}) for key in (
            "direct_parameters", "parameter_scales", "parameter_affines", "parameter_combinations"))
    assert "detached.step" not in observed and "legacy.step" not in observed
    key = hashlib.sha256((workspace / "reuse.step").read_bytes()).hexdigest()
    payload = (preview / (key + ".json")).read_bytes()
    assert observed["reuse.step"] == hashlib.sha256(payload).hexdigest()
    reuse = json.loads(payload)
    assert reuse["design_capture"] == plate["design_capture"]
    first, other = [node for node in reuse["design_record"]["nodes"] if node["op"] == "cylinder"]
    assert first["parameter_scales"]["radius"]["parameter"] == "D"
    assert other["parameter_refs"]["radius"] == ["D"] and "radius" not in other.get("parameter_scales", {})
    assert plate["native_tree"]["version"] == 1
    assert stock["direct_parameters"] == {"height": "H"}
    assert drill["parameter_scales"] == {"radius": {"constant": 2, "op": "divide", "parameter": "D"}}
    assert drill["parameter_refs"] == {"radius": ["D"], "height": ["H"]}
    assert drill["parameter_affines"] == {"height": dict(parameter="H", scale=1, offset_mm=2)}
    assert "direct_parameters" not in drill
    assert part["role"] == "hole" and part["label"] == "bore"
    assert part["id_source"] == "name" and translated["id_source"] == "section"
    prism = read("prism.step")
    assert "native_tree" not in prism
    assert prism["design_record"]["nodes"][0]["frame"]["z_axis"] == [0, 1, 0]
    profile, _, extrusion = prism["design_record"]["nodes"]
    assert profile["direct_parameters"] == {"points.2.0": "D"}
    assert profile["parameter_scales"]["points.2.1"]["parameter"] == "H"
    assert extrusion["direct_parameters"] == {"z": "H"}
    angled = read("angled.step")["design_record"]["nodes"][-1]
    assert angled["parameter_refs"] == {"x": ["D"], "y": ["H"], "z": ["H"]}
    assert set(angled["parameter_scales"]) == {"x", "z"}
    assert angled["parameter_affines"] == {"y": dict(parameter="H", scale=1, offset_mm=2)}
    assert "direct_parameters" not in angled
    base, turned = read("returned.step")["design_record"]["nodes"]
    assert base["direct_parameters"] == {"width": "D"}
    assert turned["direct_parameters"] == {"angle": "H"}
    unchanged, = read("empty-cut.step")["design_record"]["nodes"]
    assert unchanged["direct_parameters"] == {"width": "D"}
    single, = read("single.step")["design_record"]["nodes"]
    assert single["parameter_scales"]["radius"] == dict(parameter="D", op="divide", constant=2)
    selected, = read("selected.step", untraced=[["D"]])["design_record"]["nodes"]
    assert selected["direct_parameters"] == {"depth": "H"}
    graph = read("graph.step", untraced=[["H"]])["design_record"]
    assert graph["engine"] == "GraphSession"
    assert graph["nodes"][0]["parameter_refs"]["height"] == ["H"]
    assert "parameter_affines" not in graph["nodes"][0]
    assert graph["nodes"][0]["direct_parameters"] == {"radius": "R"}
    edge, wire, face, column = read("column.step")["design_record"]["nodes"]
    assert edge["parameter_scales"]["radius"]["parameter"] == "D"
    assert column["parameter_refs"] == {"distance": ["H"]}
    assert column["parameter_affines"]["distance"]["offset_mm"] == 1
    assert "direct_parameters" not in column
    partial = read("pitch.step")
    assert "patterns" not in partial["design_capture"]
    pitch = partial["design_record"]["nodes"][-1]
    assert pitch["parameter_scales"] == {"vector.1": dict(parameter="D", op="multiply", constant=-2)}
    prior, copy = read("combined.step")["design_record"]["nodes"][-2:]
    assert prior["parameter_scales"] == pitch["parameter_scales"]
    assert copy["params"]["vector"] == [6, 0, -8]
    assert copy["parameter_refs"] == {"vector.0": ["D", "H"], "vector.2": ["D", "H"]}
    assert copy["parameter_combinations"]["vector.2"] == dict(offset_mm=-.8, terms=[
        dict(parameter="D", scale=-.8), dict(parameter="H", scale=-.4)])
    patterned = read("patterns.step")
    assert "patterns" not in patterned["design_record"]
    line, ring = patterned["design_capture"]["patterns"]
    assert line["spacing"] == {"mm": 6, "direct": "D"} and line["direction"] == [-3, 4, 0]
    assert ring["axis"] == [0, 0, -2] and ring["total_rotation_angle"] == 280
    members = {n["id"]: n for n in patterned["design_record"]["nodes"]}
    assert members[patterned["design_record"]["root"]]["inputs"][1:] == line["outputs"] + ring["outputs"]
    for call in (line, ring):
        assert len(call["outputs"]) == call["count"]
        assert all(members[k]["inputs"] == [call["seed"]] and members[k]["frame"] == call["frame"]
                   for k in call["outputs"])
    passage_capture = read("passages.step")
    assert "patterns" not in passage_capture["design_capture"]
    passages = passage_capture["design_record"]
    assert passages["version"] == 2 and passages["root"] == "name:carrier:make_cut_rsolid"
    assert next(p for p in passages["parameters"] if p["name"] == "D")["label"] == "Port diameter"
    blank, first_tool, first_cut, last_tool, last_cut = passages["nodes"]
    assert passage_capture["design_capture"]["heading_ids"] == [blank["id"]]
    assert blank["label"] == "annular carrier"
    assert first_cut["id"] == "auto::make_cut_rsolid:1"
    assert last_cut["inputs"] == [first_cut["id"], last_tool["id"]]
    assert all(n["label"] == "coolant passages" for n in passages["nodes"][1:])
    assert first_tool["parameter_refs"] == last_tool["parameter_refs"] == {"radius": ["D"], "height": ["H"]}
    assert read("spare.step")["design_record"]["nodes"][0]["label"] == "spare"
    base, *ports, cut = read("perforated.step")["design_record"]["nodes"]
    assert base["label"] == "blank plate" and len(ports) == 4
    assert all(n["label"] == "staggered ports" for n in [*ports, cut])
    assert cut["inputs"] == [base["id"], *(n["id"] for n in ports)]
    collector = read("collector.step")
    assert [n["label"] for n in collector["design_record"]["nodes"] if n["op"] == "cut"] == ["feed", "finish collector"]
    # Both nested cutter statements keep their hints, not their direct evidence.
    assert collector["design_capture"]["heading_ids"] == [collector["design_record"]["root"]]
    assert collector["design_capture"]["parameters"] == ["D", "H"]
    assert collector["native_tree"]["nodes"][-1]["label"] == "finish_collector"
    assert read("plain.step")["design_record"]["nodes"][0]["label"] == "plain"
    separate = read("separate.step")["design_record"]["nodes"]
    assert [n["label"] for n in separate if n["op"] == "make_cut_rsolid"] == ["feed", "return"]
    assert read("mixed.step")["design_record"]["nodes"][-1]["label"] == "mixed"
    _, same, reused = read("reused.step")["design_record"]["nodes"]
    assert reused["inputs"][1:] == [same["id"], same["id"]]
    assert same["label"] == reused["label"] == "feed"
    assert read("manifold.step")["design_record"]["nodes"][-1]["label"] == "finished manifold"
    assert read("detached.step", surface=True)["design_status"] == "failed"
    legacy = read("legacy.step")
    assert legacy["design_status"] == "unavailable" and legacy["native_tree"]["version"] == 1
    assert "design_capture" not in legacy
    print("Verified STEP readback, v1/v2 coexistence, local prism and graph export")

    (preview / "inputs.json").write_text(json.dumps({"declared": [], "parameters": []}), encoding="utf8")
    entry.write_text('''import cadflow as cad
with cad.Model() as m:
    plane = m.workplane(label="Mounting plane")
    wire = plane.polyline([(0, 0, 0), (8, 0, 0), (8, 4, 0), (0, 4, 0)], closed=True)
    body = plane.extrude(m.face(wire), (0, 0, 3))
    body.export_step("named.step")
    # ---- feature: Mounting plane ----
    plain = m.workplane()
    loop = plain.circle_profile(2)
    plain.extrude(m.face(loop), (0, 0, 5)).export_step("plain.step")
    # ---- feature: rib ----
    rib = m.box(8, 3, 7)
    # ---- feature: rib ----
    second = m.translate(rib, 11, 0, 0)
    second.export_step("ribs.step")
    # ---- feature: coolant transfer ----
    placed = m.translate(
        m.rotate(rib, 34, axis=(1, 1, 0)),
        3, 4, 7)
    placed.export_step("nested.step")
    # ---- feature: sensor ----
    a = m.box(23, 11, 5); b = m.box(33, 14, 7)
    a.export_step("one.step")
    b.export_step("two.step")
    # ---- feature: pivot ----
    pivot = m.rotate(a, 20 + 7, axis=(1, 2 - 1, 3));  # trailing separator, no second statement
    pivot.export_step("pivot.step")
    # ---- feature: spacer ----
    spacer = m.box(8, 9, 12); spacer.export_step("spacer.step")
    # ---- feature: setup ----
    span = 27
    prepared = m.box(span, 10, 6)
    prepared.export_step("setup.step")
    def make_insert():
        return m.cylinder(4, 11)
    # ---- feature: helper caption ----
    insert = make_insert()
    insert.export_step("helper.step")
with cad.GraphSession():
    # ---- feature: guide ----
    guide = cad.translate_shape(cad.make_cylinder_rsolid(3, 18), (2, 3, 4))
    cad.export_step(guide, "guide.step")
    # ---- feature: pair ----
    pair = (cad.make_box_rsolid(9, 13, 7), cad.make_box_rsolid(11, 17, 8))
    cad.export_step(pair[0], "pair.step")
''', encoding="utf8")
    subprocess.run([sys.executable, "-B", str(launcher), "--capture-receipt", str(receipt), str(entry)], cwd=workspace, check=True)
    named = read("named.step")
    wire, face, pad = named["design_record"]["nodes"]
    assert named["design_capture"] == dict(version=1, analysis=4, parameters=[], workplanes=[
        dict(id="plane:1", label="Mounting plane", features=[wire["id"], pad["id"]])])
    assert "design_capture" not in read("plain.step")
    ribs = read("ribs.step")
    first, second = ribs["design_record"]["nodes"]
    assert first["label"] == second["label"] == "rib" and first["id"] != second["id"]
    assert ribs["design_capture"] == dict(version=1, analysis=4, parameters=[], heading_ids=[first["id"], second["id"]])
    nested = read("nested.step")
    assert nested["design_capture"]["heading_ids"] == [first["id"]]
    assert [n["label"] for n in nested["design_record"]["nodes"][1:]] == ["coolant transfer"] * 2
    pivot = read("pivot.step")
    assert pivot["design_capture"]["heading_ids"] == [pivot["design_record"]["root"]]
    for file, label in [("one", "sensor"), ("two", "sensor"), ("spacer", "spacer"), ("setup", "setup"), ("helper", "helper caption"),
                        ("guide", "guide"), ("pair", "pair")]:
        row = read(file + ".step")
        assert "design_capture" not in row, file
        assert all(node["label"] == label for node in row["design_record"]["nodes"]), file
    assert json.loads(receipt.read_bytes()) == {
        name: hashlib.sha256((preview / (row["source_sha256"] + ".json")).read_bytes()).hexdigest()
        for name, row in (("named.step", named), ("ribs.step", ribs), ("nested.step", nested), ("pivot.step", pivot))}
    print("Verified plane-only receipt and unlabeled no-slider export")
