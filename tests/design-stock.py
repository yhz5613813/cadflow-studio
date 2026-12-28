"""Check the launcher against real Model solids in a private workspace."""
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

import cadflow as cad

resources = Path(__file__).resolve().parents[1] / "resources/parametric"
sys.path.insert(0, str(resources))
from bridge import capture_payload, design_capture, graph_stock_operand, stock_operand

with TemporaryDirectory() as folder:
    root = Path(folder)
    preview = root / ".cadflow-preview"
    preview.mkdir()
    (preview / "inputs.json").write_text(json.dumps({"declared": [{"name": "R", "value": 2, "line": 2}]}))
    entry = root / "part.py"
    entry.write_text('''import cadflow as cad
R = 2
with open("ran", "x") as f:
    f.write("once")
with cad.Model() as m:
    block = m.box(40, 25, 9)
    stock = m.fillet(block, 1)
    stock.export_step("before.step")
    placed = m.translate(stock, 6, 3, 0)
    drill = m.cylinder(R, 14)
    first = m.cut(placed, m.translate(drill, 14, 12, -2))
    moved = m.translate(first, 1, 2, 0)
    part = m.cut(moved, m.translate(drill, 33, 16, -2))
    m.rotate(part, 31, (1, 2, 3)).export_step("after.step")
    m.scale(part, 1.2).export_step("scaled.step")
    m.cut(block, m.translate(drill, 15, 10, -2)).export_step("simple.step")
import sys
sys.exit(0)
''', encoding="utf8")
    receipt = root / "receipt.json"
    subprocess.run([sys.executable, "-B", str(resources / "feature_preview.py"), "--capture-receipt",
                    str(receipt), str(entry)], cwd=root, check=True)
    observed = json.loads(receipt.read_bytes())

    def read(name):
        key = hashlib.sha256((root / name).read_bytes()).hexdigest()
        payload = (preview / (key + ".json")).read_bytes()
        assert hashlib.sha256(payload).hexdigest() == observed[name]
        return json.loads(payload)

    record = read("after.step")
    capture = record["design_capture"]
    stock = capture["stock"]
    expected = {"version": 1, "analysis": 4, "parameters": ["R"], "control_analysis": 2}
    assert capture == dict(expected, stock=stock)
    assert set(stock) == {"node", "step"}
    assert stock["node"] == next(n["id"] for n in record["design_record"]["nodes"] if n["op"] == "fillet")
    for name in ("before.step", "scaled.step", "simple.step"):
        assert read(name)["design_capture"] == expected
    restored = root / "restored.step"
    restored.write_bytes(base64.b64decode(stock["step"], validate=True))
    with cad.Model() as m:
        original = m.import_step(str(root / "before.step"))
        recovered = m.import_step(str(restored))
        final = m.import_step(str(root / "after.step"))
        assert recovered.validate().ok and recovered.bbox == original.bbox
        assert recovered.volume == original.volume > final.volume
        block = m.box(30, 20, 7)
        fillet = m.fillet(block, 1)
        tool = m.cylinder(2, 10)
        body = m.cut(fillet, tool)
        design = cad.design_record(body)
        refs = [(s, {}) for s in (block, fillet, tool, body)]
        assert stock_operand(refs, body, design)[1] is fillet
        assert stock_operand(refs[2:], body, design) is None
        evidence = cad.design._CaptureReferences({"R"}, entry)
        assert evidence.control_analysis_revision == 2
        evidence.extend(refs)
        params = [{"name": "R", "value": 2}]
        design["parameters"] = params
        assert design_capture(evidence, body, {"R"}, params, design) == expected
        assert design_capture(evidence, body, {"R"}, [], design) is None
        assert design_capture(evidence, original, {"R"}, params, design) is None
        del evidence.control_analysis_revision
        evidence.operand_selection_revision = 1
        legacy = design_capture(evidence, body, {"R"}, params, design, cad.NativeSession.export_step)
        assert "stock" in legacy and "stock_operand_analysis" not in legacy and "control_analysis" not in legacy
        for revision in (None, 1, 3, True, 2.0, "2"):
            evidence.control_analysis_revision = revision
            assert design_capture(evidence, body, {"R"}, params, design) == {
                "version": 1, "analysis": 4, "parameters": ["R"]}
        evidence.control_analysis_revision = 2
        def oversize(session, handle, path):
            assert session is fillet._session and handle is fillet._handle
            Path(path).write_bytes(b"x" * (8 * 1024 * 1024 + 1))
        truncated = design_capture(evidence, body, {"R"}, params, design, oversize)
        assert json.loads(capture_payload(dict(design_capture=truncated))) == dict(design_capture=expected, trim="stock")
        def unavailable(session, handle, path):
            raise ImportError("optional stock exporter unavailable")
        assert design_capture(evidence, body, {"R"}, params, design, unavailable) == expected
        for revision in (None, 0, 1, 2, 3, 5, True, 4.0, "4"):
            evidence.analysis_revision = revision
            assert design_capture(evidence, body, {"R"}, params, design) is None
        design["nodes"][-1]["inputs"].reverse()
        assert stock_operand(refs, body, design) is None
    heading_only = {"design_record": record["design_record"], "padding": ""}
    limit = 2 * 1024 * 1024
    compact = json.JSONEncoder(separators=(",", ":")).encode
    heading_only["padding"] = "x" * (limit - len(compact(heading_only).encode()))
    original = compact(heading_only).encode()
    heading_only["design_capture"] = dict(version=1, analysis=4, parameters=[], heading_ids=[stock["node"]])
    with patch("bridge.MAX_CAPTURE_BYTES", limit):
        assert capture_payload(heading_only) == original and "design_capture" not in heading_only
    record["padding"] = ""
    # At the limit the receipt for dropping headings must fit alongside stock.
    record["padding"] = "x" * (limit - len(compact(dict(record, trim="heading_ids")).encode()))
    capture["heading_ids"] = [stock["node"]]
    with patch("bridge.MAX_CAPTURE_BYTES", limit):
        payload = capture_payload(record)
    assert len(payload) == limit and json.loads(payload)["design_capture"]["stock"] == stock
    assert record.pop("trim") == "heading_ids"
    assert capture["control_analysis"] == 2
    assert "heading_ids" not in capture
    capture["heading_ids"] = [stock["node"]]
    record["padding"] += "x"
    with patch("bridge.MAX_CAPTURE_BYTES", limit):
        bounded = json.loads(capture_payload(record))
    assert bounded["trim"] == "heading_ids,stock"
    assert bounded["design_record"] == record["design_record"]
    assert bounded["design_capture"] == expected

