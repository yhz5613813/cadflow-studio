"""Exercise the real preview launcher and its return-event trace with a small Model SDK."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


LAUNCHER = Path(__file__).resolve().parents[1] / "resources/parametric/feature_preview.py"
STEP = b"mock exported body"
KEY = hashlib.sha256(STEP).hexdigest()
FRONTEND = '''
from pathlib import Path
import time

now = 0
time.perf_counter = lambda: now
queries = []

class Shape:
    _design = None

    def __init__(self, solids=1, faces=6, volume=10):
        self.counts = dict(solids=solids, faces=faces)
        self.mass = volume

    @property
    def topology(self):
        queries.append("topology")
        return self.counts

    @property
    def volume(self):
        global now
        queries.append("volume")
        if self.mass == "unsupported":
            raise RuntimeError("volume not available")
        if self.mass == "slow":
            now += 0.21
            return 10
        return self.mass

    def export_step(self, path):
        Path(path).write_bytes(b"mock exported body")

    def export_stl(self, path):
        Path(path).write_bytes(b"preview")

class Model:
    def box(self, **metrics):
        return Shape(**metrics)

    def translate(self, shape, **metrics):
        return Shape(**metrics)

    def cut(self, body, tool, **metrics):
        return Shape(**metrics)

    def union(self, left, right, **metrics):
        return Shape(**metrics)

    def intersect(self, left, right, **metrics):
        return Shape(**metrics)

    def faces(self, shape):
        return []
'''


class FeatureObservations(unittest.TestCase):
    def launch(self, source, *, block_write=False):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sdk = root / "cadflow"
            sdk.mkdir()
            (sdk / "__init__.py").write_text("from .frontend import Model, Shape, queries")
            (sdk / "frontend.py").write_text(FRONTEND)
            entry = root / "part.py"
            entry.write_text("import cadflow as cad\nm = cad.Model()\na = m.box()\nt = m.box()\n"
                             + source + "\na.export_step('part.step')\nprint(*cad.queries)\n")
            folder = root / ".cadflow-preview"
            output = folder / f"{KEY}.observations.json"
            if block_write:
                output.mkdir(parents=True)
            result = subprocess.run([sys.executable, "-B", str(LAUNCHER), "--capture-receipt",
                                     str(root / "receipt.json"), str(entry)], cwd=root,
                                    capture_output=True, text=True, check=True)
            self.assertEqual((root / "part.step").read_bytes(), STEP)
            self.assertEqual(json.loads((root / "receipt.json").read_text()), {})
            record = json.loads((folder / f"{KEY}.json").read_text())
            self.assertEqual(set(record), {"source_sha256", "design_status"})
            self.assertTrue((folder / "index.json").exists(), result.stderr)
            self.frames = json.loads((folder / "index.json").read_text())["names"]
            self.queries = result.stdout.split()
            return json.loads(output.read_text()) if output.is_file() else None

    def test_full_chain_skips_tools_and_unused_results(self):
        report = self.launch("""
t = m.cut(t, m.box())
unused = m.union(a, t)
a = m.translate(a)
# --- feature: """ + "孔" * 110 + """ ---
a = m.cut(a, t)
a = m.union(a, t, solids=2, faces=12)
a = m.intersect(a, t, solids=1, faces=5)
a = m.translate(a, faces=5)
""")
        self.assertEqual(report["model"], "part.step")
        self.assertEqual(report["source_sha256"], KEY)
        self.assertEqual(report["scope"], "primary-chain")
        self.assertEqual((report["total"], report["compared"], report["finalSolids"]), (3, 3, 1))
        self.assertEqual((report["equalMetricCount"], report["solidCountChangeCount"]), (1, 2))
        self.assertNotIn("stopped", report)
        first, second, third = report["examples"]
        self.assertEqual(first, dict(step=3, operation="cut", label=("切除 · " + "孔" * 110)[:96],
                                     kind="equalMetrics", solidsBefore=1, solidsAfter=1,
                                     facesBefore=6, facesAfter=6, volume=10))
        self.assertEqual((second["step"], second["operation"], second["kind"]), (4, "union", "solidCountChanged"))
        self.assertEqual((third["step"], third["operation"], third["solidsBefore"], third["solidsAfter"]),
                         (5, "intersect", 2, 1))
        self.assertNotIn("volume", second)
        self.assertEqual(self.queries.count("volume"), 2)

    def test_legacy_heading_after_profile_change_without_inputs(self):
        self.launch("""
