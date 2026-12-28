"""Run via FreeCADCmd from the native export integration test."""
from pathlib import Path
import math
import FreeCAD as App
import Part

root = Path.cwd()
V = App.Vector
if not (root/"plate.FCStd").exists():
    plate = Part.makeBox(154,92,7,V(-77,-46,0))
    for x in (-40,40):
        plate = plate.cut(Part.makeCylinder(6,9,V(x,0,-1)))
    plate.exportStep(str(root/"plate.step"))
    stock = Part.makeCylinder(40,30)
    stock.exportStep(str(root/"cylinder.step"))
    stock.cut(Part.makeCylinder(10,32,V(0,0,-1))).exportStep(str(root/"bored.step"))
    rings = [Part.Wire([Part.makeCircle(r,V(0,0,z))]) for z,r in [(0,30),(30,18),(60,30)]]
    Part.makeLoft(rings,False).exportStep(str(root/"loft.step"))
    Part.makeLoft(rings,True).exportStep(str(root/"solid.step"))
    Part.makeSphere(10).exportStep(str(root/"sphere.step"))
else:
    for name in ["cylinder","bored"]:
        doc = App.openDocument(str(root/(name+".FCStd")))
        doc.Sketch.setDatum("OuterDiameter", App.Units.Quantity("90 mm"))
        doc.Pad.Length = 45
        if name == "bored":
            assert "中心通孔" in doc.Hole.Label
            doc.Hole.Diameter = 24
        doc.recompute()
        assert doc.Body.Shape.isValid()
        assert abs(doc.Body.Shape.Volume - math.pi*45*(45**2-(12**2 if name=="bored" else 0))) < 1e-4
        App.closeDocument(doc.Name)
    doc = App.openDocument(str(root/"plate.FCStd"))
    assert "R01 C01" in doc.Hole.Label and "R01 C02" in doc.Hole001.Label
    assert doc.Sketch.getDatum("PlateWidth").Value == 92
    assert doc.Centers.getDatum("CenterX").Value == 37
    assert doc.Pad.Length.Value == 7
    assert doc.Hole.Diameter.Value == doc.Hole001.Diameter.Value == 12
    doc.Hole.Diameter = 18
    doc.recompute()
    doc.saveAs(str(root/"edited.FCStd"))
    App.closeDocument(doc.Name)
    doc = App.openDocument(str(root/"edited.FCStd"))
    assert doc.Hole.Diameter.Value == 18 and doc.Hole001.Diameter.Value == 12
    assert doc.Body.Shape.isValid()
    volume = doc.Body.Shape.Volume
    assert abs(volume - 7*(154*92-math.pi*(81+36))) < 1e-4
    doc.Pad.Length = 11
    doc.recompute()
    assert abs(doc.Body.Shape.Volume-volume*11/7)<1e-4
    App.closeDocument(doc.Name)
    doc = App.openDocument(str(root/"loft.FCStd"))
    assert "中间截面" in doc.Section001.Label
    initial = doc.Loft.Shape.Area
    assert abs(doc.Section001.Radius.Value-18)<1e-5
    doc.Section001.Radius = 24
    doc.recompute()
    doc.saveAs(str(root/"reshaped.FCStd"))
    App.closeDocument(doc.Name)
    doc = App.openDocument(str(root/"reshaped.FCStd"))
    area = doc.Loft.Shape.Area
    assert doc.Section001.Radius.Value == 24 and doc.Loft.Shape.isValid() and abs(initial-area)>1
    App.closeDocument(doc.Name)
    doc = App.openDocument(str(root/"solid.FCStd"))
    original = doc.Loft.Shape.Volume
    doc.Section001.Radius = 24
    doc.recompute()
    assert doc.Loft.Shape.isValid() and len(doc.Loft.Shape.Solids)==1 and doc.Loft.Shape.Volume>original
    (root/"verified.txt").write_text(f"plate={volume} loft={initial} -> {area} solid={original} -> {doc.Loft.Shape.Volume}")
    App.closeDocument(doc.Name)
