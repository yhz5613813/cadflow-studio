"""Exercise preview provenance across profile changes and interrupted tracing."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


launcher = Path(__file__).resolve().parents[1] / "resources/parametric/feature_preview.py"


class TraceInterruption(unittest.TestCase):
    def test_headings_without_sliders(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            preview = root / ".cadflow-preview"
            preview.mkdir()
            (preview / "inputs.json").write_text(json.dumps(dict(declared=[], parameters=[])))
            entry = root / "part.py"
            entry.write_text('''import cadflow as cad
import sys
with cad.GraphSession():
    sys.setprofile(None)
    # ---- feature: Stock plate ----
    blank = cad.make_box_rsolid(30, 18, 7)
    # ---- feature: Drill port ----
    result = cad.cut_rsolid(blank, cad.make_cylinder_rsolid(2, 11, (9, 9, -2)))
    cad.export_step(result, "plate.step")
''')
            receipt = root / "receipt.json"
            subprocess.run([sys.executable, "-B", str(launcher), "--capture-receipt", str(receipt), str(entry)],
                           cwd=root, check=True)
            key = hashlib.sha256((root / "plate.step").read_bytes()).hexdigest()
            raw = (preview / (key + ".json")).read_bytes()
            record = json.loads(raw)
            blank, tool, result = record["design_record"]["nodes"]
            self.assertEqual([blank["label"], tool["label"], result["label"]], ["Stock plate", "Drill port", "Drill port"])
            self.assertEqual(record["design_capture"]["parameters"], [])
            # Without instruction columns two producers share the same line.
            # Both keep their labels, but only the standalone blank is unambiguous.
            code = compile(entry.read_text(), str(entry), "exec")
            expected = [blank["id"]]
            if hasattr(code, "co_positions") and any(col is not None for _, _, col, _ in code.co_positions()):
                expected.append(result["id"])
            self.assertEqual(record["design_capture"]["heading_ids"], expected)
            self.assertEqual(json.loads(receipt.read_bytes()), {"plate.step": hashlib.sha256(raw).hexdigest()})

    def test_nested_exports(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            preview = root / ".cadflow-preview"
            preview.mkdir()
            (preview / "inputs.json").write_text(json.dumps(dict(declared=[dict(name="H", line=3, value=7)], parameters=[])))
            entry = root / "part.py"
            entry.write_text('''import cadflow as cad
import sys
H = 7
def make():
    def inner():
        return cad.make_box_rsolid(24, 15, H)
    return inner()

with cad.GraphSession():
    sys.setprofile(lambda *args: None)
    base = make()
    cad.export_step(base, "profile.step")
    sys.setprofile(None)
    cad.export_step(base, "clear.step")
    previous = sys.gettrace()
    sys.settrace(None)
    gap = cad.translate_shape(base, (H, 0, 0))
    cad.export_step(gap, "off.step")
    sys.settrace(previous)
    part = cad.translate_shape(gap, (0, H, 0))
    cad.export_step(part, "resumed.step")
''')
            receipt = root / "receipt.json"
            subprocess.run([sys.executable, "-B", str(launcher), "--capture-receipt", str(receipt), str(entry)],
                           cwd=root, check=True)
            observed = json.loads(receipt.read_bytes())
            for name in ("profile.step", "clear.step", "resumed.step"):
                key = hashlib.sha256((root / name).read_bytes()).hexdigest()
                raw = (preview / (key + ".json")).read_bytes()
                record = json.loads(raw)
                self.assertEqual(record["source_sha256"], key)
                nodes = record["design_record"]["nodes"]
                self.assertEqual(nodes[0]["parameter_refs"], {"depth": ["H"]})
                if name == "resumed.step":
                    self.assertEqual(len(nodes), 3)
                    self.assertEqual(nodes[1]["untraced_parameters"], ["H"])
                    self.assertEqual(nodes[2]["parameter_refs"], {"vector.1": ["H"]})
                    self.assertNotIn("design_capture", record)
                else:
                    self.assertEqual(record["design_capture"]["parameters"], ["H"])
                    self.assertEqual(observed[name], hashlib.sha256(raw).hexdigest())
            self.assertTrue((root / "off.step").stat().st_size)
            self.assertEqual(set(observed), {"profile.step", "clear.step"})


if __name__ == "__main__":
    unittest.main()
