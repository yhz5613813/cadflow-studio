"""Exercise actual script capture, including PEP 709 inlined comprehensions."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


launcher = Path(__file__).resolve().parents[1] / "resources/parametric/feature_preview.py"
with TemporaryDirectory(dir=Path.cwd()) as temp:
    workspace = Path(temp)
    preview = workspace / ".cadflow-preview"
    preview.mkdir()
    values = dict(L=80, T=8, R=3, P=12)
    (preview / "inputs.json").write_text(json.dumps({
        "declared": [dict(name=k, value=v) for k, v in values.items()],
        "parameters": [dict(name="sidecar", value=8)],
    }), encoding="utf8")
    (workspace / "tools_local.py").write_text('''def drill(m, r, h, x):
    return m.translate(m.cylinder(r, h), x, 15, -1)
''', encoding="utf8")
    entry = workspace / "model.py"
    entry.write_text('''import cadflow as cad
from tools_local import drill
import math
from math import pi
from functools import partial
L, T, R, P = 80, 8, 3, 12
def set_depth():
    global current_depth
    current_depth = T+3
def factory(h):
    return lambda: m.cylinder(R, h)
class Settings:
    pass
def build(l, w, t):
    return m.box(l, w, t)
def off():
    return globals()["P"]
def populate(hs):
    hs.append(T+7)
def update():
    coords.append(L-15)
    settings["h"] = T+8
def nested():
    h = 2
    def change():
        nonlocal h
        h = T+9
    change()
    return m.cylinder(R, h)
with cad.Model() as m:
    holes = [m.translate(m.cylinder(R, T+2), x, 9, -1) for x in (10, L-10)]
    holes[1].export_step("comp.step")
    drill(m, R, T+2, L/2).export_step("external.step")
    for x0 in (10, 20):
        placed = m.translate(m.cylinder(R, T+2), x0, 17, -1)
    placed.export_step("fixed.step")
    set_depth()
    m.cylinder(R, current_depth).export_step("global.step")
    factory(T+4)().export_step("closure.step")
    cfg = Settings()
    cfg.h = T+5
    m.cylinder(R, cfg.h).export_step("attr.step")
    fn = lambda h: m.cylinder(R, h)
    fn(T+6).export_step("lambda.step")
    inner = m.apply("cylinder", R, T+2).shape
    m.apply("translate", inner, L-10, 27, -1).shape.export_step("apply.step")
    partial(m.cylinder, height=T+10)(R).export_step("partial.step")
    coords, settings = [], {}
    update()
    m.cylinder(coords[0], settings["h"]).export_step("mutate.step")
    xs = []
    ys = xs
    ys.append(L-10)
    hs = []
    populate(hs)
    m.cylinder(xs[0], hs[0]).export_step("alias.step")
    nested().export_step("nonlocal.step")
    build(L, P, T).export_step("build.step")
    EDGE = 5
    EPS = .125
    m.translate(m.cylinder(R, T+2*EPS), L-EDGE, math.pi, pi).export_step("literal.step")
    plane = m.workplane(origin=(0, 0, T))
    plane.extrude(plane.circle_profile(R), (0, 0, 6)).export_step("plane.step")
with cad.GraphSession():
    v = cad.var("rise", 4)
    mixed = cad.make_box_rsolid(L, 10, v+off())
    cad.export_step(mixed, "mixed.step")
    with cad.Workplane(origin=(0, 0, v+off())):
        cad.export_step(cad.make_box_rsolid(L, 11, 5), "mixed-plane.step")
    with cad.Workplane(origin=(0, 0, T)):
        cad.export_step(cad.make_box_rsolid(L, 15, 3), "graph.step")
''', encoding="utf8")
    subprocess.run([sys.executable, "-B", str(launcher), str(entry)], cwd=workspace, check=True)

    def read(name):
        key = hashlib.sha256((workspace / (name + ".step")).read_bytes()).hexdigest()
        return json.loads((preview / (key + ".json")).read_text(encoding="utf8"))["design_record"]["nodes"]

    records = {name: read(name) for name in ("comp", "external", "fixed", "plane", "graph",
                                            "global", "closure", "attr", "lambda")}
    for name, nodes in records.items():
        print(name, [(n["parameter_refs"], n.get("untraced_parameters")) for n in nodes])
    cases = {k: read(k) for k in ("apply", "partial", "mutate", "alias", "nonlocal", "build", "literal", "mixed")}
    for name, nodes in cases.items():
        print(name, [(n["parameter_refs"], n.get("untraced_parameters"), n.get("direct_parameters")) for n in nodes])
    tool, move = cases["apply"]
    assert set(tool["untraced_parameters"]) == {"R", "T"}
    assert move["untraced_parameters"] == ["L"]
    for name in ("partial", "mutate", "alias", "nonlocal", "mixed"):
        n = cases[name][0]
        affected = set(n.get("untraced_parameters", ())).union(*n["parameter_refs"].values())
        assert ("P" if name == "mixed" else "T") in affected, name
        if name in ("mutate", "alias"):
            assert "L" in affected
    assert cases["build"][0]["direct_parameters"] == {"width": "L", "depth": "P", "height": "T"}
    assert "P" in read("mixed-plane")[0]["untraced_parameters"]
    tool, move = cases["literal"]
    assert not any("untraced_parameters" in n for n in (tool, move))
    assert tool["parameter_affines"]["height"]["offset_mm"] == .25
    assert move["parameter_affines"]["x"]["offset_mm"] == -5
    for name in ("comp", "external"):
        tool, move = records[name]
        assert tool["parameter_refs"] == {"radius": ["R"], "height": ["T"]}
        assert move["parameter_refs"] == {"x": ["L"]}
        assert not any("untraced_parameters" in n for n in (tool, move))
    for name in ("comp", "fixed"):
        tool, move = records[name]
        assert tool["direct_parameters"] == {"radius": "R"}
        assert tool["parameter_affines"]["height"]["offset_mm"] == 2
    assert not any("untraced_parameters" in n for n in records["fixed"])
    assert not records["fixed"][1]["parameter_refs"]
    for name in ("global", "closure", "attr", "lambda"):
        node = records[name][0]
        assert node["direct_parameters"] == {"radius": "R"}
        assert ("T" in node.get("untraced_parameters", [])
                or node["parameter_refs"].get("height") == ["T"])
        assert "sidecar" not in node.get("untraced_parameters", [])
        if name == "lambda":
            assert node["parameter_affines"] == {"height": dict(parameter="T", scale=1, offset_mm=6)}
        else:
            assert "parameter_affines" not in node
    for name in ("plane", "graph"):
        for node in records[name]:
            assert node["untraced_parameters"] == ["T"]
            assert node["frame"]["origin"] == [0, 0, 8]

    entry.write_text('''import cadflow as cad
L, T, R, P = 80, 8, 3, 12
if R <= 0:
    raise ValueError("radius")
def finish(solid, h):
    if h > 9:
        return m.cut(solid, m.cylinder(1, T))
    return solid
with cad.Model() as m:
    part = m.box(L, 35, T)
    part = finish(part, T)
    for i in range(int(L/20)):
        part = m.cut(part, m.translate(m.cylinder(R, 12), 8+18*i, 15, -1))
    x = 100
    while x < P:
        x += 10
    part.export_step("control.step")
''', encoding="utf8")
    subprocess.run([sys.executable, "-B", str(launcher), str(entry)], cwd=workspace, check=True)
    control = read("control")
    assert control[-1]["untraced_parameters"] == ["L", "P", "T"]
    assert control[0]["direct_parameters"] == {"width": "L", "height": "T"}

    (preview / "inputs.json").write_text(json.dumps({
        "declared": [dict(name="T", value=4), dict(name="W", value=20)],
    }), encoding="utf8")
    (workspace / "helper.py").write_text('''def build(model, width, height):
    return model.box(width, 13, height)
''', encoding="utf8")
    entry.write_text('''import cadflow as cad
from helper import build
T, W = 4, 20
def unrelated():
    part = [0, 1][T > 5]
    return part
class Result:
    pass
with cad.Model() as m:
    thin = m.box(W, 7, T)
    thick = m.box(W, 7, 12)
    [thin, thick][T > 5].export_step("inline.step")
    direct = m.box(W, 9, T)
    part = direct
    part.export_step("direct.step")
    built = build(m, W, T)
    built.export_step("helper.step")
    r = Result()
    r.solid = m.box(W, 15, T)
    wrapped = r.solid
    wrapped.export_step("field.step")
    small = m.box(W, 17, T)
    selected = [small, thick][T > 5]
    selected.export_step("named.step")
with cad.GraphSession():
    first = cad.make_box_rsolid(W, T, 19)
    second = cad.make_box_rsolid(W, 12, 19)
    cad.export_step([first, second][T > 5], "functional.step")
''', encoding="utf8")
    subprocess.run([sys.executable, "-B", str(launcher), str(entry)], cwd=workspace, check=True)
    for name in ("inline", "named", "functional"):
        node, = read(name)
        assert node.get("untraced_parameters") == ["T"], (name, node)
        assert node.get("direct_parameters") == {"width": "W"}, (name, node)
    for name in ("direct", "helper", "field"):
        node, = read(name)
        assert not node.get("untraced_parameters"), (name, node)
        assert node.get("direct_parameters") == {"width": "W", "height": "T"}, (name, node)
