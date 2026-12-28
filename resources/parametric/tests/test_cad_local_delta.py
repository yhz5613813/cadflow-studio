"""Directional material bounds and separate local inspection evidence."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_cad_inspect import box, cad, write_step


class LocalDeltaTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.before = write_step(box(), self.root / "before.step")
        self.after = write_step(box(shift=1), self.root / "after.step")

    def test_equal_volume_different_ranges_and_protected_failure(self):
        probe = dict(kind="section", origin=[-1, 1, 1], direction=[1, 0, 0],
                     tolerance=0.01, evidence="section A", toleranceSource="drawing")
        checks = [dict(probe, role="target", depths=[2, 4]), dict(probe, role="protected", depths=[1, 3])]
        report = cad.inspect(self.after, self.root / "shift", self.before, checks)
        delta = report["comparison"]
        self.assertEqual(delta["status"], "succeeded")
        self.assertAlmostEqual(delta["volume_delta_mm3"], 0)
        for direction, start in (("missing", 0), ("excess", 2)):
            self.assertAlmostEqual(delta[direction + "_volume_mm3"], 12)
            bounds = delta[direction + "_bbox_mm"]
            for key, expected in (("min", [start, 0, 0]), ("max", [start + 1, 3, 4]), ("size", [1, 3, 4])):
                for value, wanted in zip(bounds[key], expected, strict=True):
                    self.assertAlmostEqual(value, wanted)
        self.assertEqual([(item["request"]["role"], item["status"]) for item in report["features"]["checks"]],
                         [("target", "pass"), ("protected", "fail")])

    def test_no_bounds_for_empty_or_failed_cuts(self):
        identical = cad.inspect(self.before, self.root / "same", self.before)["comparison"]
        self.assertEqual(identical["status"], "succeeded")
        with patch.object(cad, "_cut_material", side_effect=ValueError("cut failed")):
            failed = cad.inspect(self.after, self.root / "failed", self.before)["comparison"]
        self.assertEqual(failed["status"], "failed")
        for delta in (identical, failed):
            self.assertIsNone(delta["missing_bbox_mm"])
            self.assertIsNone(delta["excess_bbox_mm"])


if __name__ == "__main__":
    unittest.main()
