"""Exercise the shared preview/notebook byte budget without a geometry runtime."""
from contextlib import redirect_stdout
import hashlib
import io
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "resources/parametric"))
import bridge

coverage = dict(version=1, analysis=4, parameters=["H"], heading_ids=["face"],
                stock={"node": "blank", "step": "payload"}, patterns=[{"node": "row"}],
                exact_slopes=[dict(node="face", path="points.1.0.2", parameter="H", numerator=2, denominator=3)])
record = dict(source_sha256="a" * 64, design_record=dict(version=2, nodes=[dict(id="face", label="曲面")]),
              design_capture=coverage, padding="")
limit = 64 * 1024 * 1024
size = len(json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode())
record["padding"] = "x" * (limit - size)
payload = bridge.capture_payload(record, allow_nan=False)
assert len(payload) == limit and "trim" not in record
assert json.loads(payload) == record
del payload

# Exercise the same boundary with a smaller notebook and account for trim itself.
record.update(notebook_sha256="b" * 64, padding="x" * (2 * 1024 * 1024))
expected = json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode()
assert bridge.capture_payload(record) == expected
with TemporaryDirectory() as folder:
    root = Path(folder)
    path, step, receipt = root / "part.build.json", root / "part.step", root / "receipt.json"
    for manifest in (dict(record, padding=""), record):
        output = io.StringIO()
        with redirect_stdout(output):
            bridge.write_build_record(path, step, manifest, receipt)
        data = path.read_bytes()
        assert json.loads(receipt.read_bytes()) == {step.name: hashlib.sha256(data).hexdigest()}
        if manifest["padding"]:
            assert data == expected and len(output.getvalue()) < 128
        else:
            assert data == json.dumps(manifest, ensure_ascii=False, indent=2).encode()
            assert output.getvalue() == "CASTUDIO_RESULT=" + json.dumps(manifest) + "\n"

    step.write_bytes(b"STEP")
    metadata = dict(source_sha256=hashlib.sha256(b"STEP").hexdigest(), notebook_sha256="b" * 64,
                    geometry_kind="solid", parameters={"H": 6}, cells=[{"key": "part"}])
    large = dict(metadata, design_record={"nodes": [{"label": "x" * 1024}]}, native_tree={"nodes": []},
                 design_capture=dict(parameters=["H"], heading_ids=["face"]))
    with patch.object(bridge, "MAX_CAPTURE_BYTES", 512), redirect_stdout(io.StringIO()):
        preview = bridge.capture_payload(dict(large, design_capture=large["design_capture"].copy()), allow_nan=False)
        assert len(preview) > 512 and json.loads(preview)["design_record"] == large["design_record"]
        bridge.write_build_record(path, step, large, receipt)
    assert path.stat().st_size <= 512 and json.loads(path.read_bytes()) == dict(metadata, design_status="too-large")
    assert step.read_bytes() == b"STEP" and json.loads(receipt.read_bytes()) == {}

with patch.object(bridge, "MAX_CAPTURE_BYTES", len(expected) - 1):
    payload = bridge.capture_payload(record)
assert len(payload) < len(expected) and json.loads(payload) == record
assert record["trim"] == "patterns" and "patterns" not in coverage
assert {"heading_ids", "stock", "exact_slopes"} <= coverage.keys()
