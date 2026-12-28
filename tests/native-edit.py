"""FreeCADCmd read-back test. Require the marker file even on exit code 0."""
from pathlib import Path
import FreeCAD as App
import Part

checks = []
for file in Path.cwd().glob("*.FCStd"):
    doc = App.openDocument(str(file))
    doc.recompute()
    assert all(obj.isValid() for obj in doc.Objects)
    tips = [o for o in doc.Objects if o.TypeId in ("Part::Cut","Part::Fuse","PartDesign::Body") and not o.InList]
    assert len(tips)==1, (file,tips)
    tip = tips[0]
    original = tip.Shape.Volume
    source = Part.read(str(file.with_suffix(".step")))
    assert abs(original-source.Volume)<original*1e-7
    if doc.getObject("Pad"):
        doc.Pad.Length = doc.Pad.Length.Value * 1.1
    else:
        tool = [o for o in doc.Objects if o.TypeId=="Part::Cylinder"][-1]
        tool.Radius = tool.Radius.Value * 0.9
    doc.recompute()
    assert all(obj.isValid() for obj in doc.Objects)
    assert tip.Shape.isValid() and len(tip.Shape.Solids)==1 and tip.Shape.Volume > original+1e-5
    checks.append(f"{file.stem} {len(doc.Objects)} objects {original:.4f} -> {tip.Shape.Volume:.4f}")
    App.closeDocument(doc.Name)
assert len(checks)>=2
Path("verified.txt").write_text("\n".join(checks),encoding="utf8")
