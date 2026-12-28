"""Analytical STEP and real-cylinder acceptance for the CAD inspection adapter."""
import hashlib
import io
import json
import math
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cad_inspect as cad
from feature_checks import inspect_features, measure
from OCP.BRep import BRep_Builder
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace, BRepBuilderAPI_MakePolygon
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.IFSelect import IFSelect_RetDone
from OCP.Interface import Interface_Static
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Writer
from OCP.TopAbs import TopAbs_SHELL
from OCP.TopLoc import TopLoc_Location
from OCP.TopoDS import TopoDS, TopoDS_Compound
from OCP.gp import gp_Ax1, gp_Ax2, gp_Dir, gp_Pln, gp_Pnt, gp_Trsf


def box(x=2, y=3, z=4, shift=0):
    return BRepPrimAPI_MakeBox(gp_Pnt(shift, 0, 0), x, y, z).Shape()


def compound(*shapes):
    result = TopoDS_Compound()
    builder = BRep_Builder()
    builder.MakeCompound(result)
    for shape in shapes:
        builder.Add(result, shape)
    return result


def write_step(shape, path, unit="MM"):
    STEPControl_Writer()  # initialize OCCT's STEP parameters before changing units
    previous = Interface_Static.CVal_s("write.step.unit")
    try:
        assert Interface_Static.SetCVal_s("write.step.unit", unit)
        writer = STEPControl_Writer()
        assert writer.Transfer(shape, STEPControl_AsIs) == IFSelect_RetDone
        stream = io.BytesIO()
        assert writer.WriteStream(stream) == IFSelect_RetDone
        cad.disk_path(path).write_bytes(stream.getvalue())
    finally:
        Interface_Static.SetCVal_s("write.step.unit", previous)
    return path


