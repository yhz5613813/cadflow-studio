"""Exercise the shipped offscreen renderer on a real flange with three holes."""
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeFace
from OCP.gp import gp_Dir, gp_Pln, gp_Pnt
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader
from PIL import Image, ImageChops

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from reference_views import render_reference_views

STEP = Path(__file__).resolve().parents[3] / "tests/fixtures/stepped-boss.step"


class ReferenceViewsTest(unittest.TestCase):
    def test_flange_projections(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "views.png"
            reader = STEPControl_Reader()
            self.assertEqual(reader.ReadStream("reference.step", io.BytesIO(STEP.read_bytes())), IFSelect_RetDone)
            self.assertGreater(reader.TransferRoots(), 0)
            render_reference_views(reader.OneShape(), output)
            with Image.open(output) as image:
                self.assertEqual((image.format, image.size), ("PNG", (1600, 1200)))
                bounds = []
                for x, y in ((0, 0), (800, 0), (0, 600), (800, 600)):
                    tile = image.crop((x, y, x + 800, y + 550)).convert("L")
                    background = tile.crop((0, 0, 1, tile.height)).resize(tile.size)
                    left, top, right, bottom = ImageChops.difference(tile, background).point(lambda v: 255 if v > 10 else 0).getbbox()
                    bounds.append((right - left, bottom - top))
                iso, top, front, right = bounds
                self.assertGreater(top[1], iso[1])
                self.assertGreater(iso[1], front[1])
                self.assertGreater(front[0], right[0])
                self.assertAlmostEqual(front[1], right[1], delta=2)
                # The central bore is open from above and occluded from the front.
                gray = image.convert("L")
                self.assertAlmostEqual(gray.getpixel((1200, 300)), gray.getpixel((800, 300)), delta=3)
                self.assertLess(gray.getpixel((400, 900)), gray.getpixel((0, 900)) - 10)

    def test_edge_on_sheet(self):
        plane = gp_Pln(gp_Pnt(), gp_Dir(0, 0, 1))
        sheet = BRepBuilderAPI_MakeFace(plane, 0, 100, 0, 60).Shape()
        with tempfile.TemporaryDirectory() as folder:
            render_reference_views(sheet, Path(folder) / "sheet.png")

    def test_missing_right_view(self):
        with tempfile.TemporaryDirectory() as folder, patch("reference_views.render_shape_views_rpath") as render:
            output = Path(folder) / "views.png"
            frame = Image.linear_gradient("L").resize((1600, 1200)).convert("RGB")
            for point in ((400, 300), (1200, 300), (400, 900), (820, 1180)):
                frame.putpixel(point, (0, 0, 0))
            render.side_effect = lambda *args, **kwargs: frame.save(output)
            with self.assertRaisesRegex(ValueError, "right"):
                render_reference_views(object(), output)


if __name__ == "__main__":
    unittest.main()