import sys
sys.setprofile(None)
# ---- feature: Drill port ----
a = m.cut(a, t)
""")
        self.assertEqual(self.frames, ["长方体", "切除 · Drill port"])

    def test_limits_and_reuse_before_sampling(self):
        report = self.launch("for i in range(35): a = m.cut(a, t)")
        self.assertEqual(len(self.frames), 24)
        self.assertEqual((report["total"], report["compared"], report["equalMetricCount"]), (35, 32, 32))
        self.assertEqual(report["stopped"], "operationLimit")
        self.assertEqual([e["step"] for e in report["examples"]], [2, 3, 4, 5])
        self.assertEqual(self.queries.count("volume"), 33)
        self.assertEqual(self.queries.count("topology"), len(set(range(33)) | {round(i * 35 / 23) for i in range(24)}))

    def test_exact_volume_and_topology_first(self):
        report = self.launch("a = m.cut(a, t, volume=9.999999999999998)\na = m.cut(a, t, faces=7, volume='unsupported')")
        self.assertEqual(report["compared"], 2)
        self.assertEqual(report["examples"], [])
        self.assertEqual(self.queries, ["topology", "topology", "volume", "volume", "topology"])

    def test_partial_results(self):
        for metrics, reason in [("faces=513", "faceLimit"), ("solids=0", "nonSolid"),
                                ("faces=0", "nonSolid"), ("volume='unsupported'", "measurementUnavailable"),
                                ("volume=float('nan')", "measurementUnavailable"), ("volume='slow'", "timeLimit")]:
            with self.subTest(metrics=metrics):
                report = self.launch(f"a = m.cut(a, t)\na = m.cut(a, t, {metrics})\na = m.cut(a, t)")
                self.assertEqual(report["stopped"], reason)
                self.assertEqual(report["total"], 3)
                expected = 2 if reason == "timeLimit" else 1
                self.assertEqual(report["compared"], expected)
                self.assertEqual(report["equalMetricCount"], expected)
                if reason in ("faceLimit", "nonSolid"):
                    self.assertEqual(self.queries.count("volume"), 2)
                if reason == "timeLimit":
                    self.assertNotIn("finalSolids", report)

    def test_final_topology_reused_at_limit_and_missing_counts_preserve_progress(self):
        report = self.launch("a = m.cut(a, t)\na = m.union(a, t, solids=2, faces=513)")
        self.assertEqual((report["compared"], report["stopped"], report["finalSolids"]), (1, "faceLimit", 2))
        self.assertEqual(self.queries.count("topology"), 3)
        report = self.launch("a = m.cut(a, t)\na = m.cut(a, t)\ndel a.counts['solids']")
        self.assertEqual((report["compared"], report["stopped"]), (1, "measurementUnavailable"))
        self.assertNotIn("finalSolids", report)

    def test_no_comparisons_or_write_failure_keeps_preview(self):
        self.assertIsNone(self.launch("a = m.translate(a)"))
        self.assertEqual(self.queries, ["topology", "topology"])
        self.assertIsNone(self.launch("a = m.cut(a, t, volume='unsupported')"))
        self.assertIsNone(self.launch("a = m.cut(m.box(faces=513), t)"))
        self.assertNotIn("volume", self.queries)
        self.assertIsNone(self.launch("a = m.cut(a, t)", block_write=True))


if __name__ == "__main__":
    unittest.main()