class CadInspectionTests(unittest.TestCase):
    def test_surface_sample_occlusion_and_reused_probe(self):
        source = write_step(compound(box(), box(shift=5)), self.root / "pair.step")
        first = dict(kind="surface_sample", origin=[-3, 1, 2], direction=[4, 0, 0])
        checks = [first, dict(first, kind="section"), dict(first, origin=[3, 1, 2]),
                  dict(first, origin=[9, 1, 2], direction=[-1, 0, 0])]
        report = cad.inspect(source, self.root / "pair", checks=checks)["features"]
        front, section, behind, reverse = report["checks"]
        self.assertEqual(section["depths"], [3, 5, 8, 10])
        for item, depth, x, nx in [(front, 3, 0, -1), (behind, 2, 5, -1), (reverse, 2, 7, 1)]:
            self.assertTrue(item["available"], item)
            self.assertEqual(item["status"], "unknown")
            self.assertEqual(item["unit"], "mm")
            self.assertAlmostEqual(item["actual"], depth)
            self.check_vector(item["point_mm"], [x, 1, 2])
            self.check_vector(item["normal"], [nx, 0, 0])
            self.check_vector(item["principal_curvatures_per_mm"], [0, 0])
            self.assertEqual(item["surface"], "GeomAbs_Plane")
            self.assertAlmostEqual(report["faces"][item["face"]]["bbox_mm"]["min"][0], x)

    def test_surface_sample_curvature_and_trim(self):
        from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
        from OCP.BRepPrimAPI import BRepPrimAPI_MakeSphere
        spec = dict(kind="surface_sample", origin=[0, -10, 0], direction=[0, 1, 0])
        sphere = write_step(BRepPrimAPI_MakeSphere(5).Shape(), self.root / "sphere.step")
        item = cad.inspect(sphere, self.root / "ball", checks=[spec])["features"]["checks"][0]
        self.assertTrue(item["available"], item)
        self.check_vector(item["normal"], [0, -1, 0])
        self.check_vector(item["principal_curvatures_per_mm"], [-0.2, -0.2])
        tool = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(5, 5, -1), gp_Dir(0, 0, 1)), 2, 6).Shape()
        plate = BRepAlgoAPI_Cut(box(10, 10, 4), tool).Shape()
        source = write_step(plate, self.root / "plate.step")
        checks = [dict(spec, origin=[5, 5, 2]), dict(spec, origin=[5, 5, 8], direction=[0, 0, -1])]
        bore, through = cad.inspect(source, self.root / "hole", checks=checks)["features"]["checks"]
        self.assertTrue(bore["available"], bore)
        self.assertAlmostEqual(bore["actual"], 2)
        self.check_vector(bore["normal"], [0, -1, 0])
        self.check_vector(bore["principal_curvatures_per_mm"], [0, 0.5])
        self.assertFalse(through["available"])
        self.assertIn("No intersection", through["reason"])

    def test_surface_sample_c1_knot_retains_normal_without_curvature(self):
        from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeEdge, BRepBuilderAPI_MakeWire
        from OCP.BRepPrimAPI import BRepPrimAPI_MakePrism
        from OCP.Geom import Geom_BSplineCurve
        from OCP.TColgp import TColgp_Array1OfPnt
        from OCP.TColStd import TColStd_Array1OfInteger, TColStd_Array1OfReal
        from OCP.gp import gp_Vec

        poles = TColgp_Array1OfPnt(1, 4)
        for i, (x, y) in enumerate([(0, 0), (1, 0), (3, 0), (4, 2)], 1):
            poles.SetValue(i, gp_Pnt(x, y, 0))
        knots, mult = TColStd_Array1OfReal(1, 3), TColStd_Array1OfInteger(1, 3)
        for i, m in enumerate([3, 1, 3], 1):
            knots.SetValue(i, (i-1)/2)
            mult.SetValue(i, m)
        curve = Geom_BSplineCurve(poles, knots, mult, 2)
        wire = BRepBuilderAPI_MakeWire(BRepBuilderAPI_MakeEdge(curve).Edge())
        corners = [curve.EndPoint(), gp_Pnt(4, 5, 0), gp_Pnt(0, 5, 0), curve.StartPoint()]
        for p, q in zip(corners, corners[1:]):
            wire.Add(BRepBuilderAPI_MakeEdge(p, q).Edge())
        shape = BRepPrimAPI_MakePrism(BRepBuilderAPI_MakeFace(wire.Wire()).Face(), gp_Vec(0, 0, 3)).Shape()
        source = write_step(shape, self.root / "transition.step")
        checks = [dict(kind="surface_sample", origin=[x, -2, 1], direction=[0, 1, 0]) for x in (2, 3)]
        knot, smooth = cad.inspect(source, self.root / "transition", checks=checks)["features"]["checks"]
        self.assertTrue(knot["available"], knot)
        self.check_vector(knot["normal"], [0, -1, 0])
        self.assertIsNone(knot["principal_curvatures_per_mm"])
        self.assertTrue(knot["curvature_reason"])
        self.assertTrue(smooth["available"], smooth)
        self.assertIsNotNone(smooth["principal_curvatures_per_mm"])

    def test_surface_sample_rejects_ambiguous_and_untrusted_hits(self):
        from OCP.BRepPrimAPI import BRepPrimAPI_MakeSphere
        spec = dict(kind="surface_sample", origin=[-1, 1, 1], direction=[1, 0, 0])
        shape = box()
        checks = [dict(spec, origin=[1, 1, 1]), dict(spec, origin=[0, 1, 1]),
                  dict(spec, origin=[-1, 0, 1]), dict(spec, origin=[-1, 6, 1]),
                  dict(spec, direction=[0, 0, 0]), dict(spec, direction=[0, math.inf, 0]),
                  dict(spec, origin=[0, math.nan, 0]), dict(spec, a=1), dict(spec, target=1)]
        def samples(root, checks, trusted=True):
            return inspect_features(cad._shapes(root, cad.TopAbs_FACE), cad._bbox, checks, trusted, root)["checks"]
        items = samples(shape, checks) + samples(shape, [spec], False)
        items += samples(compound(shape, box()), [spec])
        items += samples(BRepPrimAPI_MakeCylinder(2, 4).Shape(), [dict(spec, origin=[-5, 2, 2])])
        items += samples(BRepPrimAPI_MakeSphere(2).Shape(), [dict(spec, origin=[0, 0, 5], direction=[0, 0, -1])])
        for item in items:
            self.assertFalse(item["available"], item)
            self.assertEqual(item["status"], "unknown")
            self.assertNotIn("actual", item)
            self.assertTrue(item["reason"])

    def test_freeform_patch_same_middle_different_shoulders(self):
        from OCP.Geom import Geom_BezierSurface
        from OCP.TColgp import TColgp_Array2OfPnt
        # z = (x-1)^2 + y*(x-1). Both sections meet at x=1 but their slopes differ.
        poles = TColgp_Array2OfPnt(1, 3, 1, 2)
        for x, z in enumerate([1, -1, 1]):
            for y in range(2):
                poles.SetValue(x + 1, y + 1, gp_Pnt(x, y, z + y * (x - 1)))
        face = BRepBuilderAPI_MakeFace(Geom_BezierSurface(poles), 1e-7).Face()
        for y in (0.25, 0.75):
            spec = dict(a=0, origin=[1, y, 3], direction=[0, 0, -1])
            self.assertAlmostEqual(measure([face], [], dict(spec, kind="profile")), 3)
            self.assertAlmostEqual(measure([face], [], dict(spec, kind="normal_angle", normal=[-y, 0, 1])), 0)
            self.assertGreater(measure([face], [], dict(spec, kind="normal_angle", normal=[0, 0, 1])), 10)
            self.assertAlmostEqual(measure([face], [], dict(spec, kind="profile", origin=[1.5, y, 3])), 2.75 - 0.5*y)

    def test_section_detects_internal_void_and_bad_datum(self):
        from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
        cavity = BRepPrimAPI_MakeBox(gp_Pnt(2, 1, 1), 3, 2, 2).Shape()
        source = write_step(BRepAlgoAPI_Cut(box(8, 4, 4), cavity).Shape(), self.root / "void.step")
        spec = dict(kind="section", origin=[-1, 2, 2], direction=[2, 0, 0], depths=[1, 3, 6, 9],
                    tolerance=0.01, evidence="page 2 A-A", toleranceSource="drawing")
        checks = [spec, dict(spec, depths=[1, 9]), dict(spec, depths=[1, 3, 6.2, 9]),
                  dict(spec, origin=[1, 2, 2]), dict(spec, toleranceSource="")]
        items = cad.inspect(source, self.root / "section", checks=checks)["features"]["checks"]
        self.assertEqual([i["status"] for i in items], ["pass", "fail", "fail", "unknown", "unknown"])
        self.assertAlmostEqual(items[2]["maxDeviation"], 0.2)

    def test_dimension_callouts_and_oblique_surface_normals(self):
        from OCP.BRepPrimAPI import BRepPrimAPI_MakeSphere
        source = write_step(BRepPrimAPI_MakeSphere(5).Shape(), self.root / "ball.step")
        spec = dict(a=0, kind="radius", evidence="drawing B", toleranceSource="callout")
        normal = dict(spec, kind="normal_angle", origin=[0, 0, 0], direction=[0, 3, 4],
                      normal=[0, 3, 4], target=0, tolerance=0.001)
        checks = [normal, dict(normal, normal=[0, -3, -4]), dict(spec, annotation="R4.9 +0.2/0"),
                  dict(spec, annotation="R5.2 +0.2/-0.1"), dict(spec, annotation="Ø5±0.1"),
                  dict(spec, annotation="R5 H7"), dict(spec, annotation="R5±0.1", target=6),
                  dict(spec, kind="diameter", annotation="⌀10 ± 0.02 mm"), dict(spec, annotation="R5")]
        items = cad.inspect(source, self.root / "ball", checks=checks)["features"]["checks"]
        self.assertEqual([i["status"] for i in items],
                         ["pass", "fail", "pass", "fail", "unknown", "unknown", "unknown", "pass", "unknown"])

    def test_plane_measurement_only_for_parallel_faces(self):
        source = write_step(box(), self.root / "block.step")
        faces = cad.inspect(source, self.root / "planes", checks=[])["features"]["faces"]
        a, b = [f["face"] for f in faces if f["bbox_mm"]["size"][0] < 0.001]
        c = next(f["face"] for f in faces if f["bbox_mm"]["size"][1] < 0.001)
        spec = dict(a=a, b=b, kind="plane_distance", annotation="2±0.02", evidence="detail B", toleranceSource="drawing")
        items = cad.inspect(source, self.root / "dims", checks=[spec, dict(spec, b=c)])["features"]["checks"]
        self.assertEqual([i["status"] for i in items], ["pass", "unknown"])
        # Resolve both original planes even when the supplied index now names another plane.
        anchors = dict(a=faces[a]["anchor"], b=faces[b]["anchor"])
        legacy = dict(faces=len(faces), surfaces=dict(a=faces[a]["surface"], b=faces[b]["surface"]))
        rechecks = [dict(spec, a=c, expect=dict(anchors=anchors)),
                    dict(spec, expect=dict(anchors=dict(anchors, b=None))), dict(spec, expect=legacy)]
        items = cad.inspect(source, self.root / "recheck", checks=rechecks)["features"]["checks"]
        self.assertEqual([i["status"] for i in items], ["pass", "unknown", "unknown"])
        self.assertEqual((items[0]["face"], items[0]["request"]["b"]), (a, b))
        self.assertIn("prior anchor for b", items[1]["reason"])
        self.assertIn("prior geometry unavailable", items[2]["reason"])
        self.assertNotIn("actual", items[2])

    def test_side_signed_measurement_only(self):
        source = write_step(box(), self.root / "side.step")
        faces = cad.inspect(source, self.root / "faces", checks=[])["features"]["faces"]
        a, b = sorted((f["face"] for f in faces if f["bbox_mm"]["size"][0] < 0.001),
                      key=lambda i: faces[i]["bbox_mm"]["min"][0])
        spec = dict(kind="side", a=a, b=b, direction=[3, 0, 0])
        checks = [spec, dict(spec, a=b, b=a), dict(spec, direction=[0, 1, 0]),
                  dict(spec, direction=[0.00004, 1, 0]), dict(spec, direction=[0, 0, 0]),
                  dict(spec, target=2, tolerance=1, evidence="drawing", toleranceSource="drawing")]
        items = cad.inspect(source, self.root / "sides", checks=checks)["features"]["checks"]
        self.assertEqual([i["side"] for i in items], ["positive", "negative", "unknown", "unknown", "unknown", "positive"])
        self.assertTrue(all(i["status"] == "unknown" and "target" not in i for i in items))
        self.assertEqual(items[0]["unit"], "mm")
        self.assertAlmostEqual(items[0]["actual"], 2)
        self.assertAlmostEqual(items[1]["actual"], -2)
        metadata, model = cad.load_step(source)
        with patch.object(cad, "load_step", return_value=(dict(metadata, input_units=[]), model)):
            item = cad.inspect(source, self.root / "units", checks=[spec])["features"]["checks"][0]
        self.assertEqual(item["side"], "unknown")

    def test_side_oblique_extrema_and_untrusted_sheet(self):
        # Same world box, but the triangle stops halfway along the diagonal.
        triangle = BRepBuilderAPI_MakePolygon(gp_Pnt(), gp_Pnt(4, 0, 0), gp_Pnt(0, 4, 0), True)
        a = BRepBuilderAPI_MakeFace(triangle.Wire()).Face()
        b = BRepBuilderAPI_MakeFace(gp_Pln(gp_Pnt(), gp_Dir(0, 0, 1)), 0, 4, 0, 4).Face()
        check = dict(kind="side", a=0, b=1, direction=[2, 2, 0])
        self.assertAlmostEqual(measure([a, b], [], check), math.sqrt(2), places=6)
        rotation = gp_Trsf()
        rotation.SetRotation(gp_Ax1(gp_Pnt(2, 3, 4), gp_Dir(1, -2, 3)), 1.23)
        moved = [face.Moved(TopLoc_Location(rotation)) for face in (a, b)]
        direction = gp_Dir(1, 1, 0).Transformed(rotation).Coord()
        self.assertAlmostEqual(measure(moved, [], dict(check, direction=direction)), math.sqrt(2), places=6)
        item = inspect_features([a, b], cad._bbox, [check], False, compound(a, b))["checks"][0]
        self.assertEqual(item["side"], "unknown")
        self.assertEqual(item["status"], "unknown")

    def test_nearly_parallel_offset_axes(self):
        for degrees in (0.001, 5.7e-8):
            with self.subTest(degrees=degrees):
                theta = math.radians(degrees)
                records = [dict(axis=(0, 0, 1), origin_mm=(0, 0, 0)),
                           dict(axis=(-math.sin(theta), 0, math.cos(theta)), origin_mm=(10, 0, 0))]
                distance = measure([None, None], records, dict(kind="axis_distance", a=0, b=1))
                self.assertAlmostEqual(distance, 10)

    def test_tangent_fold_uses_oriented_normals(self):
        plane = gp_Pln(gp_Pnt(0, 0, 0), gp_Dir(0, 0, 1))
        left = BRepBuilderAPI_MakeFace(plane, -1, 0, -1, 1).Face()
        right = BRepBuilderAPI_MakeFace(plane, 0, 1, -1, 1).Face()
        check = dict(kind="tangent", a=0, b=1, origin=[0, 0, 1], direction=[0, 0, -1])
        self.assertAlmostEqual(measure([left, right], [], check), 0)
        self.assertAlmostEqual(measure([left, TopoDS.Face_s(right.Reversed())], [], check), 180)

    def test_plate_side_profiles_are_checked_independently(self):
        # The right upright is deliberately shorter. All dimensions are fixture data.
        from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse
        base = box(30, 8, 2)
        left = BRepPrimAPI_MakeBox(gp_Pnt(0, 0, 2), 2, 8, 6).Shape()
        right = BRepPrimAPI_MakeBox(gp_Pnt(28, 0, 2), 2, 8, 5).Shape()
        plate = BRepAlgoAPI_Fuse(BRepAlgoAPI_Fuse(base, left).Shape(), right).Shape()
        source = write_step(plate, self.root / "plate.step")
        faces = cad.inspect(source, self.root / "catalog", checks=[])["features"]["faces"]
        top = [f for f in faces if f["bbox_mm"]["min"][2] > 6]
        top.sort(key=lambda f: f["bbox_mm"]["min"][0])
        a, b = [f["face"] for f in top]
        spec = dict(evidence="fixture elevation", tolerance=0.01, toleranceSource="fixture")
        checks = [dict(spec, kind="profile", a=i, origin=[x, 4, 0], direction=[0, 0, 1], target=8)
                  for i, x in [(a, 1), (b, 29)]]
        checks.append(dict(spec, kind="alignment", a=a, b=b, axis="z", target=0))
        results = cad.inspect(source, self.root / "profile", checks=checks)["features"]["checks"]
        self.assertEqual([r["status"] for r in results], ["pass", "fail", "fail"])
        self.check_vector([r["deviation"] for r in results], [0, -1, -1])
        anchors = [dict(name=name, point=[x, 4, 12], direction=[0, 0, -1])
                   for name, x in [("left", 1), ("right", 29)]]
        cad.inspect(source, self.root / "rays", anchors=anchors)
        points = json.loads((self.root / "rays" / "anchors-out.json").read_text())
        self.check_vector(points[0], [1, 4, 8])
        self.check_vector(points[1], [29, 4, 7])
        with self.assertRaisesRegex(ValueError, "missing"):
            cad.inspect(source, self.root / "miss", anchors=[dict(anchors[0], name="missing", point=[40, 4, 12])])

    def test_offset_bore_and_section(self):
        from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
        outer = BRepPrimAPI_MakeCylinder(10, 20).Shape()
        bore = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(1, 0, -1), gp_Dir(0, 0, 1)), 2, 22).Shape()
        ring = BRepAlgoAPI_Cut(outer, bore).Shape()
        source = write_step(ring, self.root / "ring.step")
        faces = cad.inspect(source, self.root / "catalog", checks=[])["features"]["faces"]
        a, b = [next(f["face"] for f in faces if f.get("radius_mm") == r) for r in (10, 2)]
        end = next(f["face"] for f in faces if f["surface"] == "GeomAbs_Plane" and f["bbox_mm"]["min"][2] > 19)
        spec = dict(a=a, b=b, target=0, tolerance=0.01, evidence="fixture axis", toleranceSource="fixture")
        checks = [dict(spec, kind="axis_distance"), dict(spec, kind="axis_angle"),
                  dict(spec, kind="alignment", axis="x"), dict(kind="diameter", a=b, target=4),
                  dict(spec, kind="profile", origin=[0, 0, 10], direction=[1, 0, 0], target=10),
                  dict(spec, kind="gap", b=end),
                  dict(spec, kind="tangent", b=end, origin=[0, 0, 10], direction=[1, 0, 1], target=90)]
        results = cad.inspect(source, self.root / "checked", checks=checks)["features"]["checks"]
        self.assertEqual([r["status"] for r in results], ["fail", "pass", "fail", "unknown", "pass", "pass", "pass"], results)
        self.check_vector([r["actual"] for r in results], [1, 0, 1, 4, 10, 0, 90])

        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "castudio-runtime"))
        self.addCleanup(sys.path.pop, 0)
        from castudio_runtime.scene.preview import _tessellate
        import numpy as np
        p, n, indices = _tessellate(ring)
        triangles = indices.reshape(-1, 3)
        x, y, z = p[triangles].transpose(1, 0, 2)
        self.assertTrue(np.allclose(np.linalg.norm(n, axis=1), 1))
        self.assertTrue((np.einsum("ij,ikj->ik", np.cross(y-x, z-x), n[triangles]) > 0).all())

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="castudio-cad-test-"))

    def tearDown(self):
        self.assertTrue(self.root.resolve().is_relative_to(Path(tempfile.gettempdir()).resolve()))
        shutil.rmtree(cad.disk_path(self.root))

    def check_vector(self, actual, expected):
        for got, want in zip(actual, expected):
            self.assertAlmostEqual(got, want, places=6)

    def test_box_properties_source_and_identical_comparison(self):
        source = write_step(box(), self.root / "box.step")
        record = cad.inspect(source, self.root / "out", source)
        s = record["summary"]
        self.assertTrue(s["material_valid"])
        self.assertEqual(s["solid_count"], 1)
        self.assertAlmostEqual(s["material_volume_mm3"], 24)
        self.assertAlmostEqual(s["surface_area_mm2"], 52)
        self.check_vector(s["centroid_mm"], [1, 1.5, 2])
        self.check_vector(s["bbox_mm"]["size"], [2, 3, 4])
        self.assertEqual(s["bodies"][0]["id_scope"], "source-file")
        self.assertEqual(record["source"]["sha256"], hashlib.sha256(source.read_bytes()).hexdigest())
        self.assertEqual(record["comparison"]["status"], "succeeded")
        self.assertAlmostEqual(record["comparison"]["missing_volume_mm3"], 0)
        self.assertAlmostEqual(record["comparison"]["excess_volume_mm3"], 0)
        self.assertEqual(record["comparison"]["exported_files"], {})
        self.assertNotIn(str(self.root), json.dumps(record))
        self.assertEqual(json.loads((self.root / "out/inspection.json").read_text(encoding="utf-8")), record)
        with self.assertRaises(FileExistsError):
            cad.inspect(source, self.root / "out")

    def test_inches_translate_to_millimetres(self):
        source = write_step(box(25.4, 50.8, 76.2), self.root / "inch.step", "INCH")
        record = cad.inspect(source, self.root / "out")
        self.assertIn("INCH", [v.upper() for v in record["source"]["input_units"]])
        self.assertTrue(record["summary"]["material_valid"])
        self.check_vector(record["summary"]["bbox_mm"]["size"], [25.4, 50.8, 76.2])
        self.assertAlmostEqual(record["summary"]["material_volume_mm3"], 25.4 * 50.8 * 76.2, places=5)

    def test_overlap_union_not_sum(self):
        source = write_step(compound(box(), box(shift=1)), self.root / "overlap.step")
        s = cad.inspect(source, self.root / "out")["summary"]
        self.assertTrue(s["material_valid"])
        self.assertEqual(s["solid_count"], 2)
        self.assertAlmostEqual(s["raw_solid_volume_sum_mm3"], 48)
        self.assertAlmostEqual(s["material_volume_mm3"], 36)
        self.assertAlmostEqual(s["overlap_volume_mm3"], 12)
        self.check_vector(s["centroid_mm"], [1.5, 1.5, 2])

    def test_translation_and_added_removed_material(self):
        baseline = write_step(box(), self.root / "baseline.step")
        shifted = write_step(box(shift=1), self.root / "shifted.step")
        changed = cad.inspect(shifted, self.root / "shifted-out", baseline)["comparison"]
        self.assertEqual(changed["status"], "succeeded")
        self.assertAlmostEqual(changed["missing_volume_mm3"], 12)
        self.assertAlmostEqual(changed["excess_volume_mm3"], 12)
        self.assertAlmostEqual(changed["volume_delta_mm3"], 0)
        self.assertAlmostEqual(changed["centroid_distance_mm"], 1)
        for key, name in changed["exported_files"].items():
            artifact = self.root / "shifted-out" / name
            _, model = cad.load_step(artifact)
            self.assertAlmostEqual(cad.summarize_model(model)["material_volume_mm3"], 12)
            self.assertEqual(changed["artifact_sha256"][name], hashlib.sha256(artifact.read_bytes()).hexdigest())
        larger = write_step(box(3, 3, 4), self.root / "larger.step")
        added = cad.inspect(larger, self.root / "added", baseline)["comparison"]
        removed = cad.inspect(baseline, self.root / "removed", larger)["comparison"]
        self.assertEqual(added["status"], "succeeded")
        self.assertEqual(removed["status"], "succeeded")
        self.assertAlmostEqual(added["missing_volume_mm3"], 0)
        self.assertAlmostEqual(added["excess_volume_mm3"], 12)
        self.assertAlmostEqual(removed["missing_volume_mm3"], 12)
        self.assertAlmostEqual(removed["excess_volume_mm3"], 0)
        self.assertEqual(set(added["exported_files"]), {"excess_material"})
        self.assertEqual(set(removed["exported_files"]), {"missing_material"})

    def test_shell_and_union_failure_never_claim_material(self):
        shell = cad._shapes(box(), TopAbs_SHELL)[0]
        source = write_step(shell, self.root / "shell.step")
        record = cad.inspect(source, self.root / "out")
        self.assertFalse(record["summary"]["material_valid"])
        self.assertIsNone(record["summary"]["material_volume_mm3"])
        self.assertIsNone(record["summary"]["centroid_mm"])
        solid = write_step(box(), self.root / "box.step")
        compared = cad.inspect(solid, self.root / "comparison", source)["comparison"]
        self.assertEqual(compared["status"], "unavailable")
        _, model = cad.load_step(solid)
        with patch.object(model, "_material_union", side_effect=RuntimeError("forced failure")):
            summary = cad.summarize_model(model)
        self.assertFalse(summary["material_valid"])
        self.assertIsNone(summary["material_volume_mm3"])
        self.assertTrue(summary["warnings"])

    def test_curved_thin_rings_against_analytical_volume(self):
        outer_radius, inner_radius, height, count = 500.0, 499.9, 2.0, 6
        def cylinders(radius):
            return compound(*(BRepPrimAPI_MakeCylinder(
                gp_Ax2(gp_Pnt(0, 0, i * 10), gp_Dir(0, 0, 1)), radius, height
            ).Shape() for i in range(count)))
        baseline = write_step(cylinders(inner_radius), self.root / "inner.step")
        source = write_step(cylinders(outer_radius), self.root / "outer.step")
        result = cad.inspect(source, self.root / "rings", baseline)["comparison"]
        # Factor the radius difference rather than subtracting two large squared
        # radii: this is the analytic annular volume, independent of GProp.
        expected = count * math.pi * (outer_radius - inner_radius) * (outer_radius + inner_radius) * height
        self.assertEqual(result["status"], "succeeded")
        self.assertAlmostEqual(result["missing_volume_mm3"], 0)
        self.assertAlmostEqual(result["excess_volume_mm3"], expected, delta=expected * 1e-9)
        self.assertAlmostEqual(result["volume_delta_mm3"], expected, delta=expected * 1e-9)
        self.assertEqual(result["volume_integration"]["method"], "adaptive_gauss")
        self.assertLessEqual(result["volume_integration"]["maximum_estimated_relative_error"], 1e-10)
        check = result["export_validation"]["excess_material.step"]
        self.assertAlmostEqual(check["material_volume_mm3"], expected, delta=expected * 1e-9)
        self.assertTrue(check["material_valid"])

    def test_long_unicode_paths_with_comparison_exports(self):
        folder = self.root
        while len(str(folder)) < 290:
            folder /= "long-project-directory"
        cad.disk_path(folder).mkdir(parents=True)
        baseline = write_step(box(), folder / "基准.step")
        source = write_step(box(shift=1), folder / "改参蒙皮.step")
        record = cad.inspect(source, folder / "检查结果", baseline)
        self.assertEqual(record["source"]["name"], "改参蒙皮.step")
        self.assertEqual(record["comparison"]["status"], "succeeded")
        self.assertTrue(cad.disk_path(folder / "检查结果/missing_material.step").is_file())

    @unittest.skipUnless(os.environ.get("CASTUDIO_CAD_TEST_CURRENT") and os.environ.get("CASTUDIO_CAD_TEST_BASELINE"), "real cylinder paths not configured")
    def test_actual_modified_cylinder_against_default(self):
        result = cad.inspect(os.environ["CASTUDIO_CAD_TEST_CURRENT"], self.root / "cylinder", os.environ["CASTUDIO_CAD_TEST_BASELINE"])
        self.assertTrue(result["summary"]["material_valid"])
        self.assertTrue(result["baseline"]["summary"]["material_valid"])
        self.assertEqual(result["summary"]["solid_count"], 1)
        self.assertEqual(result["comparison"]["status"], "succeeded")
        self.assertGreater(result["comparison"]["excess_volume_mm3"], 0)
        self.assertGreater(result["summary"]["material_volume_mm3"], result["baseline"]["summary"]["material_volume_mm3"])
        for validation in result["comparison"]["export_validation"].values():
            self.assertTrue(validation["material_valid"])
            self.assertLessEqual(validation["relative_error"], 1e-9)
        self.check_vector(result["summary"]["bbox_mm"]["size"], [1000, 1000, 500])
        print("CYLINDER_ACCEPTANCE=" + json.dumps({"source": result["source"], "baseline": result["baseline"]["sha256"], "volume_mm3": result["summary"]["material_volume_mm3"], "comparison": result["comparison"]}))


if __name__ == "__main__":
    unittest.main(verbosity=2)
