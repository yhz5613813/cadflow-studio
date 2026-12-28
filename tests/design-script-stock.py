"""Exercise unparameterized script receipts with real solids and no notebook runner."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

resources = Path(__file__).resolve().parents[1] / "resources/parametric"
sys.path.insert(0, str(resources))
from bridge import capture_payload

empty = dict(declared=[], parameters=[])
expected = dict(version=1, analysis=4, parameters=[])
limit = 2 * 1024 * 1024
for metadata in ({}, {"heading_ids": ["cut"]}, {"workplanes": [{"id": "plane:1"}]}):
    record = {"design_capture": dict(expected, **metadata), "padding": ""}
    record["padding"] = "x" * (limit - len(json.dumps(record, separators=(",", ":")).encode()))
    record["design_capture"]["stock"] = {"node": "blank", "step": "payload"}
    with patch("bridge.MAX_CAPTURE_BYTES", limit):
        payload = capture_payload(record)
    assert len(payload) <= limit
    bounded = json.loads(payload)
    assert bounded.get("design_capture") == (dict(expected, **metadata) if metadata else None)


def launch(root, source, inputs=empty, *, sidecar=False):
    preview = root / ".cadflow-preview"
    preview.mkdir()
    (preview / "inputs.json").write_text(json.dumps(inputs))
    entry = root / "part.py"
    entry.write_text(source, encoding="utf8")
    if sidecar:
        entry.with_suffix(".parameters.json").write_text('{"parameters":[]}')
    receipt = root / "receipt.json"
    env = os.environ.copy()
    if (root / "sitecustomize.py").exists():
        env["PYTHONPATH"] = os.pathsep.join([str(root), env.get("PYTHONPATH", "")])
    subprocess.run([sys.executable, "-B", str(resources / "feature_preview.py"), "--capture-receipt",
                    str(receipt), str(entry)], cwd=root, env=env, check=True)
    observed = json.loads(receipt.read_bytes())
    records = {}
    for path in root.glob("*.step"):
        key = hashlib.sha256(path.read_bytes()).hexdigest()
        payload = (preview / (key + ".json")).read_bytes()
        record = json.loads(payload)
        assert record["source_sha256"] == key
        if "design_capture" in record:
            assert observed[path.name] == hashlib.sha256(payload).hexdigest()
        else:
            assert path.name not in observed
        records[path.stem] = record
    return records


model = '''import cadflow as cad
with cad.Model() as m:
    block = m.box(40, 25, 9)
    blank = m.fillet(block, 1)
    bit = m.translate(m.cylinder(2, 15), 12, 11, -3)
    first = m.cut(blank, bit)
    recess = m.translate(m.cylinder(4, 6), 12, 11, 6)
    m.rotate(m.cut(first, recess), 27, (1, -2, 3)).export_step("model.step")
'''
with TemporaryDirectory() as folder:
    root = Path(folder)
    records = launch(root, model + '''
    m.cut(block, bit).export_step("primitive.step")
    m.cut(m.fillet(m.cut(block, bit), 0.5), m.translate(bit, 13, 0, 0)).export_step("shared.step")
    with cad.Model() as other:
        foreign = other.box(21, 13, 7)
        object.__setattr__(foreign, "_design", first._design)
        foreign.export_step("foreign.step")
    switched = m.cut(blank, m.translate(bit, 3, 0, 0))
    object.__setattr__(blank, "_handle", block._handle)
    switched.export_step("switched.step")
with cad.GraphSession():
    def make_branch():
        base = cad.make_box_rsolid(42, 33, 11)
        land = cad.make_box_rsolid(19, 22, 5, (2, 1, 10))
        shifted = cad.translate_shape(cad.union_rsolid(base, land), (2, 3, 1))
        return cad.cut_rsolid(shifted, cad.make_cylinder_rsolid(2, 27, (3, 4, -3)))
    drilled = make_branch()
    import gc
    gc.collect()
    # ---- feature: Bearing seat ----
    seat = cad.make_cylinder_rsolid(4, 7, (3, 4, 12))
    part = cad.cut_rsolid(drilled, seat)
    cad.export_step(cad.rotate_shape(part, 29, (3, 1, -2)), "graph.step")
    cad.export_step(cad.translate_shape(drilled, (-6, 1, 3)), "fork.step")
''')
    import cadflow as cad
    for name, op in (("model", "fillet"), ("graph", "make_union_rsolid"), ("fork", "make_union_rsolid")):
        record = records[name]
        capture = record["design_capture"]
        assert {k: v for k, v in capture.items() if k not in ("stock", "heading_ids")} == expected
        design = record["design_record"]
        assert not design["parameters"] and not any(n["parameter_refs"] for n in design["nodes"])
        stock = capture["stock"]
        assert stock["node"] == next(n["id"] for n in design["nodes"] if n["op"] == op)
        restored = root / (name + "-stock.step")
        restored.write_bytes(base64.b64decode(stock["step"], validate=True))
        with cad.Model() as m:
            assert m.import_step(str(restored)).volume > m.import_step(str(root / (name + ".step"))).volume
    assert records["graph"]["design_capture"]["heading_ids"]
    for name in ("primitive", "shared", "foreign", "switched"):
        assert "design_capture" not in records[name]

manual_prism = '''import cadflow as cad
with cad.GraphSession():
    lower = cad.make_rectangle_rwire(48, 34)
    upper = cad.make_rectangle_rwire(40, 28, (0, 0, 16))
    base = cad.loft_rsolid([lower, upper], ruled=True)
    slot = cad.make_box_rsolid(6, 8, 22, (-9, 0, -2))
    opening = cad.cut_rsolid(base, slot)
    cad.export_step(opening, "slot.step")
'''
with TemporaryDirectory() as folder:
    result = launch(Path(folder), manual_prism + '''
    bit = cad.make_cylinder_rsolid(2, 22, (9, 0, -2))
    drilled = cad.cut_rsolid(opening, bit)
    cad.export_step(drilled, "drilled.step")
    boss = cad.translate_shape(cad.make_cylinder_rsolid(3, 6), (-8, 0, 15))
    raised = cad.union_rsolid(base, boss)
    cad.export_step(raised, "raised.step")
    cad.export_step(cad.union_rsolid(cad.cut_rsolid(base, bit), boss), "mixed.step")
    cad.export_step(cad.cut_rsolid(raised, bit), "bored.step")
    joined = cad.union_rsolid(base, cad.make_sphere_rsolid(6, (10,0,15)))
    moved = cad.translate_shape(joined, (3, 0, 0))
    cad.export_step(cad.cut_rsolid(moved, slot), "complex.step")
    symbolic = cad.make_box_rsolid(cad.var("Slot", 6), 8, 22, (-9, 0, -2))
    cad.export_step(cad.cut_rsolid(base, symbolic), "symbolic.step")
''')
    for name, field, op in (("slot", "prism_stock", "make_loft_rsolid"),
                            ("raised", "prism_stock", "make_loft_rsolid"),
                            ("mixed", "prism_stock", "make_loft_rsolid"),
                            ("bored", "stock", "make_union_rsolid"),
                            ("drilled", "stock", "make_cut_rsolid"),
                            ("complex", "prism_stock", "make_union_rsolid")):
        capture = result[name]["design_capture"]
        assert set(capture) == {*expected, field}
        assert capture[field]["node"] == next(n["id"] for n in result[name]["design_record"]["nodes"] if n["op"] == op)
    assert "prism_stock" not in result["symbolic"].get("design_capture", {})
with TemporaryDirectory() as folder:
    sidecar = launch(Path(folder), manual_prism, sidecar=True)
    assert "prism_stock" not in sidecar["slot"].get("design_capture", {})

for prefix, inputs, sidecar in (
    ("enabled = True  # ui: toggle()\n", empty, False),
    ("# ---- params ----\nenabled = False\n", empty, False),
    ("", empty, True),
    ("", {"declared": []}, False),
    ("", dict(empty, parameters=[dict(name="R", value=2)]), False),
    ("import cadflow\ncadflow.design.CAPTURE_ANALYSIS_REVISION = 3\n", empty, False),
):
    with TemporaryDirectory() as folder:
        if "CAPTURE_ANALYSIS_REVISION" in prefix:
            # The launcher takes its SDK snapshot before entering the script.
            (Path(folder) / "sitecustomize.py").write_text(prefix)
            prefix = "import sys\nassert 'sitecustomize' in sys.modules\n"
        result = launch(Path(folder), prefix + model, inputs, sidecar=sidecar)
        assert "stock" not in result["model"].get("design_capture", {})
