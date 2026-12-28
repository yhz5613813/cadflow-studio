"""Capture two independent STEP builds from the same parameterized source in a fresh directory."""
import hashlib
import json
import math
from pathlib import Path
import shutil
import subprocess
import sys

import cadflow as cad


launcher = Path(__file__).resolve().parents[1] / "resources/parametric/feature_preview.py"
root = Path(sys.argv[1]).resolve()
root.mkdir()
for name, thickness in (("input", 8), ("edit", 12)):
    work = root/name
    preview = work/".cadflow-preview"
    preview.mkdir(parents=True)
    (preview/"inputs.json").write_text(json.dumps({
        "declared": [dict(name="T", line=3, value=thickness, unit="mm")],
    }), encoding="utf8")
    entry = work/"model.py"
    entry.write_text(f'''import cadflow as cad
# ---- params ----
T = {thickness}
with cad.Model() as model:
    blank = model.box(137, 83, T)
    first = model.cylinder(6.5, T + 2)
    second = model.cylinder(9, T + 2)
    intermediate = model.cut(blank, model.translate(first, 22, 19, -1))
    result = model.cut(intermediate, model.translate(second, 101, 55, -1))
    result.export_step("plate.step")
''', encoding="utf8")
    subprocess.run([sys.executable, "-B", str(launcher), str(entry)], cwd=work, check=True, stdout=subprocess.DEVNULL)
    step = work/"plate.step"
    digest = hashlib.sha256(step.read_bytes()).hexdigest()
    captured = preview/(digest+".json")
    record = json.loads(captured.read_text(encoding="utf8"))
    assert record["source_sha256"] == digest
    design = record["design_record"]
    assert design["parameters"] == [dict(name="T", value=thickness, unit="mm")]
    assert design["nodes"][0]["direct_parameters"] == {"height": "T"}
    tools = [node for node in design["nodes"] if node["op"] == "cylinder"]
    assert len(tools) == 2
    for node in tools:
        assert node["params"]["height"] == thickness+2
        assert node["parameter_affines"] == {"height": dict(parameter="T", scale=1, offset_mm=2)}
    with cad.Model() as model:
        body = model.import_step(str(step))
        assert body.validate().ok and body.topology["solids"] == 1
        assert all(abs(x-y) < 1e-5 for x, y in zip(body.bbox, (0, 0, 0, 137, 83, thickness)))
        assert math.isclose(body.volume, (137*83-math.pi*(6.5**2+9**2))*thickness, rel_tol=1e-9)
        print(name, thickness, body.volume)
    shutil.copyfile(step, root/(name+".step"))
    shutil.copyfile(captured, root/(name+".build.json"))
