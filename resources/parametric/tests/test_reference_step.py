"""Round-trip reference geometry through the bundled STEP kernel."""
import json
import math
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_cad_inspect import box, compound, write_step
from reference_step import analyze_step, analyze_reference_step, _full_inward_sweep
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder
from OCP.BRepTools import BRepTools_ReShape
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.GeomAbs import GeomAbs_Plane
from OCP.STEPControl import STEPControl_Reader
from OCP.TopAbs import TopAbs_FACE
from OCP.TopoDS import TopoDS
import cad_inspect as cad
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPCAFControl import STEPCAFControl_Writer
from OCP.STEPControl import STEPControl_AsIs
from OCP.TCollection import TCollection_ExtendedString
from OCP.TDocStd import TDocStd_Document
from OCP.TopLoc import TopLoc_Location
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from OCP.gp import gp_Ax2, gp_Dir, gp_Pln, gp_Pnt, gp_Trsf, gp_Vec


class ReferenceStepTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "private-name.STP"

    def test_inch_box(self):
        result = analyze_step(write_step(box(25.4, 50.8, 76.2), self.path, "INCH"))
        self.assertNotIn("private-name", json.dumps(result))
        self.assertIn("INCH", [unit.upper() for unit in result["source"]["input_units"]])
        summary = result["summary"]
        self.assertAlmostEqual(summary["bbox_mm"]["size"][0], 25.4)
        self.assertAlmostEqual(summary["material_volume_mm3"], 25.4 * 50.8 * 76.2)
        self.assertEqual(result["topology"]["surface_counts"], {"Plane": 6})
        self.assertFalse(result["truncated"])

    def test_unknown_unit_text_is_not_exposed_or_trusted(self):
        write_step(box(), self.path, "INCH")
        self.path.write_bytes(self.path.read_bytes().replace(b"'INCH'", b"'private/length'"))
        result = analyze_step(self.path)
        self.assertNotIn("private/length", json.dumps(result))
        self.assertFalse(result["source"]["units_confirmed"])
        self.assertIsNone(result["summary"]["material_volume_mm3"])
        self.assertTrue(result["warnings"])

    def test_free_sheet(self):
        sheet = BRepBuilderAPI_MakeFace(gp_Pln(gp_Pnt(), gp_Dir(0, 0, 1)), 0, 4, 0, 5).Face()
        result = analyze_step(write_step(sheet, self.path))
        self.assertEqual(result["topology"]["free_face_count"], 1)
        self.assertAlmostEqual(result["summary"]["surface_area_mm2"], 20)
        self.assertIsNone(result["summary"]["material_volume_mm3"])

    def test_bore_is_only_an_inference(self):
        tool = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(5, 5, -1), gp_Dir(0, 0, 1)), 2, 6).Shape()
        result = analyze_step(write_step(BRepAlgoAPI_Cut(box(10, 10, 4), tool).Shape(), self.path))
        cylinder, = result["cylinders"]
        self.assertAlmostEqual(cylinder["radius_mm"], 2)
        self.assertNotIn("bore_candidate", cylinder)
        self.assertEqual(result["inferences"]["bore_candidate_faces"], [cylinder["face"]])

    def test_radial_bore_has_nonflat_rims(self):
        shaft = BRepPrimAPI_MakeCylinder(10, 30).Shape()
        cutter = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(0, -15, 15), gp_Dir(0, 1, 0)), 2, 30).Shape()
        result = analyze_step(write_step(BRepAlgoAPI_Cut(shaft, cutter).Shape(), self.path))
        self.assertTrue(result["summary"]["valid_brep"])
        self.assertEqual(result["inferences"]["bore_candidate_group_count"], 0)
        self.assertEqual(result["inferences"]["excluded_full_inward_groups"]["nonflat_or_trimmed_rim"], 1)

    def test_invalid_neighbor_does_not_suppress_valid_owner(self):
        tool = BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(5, 5, -1), gp_Dir(0, 0, 1)), 2, 6).Shape()
        drilled = BRepAlgoAPI_Cut(box(10, 10, 4), tool).Shape()
        write_step(drilled, self.path)
        # Remove a planar face after transfer so STEP healing cannot repair the open solid.
        reshape = BRepTools_ReShape()
        reshape.Remove(next(f for f in cad._shapes(drilled, TopAbs_FACE)
                            if BRepAdaptor_Surface(TopoDS.Face_s(f)).GetType() == GeomAbs_Plane))
        damaged = reshape.Apply(drilled)
        reader = Mock(wraps=STEPControl_Reader())
        with patch("reference_step.STEPControl_Reader", return_value=reader):
            reader.OneShape.return_value = compound(damaged, drilled)
            shared = analyze_step(self.path)
        self.assertEqual(shared["inferences"]["excluded_full_inward_groups"]["no_unique_solid"], 1)

        move = gp_Trsf()
        move.SetTranslation(gp_Vec(-20, 0, 0))
        mixed = compound(damaged.Moved(TopLoc_Location(move)), *[box(shift=20 + i * 4) for i in range(7)], drilled)
        reader = Mock(wraps=STEPControl_Reader())
        reader.OneShape.return_value = mixed
        with patch("reference_step.STEPControl_Reader", return_value=reader):
            result = analyze_step(self.path)
        self.assertFalse(result["summary"]["valid_brep"])
        self.assertIsNone(result["summary"]["material_volume_mm3"])
        self.assertEqual(result["inferences"]["bore_candidate_group_count"], 1)
        self.assertEqual(result["inferences"]["excluded_full_inward_groups"]["invalid_owner"], 1)
        self.assertEqual(result["cylinder_groups"]["examples"][0]["body"], 8)

    def test_repeated_component(self):
        doc = TDocStd_Document(TCollection_ExtendedString("XCAF"))
        tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
        root = tool.NewShape()
        part = tool.AddShape(box(), False)
        for x in (0, 10):
            trsf = gp_Trsf()
            trsf.SetTranslation(gp_Vec(x, 0, 0))
            tool.AddComponent(root, part, TopLoc_Location(trsf))
        tool.UpdateAssemblies()
        writer = STEPCAFControl_Writer()
        self.assertTrue(writer.Transfer(doc, STEPControl_AsIs))
        self.assertEqual(writer.Write(str(self.path)), IFSelect_RetDone)
        result = analyze_step(self.path)
        first, second = result["assembly"]["product_links"]
        self.assertNotEqual(first["usage"], second["usage"])
        self.assertIsNotNone(first["child"])
        self.assertEqual(first["child"], second["child"])
        self.assertEqual(result["summary"]["solid_count"], 2)
        self.assertAlmostEqual(result["summary"]["bbox_mm"]["size"][0], 12)
        self.assertIsNone(result["summary"]["material_volume_mm3"])

    def test_rotated_split_bore(self):
        shape = box(10, 10, 4)
        for angle in (0.37, 0.37 + math.pi):
            frame = gp_Ax2(gp_Pnt(5, 5, -1), gp_Dir(0, 0, 1), gp_Dir(math.cos(angle), math.sin(angle), 0))
            half = BRepPrimAPI_MakeCylinder(frame, 2, 6, math.pi).Shape()
            shape = BRepAlgoAPI_Cut(shape, half).Shape()
        result, root = analyze_reference_step(write_step(shape, self.path))
        self.assertFalse(root.IsNull())
        self.assertEqual(len(result["cylinders"]), 2)
        self.assertEqual(result["inferences"]["bore_candidate_groups"], [0])
        self.assertEqual(result["inferences"]["bore_candidate_faces"], [])
        self.assertEqual(result["cylinder_groups"]["examples"][0]["inward"], 2)

    def test_noncomplementary_arcs(self):
        first = (0, True, True, 0, math.pi)
        for other in [(1, True, True, 0, math.pi), (1, True, True, math.pi / 2, math.pi),
                      (1, True, True, math.pi, math.pi / 2), (1, False, True, math.pi, math.pi)]:
            self.assertFalse(_full_inward_sweep([first, other]))

    def test_complementary_halves_in_different_solids(self):
        halves = []
        for sign in (1, -1):
            frame = gp_Ax2(gp_Pnt(5, 5, -1), gp_Dir(0, 0, 1), gp_Dir(sign, 0, 0))
            half = BRepPrimAPI_MakeCylinder(frame, 2, 6, math.pi).Shape()
            halves.append(BRepAlgoAPI_Cut(box(10, 10, 4), half).Shape())
        result = analyze_step(write_step(compound(*halves), self.path))
        self.assertEqual(result["cylinder_groups"]["group_count"], 2)
        self.assertEqual(result["inferences"]["bore_candidate_group_count"], 0)

    def test_different_axial_scopes(self):
        shape = box(10, 10, 8)
        for sign, z in [(1, -1), (-1, 5)]:
            frame = gp_Ax2(gp_Pnt(5, 5, z), gp_Dir(0, 0, 1), gp_Dir(sign, 0, 0))
            half = BRepPrimAPI_MakeCylinder(frame, 2, 4, math.pi).Shape()
            shape = BRepAlgoAPI_Cut(shape, half).Shape()
        result = analyze_step(write_step(shape, self.path))
        self.assertEqual(result["cylinder_groups"]["group_count"], 2)
        self.assertEqual(result["inferences"]["bore_candidate_group_count"], 0)

    def test_bounded_external_cylinders(self):
        shapes = [BRepPrimAPI_MakeCylinder(gp_Ax2(gp_Pnt(i * 4, 0, 0), gp_Dir(0, 0, 1)), 1 if i < 17 else 1.5, 4).Shape()
                  for i in range(20)]
        result = analyze_step(write_step(compound(*shapes), self.path))
        self.assertEqual(result["topology"]["surface_counts"]["Cylinder"], 20)
        self.assertEqual([g["radius_mm"] for g in result["cylinder_groups"]["examples"][:2]], [1, 1.5])
        self.assertFalse(result["inferences"]["bore_candidate_faces"])
        self.assertIn("bodies", result["truncated"])
        self.assertIn("cylinders", result["truncated"])
        self.assertLessEqual(len(json.dumps(result, allow_nan=False).encode()), 12000)


if __name__ == "__main__":
    unittest.main()
