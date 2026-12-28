"""A quoted dimension must identify the measured geometry independently of its value."""
import math
import unittest

from test_feature_recheck import diameter, inspect, plate
from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
from OCP.TopAbs import TopAbs_FACE
from OCP.TopExp import TopExp
from OCP.TopTools import TopTools_IndexedMapOfShape
from OCP.gp import gp_Ax1, gp_Dir, gp_Pnt, gp_Trsf


def judged(kind, row, target, **selection):
    return dict(kind=kind, confirmed=True, target=target, tolerance=0.0001, evidence=row, toleranceSource=row, **selection)


class ConfirmedGeometryTests(unittest.TestCase):
    def test_same_annotation_in_ordinary_mode_keeps_an_actual_failure(self):
        model = plate((15, 9), (60, 6))
        row = "安装孔 · 直径 6 mm"
        check = dict(diameter(model, row), confirmed=False)
        self.assertEqual(inspect(model, check)["checks"][0]["status"], "fail")

    def test_two_subjects_cannot_reuse_one_face(self):
        model = plate((15, 6))
        a = diameter(model, "安装孔 · 直径 6 mm")
        b = diameter(model, "定位孔 · 直径 6 mm")
        self.assertEqual([r["status"] for r in inspect(model, a, b)["checks"]], ["unknown", "unknown"])

    def test_uniform_dimensions_and_undirected_pitch(self):
        model = plate((15, 6), (60, 6))
        a, b = [r["face"] for r in inspect(model)["faces"] if r.get("bore_candidate")]
        checks = [diameter(model, "安装孔 · 直径 6 mm"),
                  judged("alignment", "沿X孔距 45 mm", 45, a=b, b=a, axis="x")]
        self.assertEqual([r["status"] for r in inspect(model, *checks)["checks"]], ["pass", "pass"])
        for label in ["水平间距", "左右孔距", "水平孔距", "horizontal hole spacing"]:
            check = judged("alignment", label + " 45 mm", 45, a=b, b=a, axis="x")
            result = inspect(model, check)["checks"][0]
            self.assertEqual(result["status"], "unknown")
            self.assertTrue(result["reviewOnly"])
            self.assertNotIn("reviewOnly", inspect(model, dict(check, axis="y"))["checks"][0])
        for label in ["沿X孔距", "水平孔距", "X向孔距", "横向孔距", "轴向X 孔距", "X向间距", "左右孔距",
                      "X向孔间距", "水平间距", "hole spacing in X direction"]:
            check = judged("axis_distance", label + " 45 mm", 45, a=a, b=b)
            self.assertEqual(inspect(model, check)["checks"][0]["status"], "unknown")
        planes = [r for r in inspect(model)["faces"] if r["surface"] == "GeomAbs_Plane"]
        ends = [r["face"] for r in planes if r["bbox_mm"]["max"][2] - r["bbox_mm"]["min"][2] < 1e-6]
        thickness = judged("plane_distance", "底板 · 厚度 8 mm", 8, a=ends[0], b=ends[1])
        self.assertEqual(inspect(model, thickness)["checks"][0]["status"], "pass")
        pending = judged("plane_distance", "凸台 · 沿Z轴高度 8 mm", 8, a=ends[0], b=ends[1])
        conflict = dict(pending, evidence="凸台 · 沿Z轴高度 9 mm", target=9)
        unresolved, mismatch = inspect(model, pending, conflict)["checks"]
        self.assertEqual((unresolved["status"], unresolved["reviewOnly"]), ("unknown", True))
        self.assertNotIn("reviewOnly", mismatch)

    def test_other_bore_cannot_satisfy_or_disprove_registration(self):
        model = plate((15, 9), (60, 6))
        first, other = sorted((r for r in inspect(model)["faces"] if r.get("bore_candidate")), key=lambda r: r["origin_mm"][0])
        row = "安装孔 · 直径 6 mm"
        located = row + "【轴过点 15,20,0】"
        result = inspect(model, judged("diameter", row, 6, a=other["face"], binding="unique"),
                         judged("diameter", located, 6, a=other["face"]),
                         judged("diameter", located, 6, a=first["face"]))
        self.assertEqual([item["status"] for item in result["checks"]], ["unknown", "unknown", "fail"])
        single = plate((15, 6))
        self.assertEqual(inspect(single, diameter(single, row))["checks"][0]["binding"], "unique")

    def test_free_origin_is_not_a_datum(self):
        model = plate((15, 6), (60, 6))
        top = next(f["face"] for f in inspect(model)["faces"] if abs(f["bbox_mm"]["min"][2] - 8) < 1e-6)
        ray = dict(a=top, origin=[30, 5, 53], direction=[0, 0, -1])
        items = inspect(model, judged("profile", "孔距 · 45 mm", 45, **ray),
                        judged("normal_angle", "夹角 0°", 0, normal=[0, 0, 1], **ray))["checks"]
        self.assertEqual([r["actual"] for r in items], [45, 0])
        self.assertEqual([r["status"] for r in items], ["unknown", "unknown"])

    def test_pitch_and_projection_are_distinct_on_a_rotated_plate(self):
        root, _ = plate((15, 6), (60, 6))
        rotation = gp_Trsf()
        rotation.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(0, 0, 1)), .6)
        transform = BRepBuilderAPI_Transform(root, rotation, True)
        indexed = TopTools_IndexedMapOfShape()
        TopExp.MapShapes_s(transform.Shape(), TopAbs_FACE, indexed)
        model = transform.Shape(), [indexed.FindKey(i + 1) for i in range(indexed.Extent())]
        a, b = [r["face"] for r in sorted((r for r in inspect(model)["faces"] if r.get("bore_candidate")),
                                         key=lambda r: r["origin_mm"][0])]
        row = "孔距 · 45 mm"
        items = inspect(model, judged("axis_distance", row, 45, a=a, b=b),
                        judged("alignment", row, 45, a=a, b=b, axis="x"),
                        judged("alignment", "沿 X 轴孔距 · 37.1401 mm", 37.1401, a=a, b=b, axis="x"))["checks"]
        self.assertAlmostEqual(items[1]["actual"], 45 * math.cos(.6))
        self.assertEqual([r["status"] for r in items], ["pass", "unknown", "pass"], items)


if __name__ == "__main__":
    unittest.main()
