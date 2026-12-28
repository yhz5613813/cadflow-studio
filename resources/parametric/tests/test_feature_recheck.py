"""Cross-version face selection on STEP round trips, without the platform SDK."""
import io
import sys
import unittest
from pathlib import Path

from OCP.Bnd import Bnd_Box
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox, BRepPrimAPI_MakeCylinder
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_AsIs, STEPControl_Reader, STEPControl_Writer
from OCP.TopAbs import TopAbs_FACE
from OCP.TopExp import TopExp
from OCP.TopTools import TopTools_IndexedMapOfShape
from OCP.gp import gp_Ax2, gp_Dir, gp_Pnt

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from feature_checks import inspect_features


def plate(*holes, thickness=8., z=0.):
    shape = BRepPrimAPI_MakeBox(gp_Pnt(0, 0, z), 80., 40., thickness).Shape()
    for x, diameter in holes:
        axis = gp_Ax2(gp_Pnt(x, 20, -5), gp_Dir(0, 0, 1))
        shape = BRepAlgoAPI_Cut(shape, BRepPrimAPI_MakeCylinder(axis, diameter / 2, 30).Shape()).Shape()
    writer = STEPControl_Writer()
    assert writer.Transfer(shape, STEPControl_AsIs) == IFSelect_RetDone
    stream = io.BytesIO()
    assert writer.WriteStream(stream) == IFSelect_RetDone
    reader = STEPControl_Reader()
    stream.seek(0)
    assert reader.ReadStream("test.step", stream) == IFSelect_RetDone
    reader.TransferRoots()
    root = reader.OneShape()
    indexed = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(root, TopAbs_FACE, indexed)
    return root, [indexed.FindKey(i + 1) for i in range(indexed.Extent())]


def bbox(face):
    box = Bnd_Box()
    BRepBndLib.AddOptimal_s(face, box, False, False)
    bounds = box.Get()
    return {"min": bounds[:3], "max": bounds[3:]}


def inspect(model, *checks):
    root, faces = model
    return inspect_features(faces, bbox, checks, True, root)


def diameter(model, row):
    records = inspect(model)["faces"]
    a = next(r["face"] for r in records if r.get("bore_candidate") and r["origin_mm"][0] == 15)
    return dict(kind="diameter", a=a, target=6, tolerance=0.0001, evidence=row, toleranceSource=row, confirmed=True)


def carry(model, request):
    result = inspect(model, request)
    item = result["checks"][0]
    assert item["status"] == "pass", item
    anchors = {key: result["faces"][request[key]]["anchor"] for key in ("a", "b") if key in request}
    return {**request, **{key: 2**53 - 1 for key in anchors},
            "expect": dict(run="prior", sha256="a" * 64, anchors=anchors)}


class FeatureRecheckTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = plate((15, 6), (60, 6))
        cls.request = diameter(cls.base, "安装孔 · 直径 6 mm【轴过点 15,20,0】")
        cls.recheck = carry(cls.base, cls.request)

    def test_moved_past_unchanged_hole_and_legacy_numbers(self):
        old = self.request["a"]
        legacy = dict(self.request, expect=dict(faces=len(self.base[1]), surfaces=dict(a="GeomAbs_Cylinder")))
        result = inspect(plate((70, 9), (60, 6)), self.recheck, legacy)
        self.assertEqual(len(result["faces"]), len(self.base[1]))
        wrong = result["faces"][old]
        self.assertEqual((wrong["surface"], wrong["origin_mm"][0], wrong["radius_mm"]), ("GeomAbs_Cylinder", 60, 3))
        for item in result["checks"]:
            self.assertEqual(item["status"], "unknown")
            self.assertEqual(item["target"], 6)
            self.assertNotIn("face", item)
            self.assertNotIn("actual", item)
        self.assertIn("candidate faces", result["checks"][0]["reason"])

    def test_reordered_same_location_pass_and_out_of_tolerance(self):
        for d, status in [(6, "pass"), (9, "fail")]:
            root, faces = plate((60, 6), (15, d))
            result = inspect((root, faces[::-1]), self.recheck)
            item = result["checks"][0]
            self.assertEqual((item["status"], item["actual"], item["binding"]), (status, d, "located"))
            self.assertNotEqual(item["face"], self.request["a"])
            self.assertEqual(item["request"]["a"], item["face"])
            self.assertEqual(result["faces"][item["face"]]["origin_mm"][0], 15)

    def test_thickness_edit_preserves_unique_axis_but_not_disjoint_or_duplicate_faces(self):
        old = "GeomAbs_Cylinder:TopAbs_REVERSED:[(15.0, 20.0, 0), (15.0, 20.0, 8.0)]"
        prior = dict(self.recheck, expect=dict(self.recheck["expect"], anchors=dict(a=old)))
        for d, status in [(6, "pass"), (9, "fail")]:
            items = inspect(plate((15, d), (60, 6), thickness=12), self.recheck, prior)["checks"]
            for item in items:
                self.assertEqual((item["status"], item["actual"]), (status, d))
        displaced = plate((15, 6), z=10)
        item = inspect(displaced, self.recheck)["checks"][0]
        self.assertEqual(item["status"], "unknown")
        root, faces = self.base
        item = inspect((root, faces + displaced[1]), self.recheck)["checks"][0]
        self.assertEqual(item["status"], "unknown")
        self.assertIn("Ambiguous", item["reason"])

    def test_duplicate_axis_and_trim_with_different_diameters(self):
        root, faces = self.base
        extra = plate((15, 9))
        other = diameter(extra, "安装孔 · 直径 6 mm")["a"]
        result = inspect((root, faces + [extra[1][other]]), self.recheck)
        item = result["checks"][0]
        self.assertEqual(item["status"], "unknown")
        self.assertIn("Ambiguous", item["reason"])
        self.assertIsNone(result["faces"][self.request["a"]]["anchor"])
        self.assertIsNone(result["faces"][-1]["anchor"])

    def test_unique_must_still_bind_after_another_hole_appears(self):
        single = plate((15, 6))
        request = carry(single, diameter(single, "安装孔 · 直径 6 mm"))
        item = inspect(single, request)["checks"][0]
        self.assertEqual((item["status"], item["binding"]), ("pass", "unique"))
        for model in (self.base, plate((15, 6), (60, 9))):
            item = inspect(model, request)["checks"][0]
            self.assertEqual((item["status"], item["actual"]), ("unknown", 6))
            self.assertNotIn("binding", item)

    def test_both_axes_relocate_or_neither_is_measured(self):
        a = self.request["a"]
        b = next(r["face"] for r in inspect(self.base)["faces"] if r.get("bore_candidate") and r["face"] != a)
        row = "孔距 · 45 mm"
        request = carry(self.base, dict(kind="axis_distance", a=a, b=b, target=45, tolerance=0.0001,
                                        evidence=row, toleranceSource=row, confirmed=True))
        root, faces = self.base
        item = inspect((root, faces[::-1]), request)["checks"][0]
        self.assertEqual((item["status"], item["request"]["b"]), ("pass", len(faces) - b - 1))
        item = inspect(plate((15, 6), (65, 6)), request)["checks"][0]
        self.assertEqual(item["status"], "unknown")
        self.assertIn("anchor for b", item["reason"])
        self.assertNotIn("face", item)


if __name__ == "__main__":
    unittest.main()
