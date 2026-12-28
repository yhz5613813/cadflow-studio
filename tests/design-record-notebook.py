"""Exercise real notebook cells and the v2 bridge using the CAStudio Python runtime."""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

base = Path(__file__).resolve().parents[1] / "resources/parametric"


def build(source, template, *, surface=False):
    output = source.parent / "outputs"
    receipt = source.parent / "capture.json"
    subprocess.run([sys.executable, "-B", str(base/"bridge.py"), "build", str(source), str(output), template, str(source),
                    "--capture-receipt", str(receipt)],
                   cwd=source.parent, check=True, stdout=subprocess.DEVNULL)
    payload = (output/f"{template}.build.json").read_bytes()
    manifest = json.loads(payload)
    if "design_capture" in manifest:
        assert json.loads(receipt.read_text(encoding="utf8")) == {template + ".step": hashlib.sha256(payload).hexdigest()}
    assert "design_status" not in manifest and manifest["design_record"]["version"] == 2
    if surface:
        assert manifest["geometry_kind"] == "surface" and manifest["volume_mm3"] == 0
        assert (output/f"{template}.step").stat().st_size and (output/f"{template}.stl").stat().st_size
    else:
        assert manifest["volume_mm3"] > 0
    return manifest


with TemporaryDirectory(dir=Path.cwd()) as tmp:
    folder = Path(tmp)
    plate = folder / "plate.py"
    shutil.copyfile(base/"templates/plate.py", plate)
    manifest = build(plate, "plate")
    nodes = manifest["design_record"]["nodes"]
    assert manifest["design_capture"] == {"version": 1, "analysis": 4, "control_analysis": 2, "parameters": [
        "HOLE_COLUMNS", "HOLE_DIAMETER", "HOLE_MARGIN", "HOLE_ROWS", "LENGTH", "THICKNESS", "WIDTH"],
        "heading_ids": [nodes[0]["id"]]}
    assert manifest["native_tree"]["version"] == 1
    assert not any("untraced_parameters" in node for node in nodes[:-1])
    assert nodes[-1]["untraced_parameters"] == ["HOLE_COLUMNS", "HOLE_ROWS"]
    assert nodes[0]["direct_parameters"]["depth"] == "THICKNESS"
    tools = [n for n in nodes if n["op"] == "make_cylinder_rsolid"]
    assert len(tools) == 6
    for node in tools:
        assert node["parameter_refs"]["height"] == ["THICKNESS"]
        assert node["parameter_affines"] == {"height": dict(parameter="THICKNESS", scale=1, offset_mm=2)}
        assert node["parameter_scales"]["radius"] == dict(parameter="HOLE_DIAMETER", op="divide", constant=2)
        assert "height" not in node["parameter_scales"] and "height" not in node.get("direct_parameters", {})

    source = folder / "column.py"
    blank = (base/"templates/blank.py").read_text(encoding="utf8")
    passthrough = folder / "passthrough.py"
    passthrough.write_text(blank.replace(
        "body = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT, bottom_face_center=(0, 0, 0))",
        "stock = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT)\n"
        "    single = cad.union_rsolid([stock], clean=False)\n"
        "    result = cad.cut_rsolid(single, [])\n"
        "    turned = cad.rotate_shape(result, HEIGHT, (1, -2, 3))\n"
        "    body = cad.capture_result(value=turned)"
    ), encoding="utf8")
    stock, turned = build(passthrough, "blank")["design_record"]["nodes"]
    assert stock["parameter_refs"] == {"width": ["LENGTH"], "height": ["WIDTH"], "depth": ["HEIGHT"]}
    assert turned["parameter_refs"] == {"angle": ["HEIGHT"]}
    assert not any(n.get("untraced_parameters") for n in (stock, turned))
    source.write_text(blank.replace(
        "    # ---- feature: 实体 (build) ----", "    # ---- params ----"
    ).replace(
        "body = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT, bottom_face_center=(0, 0, 0))",
        """stock = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT)
    # ---- feature: trim envelope ----
    unchanged = cad.rotate_shape(shape=stock, angle=0, axis=(2, -1, 3))
    limit = cad.make_cylinder_rsolid(WIDTH/3, HEIGHT+2, (0, 0, -1))
    body = cad.intersect_rsolid(unchanged, limit)"""
    ), encoding="utf8")
    trim = build(source, "blank")
    stock, limit, trimmed = trim["design_record"]["nodes"]
    # The labels-only intersection wrapper supplies no observed result for parameter coverage.
    assert "design_capture" not in trim
    assert stock.get("label") != "trim envelope"
    assert limit["label"] == trimmed["label"] == "trim envelope"
    assert trimmed["op"] == "make_intersect_rsolid"
    loft = folder / "loft.py"
    loft.write_text(blank.replace(
        "body = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT, bottom_face_center=(0, 0, 0))",
        """lower = cad.make_polyline_rwire([(0,0,0),(LENGTH,0,0),(0,WIDTH,0)], closed=True)
    wide = cad.make_polyline_rwire([(0,0,30),(85,0,30),(0,55,30)], closed=True)
    narrow = cad.make_polyline_rwire([(0,0,30),(70,0,30),(0,40,30)], closed=True)
    stock = cad.loft_rsolid([lower, [wide,narrow][int(HEIGHT > 15)]], ruled=True)
    bit = cad.make_cylinder_rsolid(HEIGHT/4, 50, (15, 12, -10))
    body = cad.cut_rsolid(stock, bit)"""
    ), encoding="utf8")
    loft_record = build(loft, "blank")
    base_node = next(n for n in loft_record["design_record"]["nodes"] if n["op"] == "make_loft_rsolid")
    assert base_node["untraced_parameters"] == ["HEIGHT"]
    assert loft_record["design_capture"]["stock"]["node"] == base_node["id"]
    profile = """wire = cad.make_polyline_rwire([(HEIGHT, 0, 0), (LENGTH - 40, 0, 0), (LENGTH, WIDTH, 0)], closed=True)
    face = cad.make_face_from_wire_rface(wire)
    body = cad.extrude_rsolid(face, direction=(0, 0, 1), distance=HEIGHT)"""
    preview = folder / ".cadflow-preview"
    preview.mkdir()
    dimensions = {"LENGTH": 100.0, "WIDTH": 60.0, "HEIGHT": 20.0}
    (preview / "inputs.json").write_text(json.dumps({"declared": [
        dict(name=name, line=line, value=value) for line, (name, value) in enumerate(dimensions.items(), 3)
    ]}), encoding="utf8")
    script = folder / "profile_script.py"
    script.write_text("import cadflow as cad\n# ---- params ----\n" +
                      "".join(f"{name} = {value}\n" for name, value in dimensions.items()) +
                      f'with cad.GraphSession():\n    {profile}\n    cad.export_step(body, "profile.step")\n', encoding="utf8")
    subprocess.run([sys.executable, "-B", str(base/"feature_preview.py"), str(script)],
                   cwd=folder, check=True, stdout=subprocess.DEVNULL)
    digest = hashlib.sha256((folder/"profile.step").read_bytes()).hexdigest()
    captured = json.loads((preview/f"{digest}.json").read_text(encoding="utf8"))["design_record"]
    first, second, closing, wire = captured["nodes"][:4]
    assert first["parameter_refs"] == {"start.0": ["HEIGHT"], "end.0": ["LENGTH"]}
    assert first["parameter_affines"]["end.0"] == second["parameter_affines"]["start.0"] == dict(
        parameter="LENGTH", scale=1, offset_mm=-40)
    assert closing["direct_parameters"] == {"start.0": "LENGTH", "start.1": "WIDTH", "end.0": "HEIGHT"}
    assert wire["inputs"] == [first["id"], second["id"], closing["id"]]
    assert all(not node.get("untraced_parameters") for node in captured["nodes"])
    notebook = folder / "profile.py"
    for constructor in ("make_polyline_rwire", "modeling.make_polyline_rwire", "create_polyline_wire", "compat.make_polyline_rwire"):
        notebook.write_text(blank.replace(
            "body = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT, bottom_face_center=(0, 0, 0))",
            profile.replace("make_polyline_rwire", constructor)
        ), encoding="utf8")
        recorded = build(notebook, "blank")["design_record"]["nodes"]
        assert recorded[3]["inputs"] == [edge["id"] for edge in recorded[:3]]
        for actual, expected in zip(recorded, captured["nodes"], strict=True):
            for key in ("op", "parameter_refs", "direct_parameters", "parameter_affines", "untraced_parameters"):
                assert actual.get(key) == expected.get(key), (constructor, key, actual, expected)
    source.write_text(blank.replace(
        "body = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT, bottom_face_center=(0, 0, 0))",
        "disk = cad.make_circle_rface((0, 0, 0), radius=WIDTH/2)\n"
        "    pad = cad.extrude_rsolid(disk, direction=(0, 0, 1), distance=HEIGHT+2)\n"
        "    moved = cad.translate_shape(pad, (LENGTH/2, 0, HEIGHT))\n"
        "    body = cad.rotate_shape(shape=moved, angle=HEIGHT-20)"
    ), encoding="utf8")
    record = build(source, "blank")["design_record"]
    edge, wire, face, pad, move = record["nodes"]
    assert not any("untraced_parameters" in node for node in record["nodes"][:-1])
    assert move["untraced_parameters"] == ["HEIGHT"]
    assert edge["parameter_scales"]["radius"] == dict(parameter="WIDTH", op="divide", constant=2)
    assert pad["parameter_refs"] == {"distance": ["HEIGHT"]}
    assert pad["parameter_affines"]["distance"]["offset_mm"] == 2
    assert move["parameter_refs"] == {"vector.0": ["LENGTH"], "vector.2": ["HEIGHT"]}
    assert "direct_parameters" not in move
    assert move["parameter_scales"]["vector.0"]["parameter"] == "LENGTH"
    source = folder / "plane.py"
    source.write_text(blank.replace(
        "body = cad.make_box_rsolid(",
        "with cad.Workplane(origin=(0, 0, HEIGHT)):\n        body = cad.make_box_rsolid("
    ), encoding="utf8")
    plane = build(source, "blank")["design_record"]["nodes"][0]
    assert plane["untraced_parameters"] == ["HEIGHT"]
    assert plane["parameter_refs"]["depth"] == ["HEIGHT"]
    assert "depth" not in plane["direct_parameters"]
    assert plane["frame"]["origin"] == [0, 0, 20]
    source = folder / "pattern.py"
    source.write_text(blank.replace(
        "body = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT, bottom_face_center=(0, 0, 0))",
        "seed = cad.make_cylinder_rsolid(HEIGHT / 2, HEIGHT)\n"
        "    row = cad.linear_pattern_rsolidlist(seed, (0, -2, 0), 3, (LENGTH - WIDTH) / 2 + 1)\n"
        "    spacing = cad.var('HEIGHT', HEIGHT)\n"
        "    stack = cad.linear_pattern_rsolidlist(row[-1], direction=(0, 0, 3), count=2, spacing=spacing)\n"
        "    body = stack[1]"
    ), encoding="utf8")
    nodes = build(source, "blank")["design_record"]["nodes"]
    assert not any("untraced_parameters" in n for n in nodes), nodes
    seed, row, stack = nodes
    assert row["inputs"] == [seed["id"]] and stack["inputs"] == [row["id"]]
    assert row["params"]["vector"] == [0, -42, 0]
    assert row["parameter_combinations"] == {"vector.1": dict(offset_mm=-2, terms=[
        dict(parameter="LENGTH", scale=-1), dict(parameter="WIDTH", scale=1)])}
    assert stack["direct_parameters"] == {"vector.2": "HEIGHT"}
    for case, rotation in (
        ("identity", "body = cad.rotate_shape(shape=stock, angle=float(ANGLE))"),
        ("branch", "body = cad.rotate_shape(shape=stock, angle=ANGLE) if float(ANGLE) else stock"),
    ):
        source = folder / f"{case}.py"
        source.write_text(blank.replace(
            "    return LENGTH, WIDTH, HEIGHT",
            "    ANGLE = cad.var('ANGLE', 0, unit='deg')  # ui: slider(-90, 90, step=1)\n"
            "    return LENGTH, WIDTH, HEIGHT, ANGLE"
        ).replace("def _(LENGTH, WIDTH, HEIGHT):", "def _(LENGTH, WIDTH, HEIGHT, ANGLE):").replace(
            "body = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT, bottom_face_center=(0, 0, 0))",
            "stock = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT)\n    " + rotation
        ), encoding="utf8")
        design = build(source, "blank")["design_record"]
        angle, = [p for p in design["parameters"] if p["name"] == "ANGLE"]
        assert angle["value"] == 0 and angle["unit"] == "deg"
        assert "ANGLE" in design["nodes"][-1]["untraced_parameters"], design
    source = folder / "module.py"
    (folder / "helper_ops.py").write_text(
        "import cadflow as cad\nWIDTH = 60.0\n"
        "def block(size):\n    return cad.make_box_rsolid(WIDTH, size, 20.0)\n"
        "def choose(size):\n    return (block(size), block(size + 1))[int(size > 80)]\n", encoding="utf8")
    source.write_text(blank.replace(
        "body = cad.make_box_rsolid(LENGTH, WIDTH, HEIGHT, bottom_face_center=(0, 0, 0))",
        "import helper_ops\n    body = helper_ops.block(WIDTH)"
    ), encoding="utf8")
    helper = build(source, "blank")
    block, = helper["design_record"]["nodes"]
    assert "heading_ids" not in helper["design_capture"]
    assert block["label"] == "实体 (build)"
    assert block["parameter_refs"] == {"height": ["WIDTH"]}, block
    assert block["direct_parameters"] == {"height": "WIDTH"}
    source.write_text(source.read_text(encoding="utf8").replace("helper_ops.block(WIDTH)", "helper_ops.choose(WIDTH)"), encoding="utf8")
    chosen, = build(source, "blank")["design_record"]["nodes"]
    assert "WIDTH" in chosen.get("untraced_parameters", ())
    source = folder / "mirror.py"
    source.write_text(blank.split("    # ---- feature:")[0] + """    # ---- feature: curved roof ----
    model = cad.Model()
    left = model.bezier_surface([
        [(0, 0, 0), (0, 9, HEIGHT), (0, WIDTH, 7)],
        [(LENGTH, 0, 4), (LENGTH, 8, HEIGHT/2), (LENGTH, WIDTH, -9)]])
    right = model.mirror(left, normal=(1, 0, 0))
    body = model.sew([right, left])
    return (body,)

# cadflow: surface
""", encoding="utf8")
    record = build(source, "blank", surface=True)["design_record"]
    patch, reflected, joined = record["nodes"]
    assert record["engine"] == "Model" and joined["op"] == "sew"
    assert all(n["label"] == "curved roof" for n in (patch, reflected, joined))
    assert all(n["id_source"] != "section" for n in (patch, reflected, joined))
    assert joined["inputs"] == [reflected["id"], patch["id"]] and reflected["inputs"] == [patch["id"]]
    assert patch["direct_parameters"]["points.0.1.2"] == "HEIGHT"
    assert patch["parameter_scales"]["points.1.1.2"]["parameter"] == "HEIGHT"
    assert all(not n.get("untraced_parameters") for n in record["nodes"])
    source.write_text(source.read_text(encoding="utf8").replace("HEIGHT", "roofRise").replace(
        "    left = model.bezier_surface", "    # ---- feature: left ----\n    left = model.bezier_surface"), encoding="utf8")
    mixed = build(source, "blank", surface=True)
    left = mixed["design_record"]["nodes"][0]
    assert left["label"] == "left" and left["id"] == patch["id"]
    assert mixed["design_capture"] == {"version": 1, "analysis": 4, "control_analysis": 2, "parameters": ["LENGTH", "WIDTH", "roofRise"],
                                      "surface_grid_analysis": 1, "heading_ids": [left["id"]]}
    assert mixed["parameters"]["roofRise"] == next(p["value"] for p in record["parameters"] if p["name"] == "HEIGHT")
    assert "HEIGHT" not in mixed["parameters"]
    assert mixed["design_record"]["nodes"][0]["direct_parameters"]["points.0.1.2"] == "roofRise"
    for namespace in ("surface", "surfaces"):
        source.write_text(blank.split("    # ---- feature:")[0] + f"""    basis = dict(
        u_degree=2, u_knots=[0., 1/3, 1.], u_mults=[3, 1, 3],
        v_degree=1, v_knots=[-2., 4.], v_mults=[2, 2])
    body = cad.{namespace}.make_bspline_surface_rface([
        [(0, 0, 0), (0, WIDTH, HEIGHT)], [(17, 0, 4), (17, WIDTH, -2)],
        [(51, 0, 7), (51, WIDTH, 8)], [(LENGTH, 0, 0), (LENGTH, WIDTH, 3)]], **basis)
    return (body,)

# cadflow: surface
""", encoding="utf8")
        spline = build(source, "blank", surface=True)
        assert spline["design_capture"]["surface_grid_analysis"] == 1
        patch, = spline["design_record"]["nodes"]
        assert patch["op"] == "make_bspline_surface_rface" and not patch.get("untraced_parameters")
        assert patch["direct_parameters"]["control_points.0.1.2"] == "HEIGHT"
        assert patch["direct_parameters"]["control_points.3.1.0"] == "LENGTH"
    source = folder / "scalar_export.py"
    source.write_text(blank.split("@app.cell", 1)[0] + """@app.cell
def dimensions():
    # ---- params ----
    W = 24.0  # ui: number(unit="mm")
    H = 15.0  # ui: number(unit="mm")
    return W, H

@app.cell
def allowance(W):
    extent = W / 2 + 3
    return (extent,)

@app.cell
def solid(extent, H):
    body = cad.make_box_rsolid(extent, H, 15.0)
    part = cad.Part(part_id="castudio-part", body=body)
    return
""", encoding="utf8")
    scalar = build(source, "blank")
    assert scalar["design_capture"]["parameters"] == ["H", "W"]
    box, = scalar["design_record"]["nodes"]
    # All three lengths equal 15 mm, but only the first two have a driver.
    assert not box.get("untraced_parameters")
    assert box["parameter_refs"] == {"width": ["W"], "height": ["H"]}
    assert box["parameter_affines"] == {"width": dict(parameter="W", scale=0.5, offset_mm=3)}
    assert box["direct_parameters"] == {"height": "H"}
    print("PASS notebook plate, repeated dimensions, circular extrusion, placement, workplane, patterns and surfaces")
