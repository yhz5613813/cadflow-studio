"""Run the preview launcher against isolated, return-event-compatible graph fixtures."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


LAUNCHER = Path(__file__).resolve().parents[1] / "resources/parametric/feature_preview.py"
CORE = """
import time
now = 0
time.perf_counter = lambda: now

class Solid:
    def __init__(self, faces=6):
        self.wrapped = object()
        self.runtime = {}
        self.faces = faces
        self.delay = 0
    def _get_runtime(self, name):
        return self.runtime.get(name)
    def get_children(self):
        global now
        now += self.delay
        return range(self.faces)
    def get_volume(self):
        raise AssertionError("unexpected volume query")
"""
GRAPH = """
from types import SimpleNamespace

class Node:
    output_count = 1
    def __init__(self, op, inputs):
        self.op = op
        self.node_id = str(id(self))
        self.inputs = inputs
        self.params = {}

nodes = {}
session = SimpleNamespace(graph=SimpleNamespace(get_node=nodes.get))

def record_operation_if_active(op, input_shapes, outputs):
    session = globals()["session"]
    input_list = list(input_shapes)
    output_list = [outputs]
    node = Node(op, [item._get_runtime("graph.node") for item in input_list])
    nodes[node.node_id] = node
    outputs.runtime.update({"graph.node": node, "graph.output_slot": 0})
    return node
"""
OPERATIONS = """
from pathlib import Path
from .core import Solid
from ..workflow.graph import record_operation_if_active

def build(op="make_box_rsolid", *inputs, same=False, faces=6):
    output = inputs[0] if same else Solid(faces)
    record_operation_if_active(op, inputs, output)
    return output

def export_step(shapes, filename):
    Path(filename).write_bytes(filename.encode())
"""


class GraphObservations(unittest.TestCase):
    def launch(self, script, declared=False):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sdk = root / "cadflow"
            geometry = sdk / "_engine/geometry"
            workflow = sdk / "_engine/workflow"
            geometry.mkdir(parents=True)
            workflow.mkdir()
            (geometry / "core.py").write_text(CORE)
            (workflow / "graph.py").write_text(GRAPH)
            (geometry / "operations.py").write_text(OPERATIONS)
            (sdk / "__init__.py").write_text("from ._engine.geometry.operations import build, export_step\nclass Shape: pass\n")
            folder = root / ".cadflow-preview"
            folder.mkdir()
            params = [dict(name="D", value=5, line=2)] if declared else []
            (folder / "inputs.json").write_text(json.dumps(dict(declared=params, parameters=[])))
            entry = root / "part.py"
            entry.write_text("""from cadflow import build, export_step
D = 5
base, tool = build(), build()
cut, union, common = "make_cut_rsolid", "make_union_rsolid", "make_intersect_rsolid"
""" + script)
            receipt = root / "receipt.json"
            result = subprocess.run([sys.executable, "-B", str(LAUNCHER), "--capture-receipt", str(receipt), str(entry)],
                                    cwd=root, capture_output=True, text=True, check=True)
            self.assertEqual(result.stderr, "")
            self.assertEqual(json.loads(receipt.read_text()), {})
            reports = {}
            for file in folder.glob("*.observations.json"):
                data = json.loads(file.read_text())
                self.assertNotIn("equalMetricCount", data)
                self.assertNotIn("solidCountChangeCount", data)
                key = hashlib.sha256((root / data["model"]).read_bytes()).hexdigest()
                self.assertEqual(file.name, key + ".observations.json")
                self.assertEqual(data["source_sha256"], key)
                self.assertEqual(json.loads((folder / (key + ".json")).read_text()),
                                 dict(source_sha256=key, design_status="unavailable"))
                reports[data["model"]] = data
            return reports

    def test_declared_fork_identity_and_export_root(self):
        reports = self.launch("""
import gc, weakref
first = build(union, base, tool, faces=9)
fork = build(common, first, tool, faces=9)
discarded = build(cut, first, tool)
build(cut, discarded, tool, same=True)
miss = build(cut, first, tool, same=True)
assert miss is first
finished = build("make_fillet_rsolid", miss)
placed = build("make_rotate_rshape", finished)
ref = weakref.ref(first)
del first, miss, finished
gc.collect()
assert ref() is None
export_step(placed, "part.step")
export_step(fork, "fork.stp")
""", declared=True)
        part, fork = reports["part.step"], reports["fork.stp"]
        self.assertEqual((part["source"], part["scope"], part["finalSolids"]), ("GraphSession", "primary-chain", 1))
        self.assertEqual((part["compared"], part["total"], part["sameOperandCount"]), (2, 2, 1))
        self.assertEqual(part["examples"], [dict(step=3, operation="cut", label="切除", kind="sameOperand",
                                                solidsBefore=1, solidsAfter=1, facesBefore=9, facesAfter=9)])
        self.assertEqual((fork["total"], fork["sameOperandCount"], fork["examples"]), (2, 0, []))

    def test_nested_graph_calls_in_unmarked_script(self):
        reports = self.launch("""
def apply_tools(stock, tools):
    for bit in tools:
        stock = build(cut, stock, bit, same=True)
    return stock

def export(stock):
    export_step(stock, "nested.step")

export(apply_tools(base, (build() for _ in range(3))))
""")
        part = reports["nested.step"]
        self.assertEqual((part["total"], part["compared"], part["sameOperandCount"]), (3, 3, 3))
        self.assertEqual([item["step"] for item in part["examples"]], [2, 3, 4])

    def test_unsupported_and_ambiguous_roots(self):
        self.assertEqual(self.launch("""
export_step(base, "base.step")
body = build(cut, base, tool, same=True)
export_step([body, tool], "list.step")
export_step(build("unknown", body), "unknown.step")
body.runtime["graph.output_slot"] = 1
export_step(body, "slot.step")
body.runtime["graph.output_slot"] = 0
body.wrapped = object()
export_step(body, "changed.step")
other = build()
other.runtime["graph.node"].output_count = 2
export_step(build(cut, other, tool), "pattern.step")
wrong = build()
wrong.runtime["graph.output_slot"] = 1
export_step(build(cut, wrong, tool, same=True), "reattached.step")
"""), {})

    def test_chain_limit_and_time_shared_across_exports(self):
        reports = self.launch("""
for i in range(35):
    base = build(cut, base, tool, same=True)
export_step(base, "long.step")
blank = build(cut, build(), tool, faces=513)
export_step(blank, "large.step")
fresh = build(cut, build(), tool, same=True)
fresh.delay = 0.21
export_step(build(union, fresh, tool), "partial.step")
export_step(build(cut, build(), tool), "late.step")
""")
        self.assertEqual(set(reports), {"long.step", "partial.step"})
        long = reports["long.step"]
        self.assertEqual((long["total"], long["compared"], long["sameOperandCount"]), (35, 32, 32))
        self.assertEqual((long["stopped"], len(long["examples"])), ("operationLimit", 4))
        partial = reports["partial.step"]
        self.assertEqual((partial["total"], partial["compared"], partial["stopped"]), (2, 1, "timeLimit"))


if __name__ == "__main__":
    unittest.main()