with cad.GraphSession():
    base = cad.make_box_rsolid(86, 44, 12)
    pad = cad.make_box_rsolid(38, 24, 9, (4, 2, 11))
    shoulder = cad.union_rsolid(base, pad)
    notch = cad.make_box_rsolid(11, 14, 20, (0, 18, -3))
    pilot = cad.make_cylinder_rsolid(3, 18, (5, -11, -2))
    left = cad.make_cylinder_rsolid(4, 40, (-26, 3, -8))
    right = cad.make_cylinder_rsolid(3.5, 40, (24, -3, -8))
    mixed = cad.cut_rsolid(base, notch, pilot)
    for blank in (shoulder, mixed, cad.cut_rsolid(base, notch)):
        first = cad.cut_rsolid(blank, right, left)
        placed = cad.translate_shape(first, (0, 0, 1))
        last = cad.cut_rsolid(placed, cad.mirror_shape(left, (0, -5, 0), (0, 1, 0)))
        final = cad.rotate_shape(last, 33, (2, 3, -1), (7, 3, 9))
        record = cad.design_record(final, names={"blank": blank, "first": first})
        refs = [(first, {}), (blank, {}), (blank, {})]
        key, shape = graph_stock_operand(refs, final, record)
        assert shape is blank and key == next(n["id"] for n in record["nodes"] if n.get("label") == "blank")
        assert graph_stock_operand(refs[:1], final, record) is None
        cut = next(n for n in record["nodes"] if n.get("label") == "first")
        cut["inputs"][1:] = reversed(cut["inputs"][1:])
        assert graph_stock_operand(refs, final, record) is None

    shared = cad.cut_rsolid(mixed, cad.translate_shape(pilot, (19, 0, 0)))
    for result in (mixed, shared, cad.cut_rsolid(base, right, left)):
        assert graph_stock_operand([(mixed, {}), (base, {})], result, cad.design_record(result)) is None

