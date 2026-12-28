"""The repacker runs on the build host without importing the Windows wheel."""

import base64
import csv
import hashlib
import io
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from repack_cadflow import DIST, RECORD, TAG, WHEEL, repack


class WheelTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bundle = self.root / "bundle"
        self.source = self.root / "cadflow"
        self.bundle.mkdir()
        (self.source / "_engine").mkdir(parents=True)
        self.base = self.bundle / f"{DIST}-{TAG}.whl"
        self.preserved = {
            "cadflow/cadflow_core.dll": b"\0native",
            "cadflow/TKernel.dll": b"\xffOCCT",
            "cadflow/include/cadflow_core.h": b"header",
            f"{DIST}.dist-info/METADATA": b"Name: cadflow\nVersion: 0.2.0\n",
        }
        with zipfile.ZipFile(self.base, "w") as z:
            for path, data in self.preserved.items():
                z.writestr(path, data)
            z.writestr("cadflow/__init__.py", b"")
            z.writestr("cadflow/_engine/graph.py", b"old = 1")
            z.writestr(WHEEL, f"Wheel-Version: 1.0\nRoot-Is-Purelib: false\nTag: {TAG}\n\n")
            z.writestr(RECORD, "old")
        (self.source / "__init__.py").write_bytes(b"from .design import design_record")
        (self.source / "design.py").write_bytes(b"def design_record(): return 2")
        (self.source / "_engine/graph.py").write_bytes(b"new = 2")
        (self.source / "debug.dll").write_bytes(b"not a build input")

    def test_stage_and_replace(self):
        candidate = repack(self.source, self.bundle, self.root / "stage", "1design2")
        self.assertTrue(self.base.exists())
        self.assertEqual(candidate.name, f"{DIST}-1design2-{TAG}.whl")
        with zipfile.ZipFile(candidate) as z:
            for name, data in self.preserved.items():
                self.assertEqual(z.read(name), data)
            for f in self.source.rglob("*.py"):
                self.assertEqual(z.read(f.relative_to(self.root).as_posix()), f.read_bytes())
            self.assertNotIn("cadflow/debug.dll", z.namelist())
            self.assertIn(b"Build: 1design2\n", z.read(WHEEL))
            rows = list(csv.reader(io.StringIO(z.read(RECORD).decode())))
            self.assertEqual([row[0] for row in rows], z.namelist())
            self.assertEqual(rows[-1], [RECORD, "", ""])
            for name, digest, size in rows[:-1]:
                data = z.read(name)
                self.assertEqual(int(size), len(data))
                self.assertEqual(digest, "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("="))

        published = repack(self.source, self.bundle, self.bundle, "1design2")
        self.assertEqual(list(self.bundle.iterdir()), [published])
        self.assertEqual(published.read_bytes(), candidate.read_bytes())
        newer = repack(self.source, self.bundle, self.bundle, "2")
        self.assertEqual(list(self.bundle.iterdir()), [newer])
        with zipfile.ZipFile(newer) as z:
            self.assertEqual(z.read(WHEEL).count(b"Build:"), 1)
            self.assertIn(b"Build: 2\n", z.read(WHEEL))

    def test_rejects_incomplete_or_ambiguous_inputs_before_replacing(self):
        original = self.base.read_bytes()
        for build in ("design2", "1-x", "../1"):
            with self.assertRaises(ValueError):
                repack(self.source, self.bundle, self.bundle, build)
        with self.assertRaises(ValueError):
            repack(self.source, self.bundle, self.bundle / "stage", "1")
        (self.source / "design.py").write_bytes(b"def bad(")
        with self.assertRaises(SyntaxError):
            repack(self.source, self.bundle, self.bundle, "1")
        (self.source / "_engine/graph.py").unlink()
        with self.assertRaisesRegex(ValueError, "graph.py"):
            repack(self.source, self.bundle, self.bundle, "1")
        (self.source / "design.py").unlink()
        with self.assertRaisesRegex(ValueError, "design.py"):
            repack(self.source, self.bundle, self.bundle, "1")
        self.assertEqual(list(self.bundle.iterdir()), [self.base])
        self.assertEqual(self.base.read_bytes(), original)
        (self.bundle / "extra.whl").touch()
        with self.assertRaisesRegex(ValueError, "Expected one"):
            repack(self.source, self.bundle, self.bundle, "1")


if __name__ == "__main__":
    unittest.main()
