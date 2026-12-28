"""Exercise statement ownership through real script launches and STEP captures."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


launcher = Path(__file__).resolve().parents[1] / "resources/parametric/feature_preview.py"
source = '''import cadflow as cad
{radius}
with cad.Model() as m:
    body = m.box(42, 28, 9)
    # ---- feature: 第一安装通孔 ----
    body = m.cut(body, m.translate(m.cylinder(R, 15), 7, 8, -2))
    body.export_step("model.step")
    # ---- feature: Relief ----
    finished = m.cut(
        body,
        m.translate(m.cylinder(3, 14), 21, 16, -3))
    finished.export_step("finish.step")
    # ---- feature: Raised pad ----
    raised = m.union(body, m.translate(m.box(6, 8, 4), 16, 5, 8))
    raised.export_step("union.step")

    blank = m.box(44, 32, 10)
    def helper():
        return m.box(9, 12, 6)
    # ---- feature: 成对支座 ----
    pair = (m.box(13, 17, 8), helper())
    pair[0].export_step("helper_pair.step")
    # ---- feature: 垫块阵列 ----
    items = [m.box(16 + i, 11, 7) for i in [0]]
    items[0].export_step("singleton.step")
    # ---- feature: 调整安装角度 ----
    tilted = m.rotate(blank, 31, axis=(2, -1, 3), origin=(4, 6, 1))
    tilted.export_step("coordinates.step")
    # ---- feature: Separate results ----
    pair = m.cut(blank, m.cylinder(2, 14)), m.box(11, 8, 4)
    pair[0].export_step("siblings.step")
    # ---- feature: Separate statements ----
    a = m.cut(blank, m.cylinder(3, 14)); a.export_step("semicolon.step")
    def identity(shape):
        return shape
    # ---- feature: Helper return ----
    wrapped = identity(m.cut(blank, m.cylinder(4, 14)))
    wrapped.export_step("wrapper.step")
    def drill(stock):
        return m.cut(stock, m.cylinder(5, 14))
    # ---- feature: Helper body ----
    made = drill(blank)
    made.export_step("helper.step")
    # ---- feature: Multiple targets ----
    alias = other = m.cut(blank, m.cylinder(6, 14))
    alias.export_step("alias.step")
    # ---- feature: Method chain ----
    m.cut(blank, m.cylinder(7, 14)).export_step("chain.step")
    # ---- feature: New operands only ----
    fresh = m.cut(m.box(24, 20, 6), m.cylinder(3, 12))
    fresh.export_step("fresh.step")
    earlier = m.cylinder(2, 15)
    # ---- feature: Inline blank ----
    swapped = m.cut(m.box(26, 19, 7), earlier)
    swapped.export_step("swapped.step")
    # ---- feature: Pose ----
    placed = m.translate(m.rotate(blank, 27, (2, -3, 1)), 7, 4, 9)
    placed.export_step("pose.step")

# ---- feature: Stock check ----
def check(solid):
    assert solid.volume > 0

with cad.Model() as m:
    profile = [(0,0,0), (31,0,0), (31,13,0), (0,8,0)]
    raw = m.extrude(m.face(m.polyline(profile, closed=True)), 0, 0, 6)
    check(raw)
    # ---- feature: Shift to fixture ----
    mounted = m.translate(raw, 2, -3, 5)
    mounted.export_step("anonymous.step")

with cad.GraphSession():
    stock = cad.make_box_rsolid(44, 36, 10)
    # ---- feature: Side port ----
    port = cad.cut_rsolid(stock, cad.translate_shape(cad.make_cylinder_rsolid(R, 16), (-7, 4, -3)))
    cad.export_step(port, "graph.step")
    # ---- feature: Independent pair ----
    left, right = cad.cut_rsolid(stock, cad.make_cylinder_rsolid(3, 14)), cad.make_box_rsolid(8, 6, 4)
    cad.export_step(left, "unpack.step")
    # ---- feature: Multiple tools ----
    row = cad.cut_rsolid(stock, [cad.make_cylinder_rsolid(2, 14, (x, 3, -1)) for x in (-9, 9)])
    cad.export_step(row, "list.step")
    # ---- feature: Tool list ----
    tools = cad.cut_rsolid(stock, [cad.make_cylinder_rsolid(6, 14)])
    cad.export_step(tools, "tools.step")
    # ---- feature: Reused result ----
    echoed = cad.capture_result(value=cad.cut_rsolid(stock, cad.make_cylinder_rsolid(4, 14)))
    cad.export_step(echoed, "echo.step")
    # ---- feature: Repeated operand ----
    reused = cad.cut_rsolid(stock, (bit := cad.make_cylinder_rsolid(5, 14)), bit)
    cad.export_step(reused, "reuse.step")
    # ---- feature: Guide ----
    guide = cad.translate_shape(cad.make_cylinder_rsolid(3, 18), (2, 3, 4))
    cad.export_step(guide, "guide.step")
'''


class StatementHeadings(unittest.TestCase):
    def test_scripts(self):
        for mode in ("manual", "driver", "no_columns"):
            with TemporaryDirectory(dir=Path.cwd()) as temp:
                root = Path(temp)
                preview = root / ".cadflow-preview"
                preview.mkdir()
                declared = [dict(name="R", line=2, value=2)] if mode == "driver" else []
                (preview / "inputs.json").write_text(json.dumps(dict(declared=declared, parameters=[])))
                entry = root / "part.py"
                entry.write_text(source.format(radius="R = 2" if not declared else "R = 2  # ui: Radius"), encoding="utf8")
                receipt = root / "receipt.json"
                flags = ["-X", "no_debug_ranges"] if mode == "no_columns" else []
                subprocess.run([sys.executable, "-B", *flags, str(launcher), "--capture-receipt", str(receipt), str(entry)],
                               cwd=root, check=True)
                observed = json.loads(receipt.read_bytes())
                for name in ("helper_pair", "singleton", "coordinates", "model", "finish", "graph", "union",
                             "siblings", "semicolon", "wrapper", "helper", "anonymous",
                             "alias", "chain", "fresh", "swapped", "pose", "unpack", "list", "tools", "echo", "reuse", "guide"):
                    with self.subTest(mode=mode, export=name):
                        step = root / (name + ".step")
                        key = hashlib.sha256(step.read_bytes()).hexdigest()
                        payload = (preview / (key + ".json")).read_bytes()
                        record = json.loads(payload)
                        design = record["design_record"]
                        nodes = {n["id"]: n for n in design["nodes"]}
                        result = nodes[design["root"]]
                        capture = record.get("design_capture", {})
                        headings = capture.get("heading_ids", [])
                        for node in nodes.values():
                            if node["id_source"] != "auto":
                                self.assertTrue(node.get("label"), node["id"])
                        if name == "anonymous":
                            for node in design["nodes"][:2]:
                                self.assertEqual(node["id_source"], "auto")
                                self.assertNotIn("label", node)
                                self.assertNotIn(node["id"], headings)
                            self.assertEqual(result["label"], "Shift to fixture")
                            continue
                        if name == "coordinates":
                            self.assertEqual(result["label"], "调整安装角度")
                            self.assertEqual(headings, [result["id"]])
                            self.assertEqual(observed[step.name], hashlib.sha256(payload).hexdigest())
                            continue
                        if mode == "no_columns" or name not in ("model", "finish", "graph", "union"):
                            if name == "reuse":
                                self.assertEqual(result["inputs"][1:], [result["inputs"][1]] * 2)
                            self.assertEqual(headings, [])
                            continue
                        self.assertEqual(design["engine"], "GraphSession" if name == "graph" else "Model")
                        first = nodes[result["inputs"][0]] if name in ("finish", "union") else result
                        self.assertEqual(first["label"], "Side port" if name == "graph" else "第一安装通孔")
                        expected = [first["id"]]
                        if name in ("finish", "union"):
                            self.assertEqual(result["label"], "Relief" if name == "finish" else "Raised pad")
                            expected.append(result["id"])
                        self.assertEqual(headings, expected)
                        self.assertEqual(observed[step.name], hashlib.sha256(payload).hexdigest())
                        self.assertEqual(capture["parameters"], ["R"] if declared else [])
                        self.assertFalse(result["parameter_refs"])


if __name__ == "__main__":
    unittest.main()