# Only a direct enumeration on the exact stock may discharge the internal selectors.
with TemporaryDirectory() as folder:
    root = Path(folder)
    preview = root / ".cadflow-preview"
    preview.mkdir()
    (preview / "inputs.json").write_text(json.dumps({"declared": [{"name": "D", "value": 8, "line": 2}]}))
    entry = root / "edges.py"
    entry.write_text('''import cadflow as cad
D = 8
def choose(edges):
    return edges if D < 10 else edges[:1]
with cad.GraphSession():
    bit = cad.make_cylinder_rsolid(D/2, 35, (0, 0, -6))
    block = cad.make_box_rsolid(62, 31, 11)
    rounded = cad.fillet_rsolid(block, block.get_edges(), 1.3)
    cad.export_step(cad.cut_rsolid(rounded, bit), "direct.step")
    pad = cad.make_box_rsolid(54, 28, 13)
    bevel = cad.chamfer_rsolid(pad, pad.get_edges(), D/8)
    cad.export_step(cad.cut_rsolid(bevel, bit), "bevel.step")
    plate = cad.make_box_rsolid(59, 35, 12)
    conditional = cad.fillet_rsolid(plate, plate.get_edges() if D < 10 else plate.get_edges()[:1], 1.5)
    cad.export_step(cad.cut_rsolid(conditional, bit), "conditional.step")
    other = cad.make_box_rsolid(70, 29, 14)
    indirect = cad.fillet_rsolid(other, choose(other.get_edges()), 1.6)
    cad.export_step(cad.cut_rsolid(indirect, bit), "helper.step")
    last = cad.make_box_rsolid(73, 27, 15)
    alias = last
    aliased = cad.fillet_rsolid(last, alias.get_edges(), 1.1)
    cad.export_step(cad.cut_rsolid(aliased, bit), "alias.step")
''', encoding="utf8")
    receipt = root / "receipt.json"
    subprocess.run([sys.executable, "-B", str(resources / "feature_preview.py"), "--capture-receipt",
                    str(receipt), str(entry)], cwd=root, check=True)
    observed = json.loads(receipt.read_bytes())
    for case in ("direct", "bevel", "conditional", "helper", "alias"):
        key = hashlib.sha256((root / (case + ".step")).read_bytes()).hexdigest()
        payload = (preview / (key + ".json")).read_bytes()
        assert hashlib.sha256(payload).hexdigest() == observed[case + ".step"]
        record = json.loads(payload)
        capture = record["design_capture"]
        assert capture["analysis"] == 4 and capture["control_analysis"] == 2
        assert "stock_operand_analysis" not in capture
        nodes = record["design_record"]["nodes"]
        finish = next(n for n in nodes if n["id"] == capture["stock"]["node"])
        selectors = [n for n in nodes if n["op"] == "make_select_redge"]
        assert selectors and [n["id"] for n in selectors] == finish["inputs"][1:]
        assert next(n for n in nodes if n["op"] == "make_cylinder_rsolid")["parameter_refs"]["radius"] == ["D"]
        if case in ("direct", "bevel"):
            # The same source contains a D-dependent branch. Keep its global control evidence.
            assert nodes[-1]["untraced_parameters"] == ["D"]
            assert not any(n.get("untraced_parameters") for n in nodes[:-1]), case
            if case == "bevel":
                assert finish["parameter_refs"]["distance"] == ["D"]
        else:
            assert all(n.get("untraced_parameters") == ["D"] for n in selectors), case
