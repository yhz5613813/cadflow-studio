"""FreeCADCmd worker. Only geometry crosses the project boundary, never project Python."""
import json
import math
from pathlib import Path

import FreeCAD as App
import Part
import Sketcher

root = Path.cwd()
V = App.Vector
tol = 1e-5


def require(ok):
    if not ok:
        raise ValueError("unsupported geometry")


def plate(doc, source):
    b = source.BoundBox
    holes = []
    for face in source.Faces:
        surface = face.Surface
        if isinstance(surface, Part.Plane):
            continue
        require(isinstance(surface, Part.Cylinder) and abs(surface.Axis.z) > 0.99999999)
        c = surface.Center
        key = (c.x, c.y, surface.Radius)
        if not any(math.dist(key, h) < tol for h in holes):
            holes.append(key)
    outer = next((h for h in holes if abs(2*h[2]-b.XLength)<tol and abs(2*h[2]-b.YLength)<tol
                  and math.hypot(h[0]-b.Center.x,h[1]-b.Center.y)<tol), None)
    if outer:
        holes.remove(outer)
    require(len(holes) <= 128)
    area = math.pi*outer[2]**2 if outer else b.XLength*b.YLength
    require(abs(source.Volume - (area - sum(math.pi*r*r for x,y,r in holes))*b.ZLength) < tol*source.Volume)
    body = doc.addObject("PartDesign::Body", "Body")
    body.Label = "圆柱 · 孔位相对底面中心" if outer else "矩形板 · 孔位相对左下角"
    sketch = body.newObject("Sketcher::SketchObject", "Sketch")
    ox, oy = outer[:2] if outer else (b.XMin,b.YMin)
    sketch.Placement = App.Placement(V(ox,oy,b.ZMin), App.Rotation())
    if outer:
        sketch.Label = "01 底面圆 · 外径"
        sketch.addGeometry(Part.Circle(V(0,0,0),V(0,0,1),outer[2]))
        sketch.addConstraint(Sketcher.Constraint("Coincident",0,3,-1,1))
        sketch.renameConstraint(sketch.addConstraint(Sketcher.Constraint("Diameter",0,2*outer[2])), "OuterDiameter")
    else:
        sketch.Label = "01 底板轮廓 · 长度与宽度"
        corners = [V(0,0,0), V(b.XLength,0,0), V(b.XLength,b.YLength,0), V(0,b.YLength,0)]
        for i in range(4):
            sketch.addGeometry(Part.LineSegment(corners[i], corners[(i+1)%4]))
        for i in range(4):
            sketch.addConstraint(Sketcher.Constraint("Coincident",i,2,(i+1)%4,1))
            sketch.addConstraint(Sketcher.Constraint("Vertical" if i%2 else "Horizontal",i))
        sketch.addConstraint(Sketcher.Constraint("Coincident",0,1,-1,1))
        sketch.renameConstraint(sketch.addConstraint(Sketcher.Constraint("Distance",0,b.XLength)), "PlateLength")
        sketch.renameConstraint(sketch.addConstraint(Sketcher.Constraint("Distance",1,b.YLength)), "PlateWidth")
    pad = body.newObject("PartDesign::Pad","Pad")
    pad.Label = "02 拉伸 · 高度" if outer else "02 拉伸 · 板厚"
    pad.Profile = sketch
    pad.Length = b.ZLength
    sketch.Visibility = False
    doc.recompute()
    last = pad
    xs = sorted({round(h[0], 5) for h in holes})
    ys = sorted({round(h[1], 5) for h in holes})
    for x,y,r in sorted(holes, key=lambda h: (round(h[1], 5), h[0])):
        address = f"R{ys.index(round(y,5))+1:02d} C{xs.index(round(x,5))+1:02d}"
        center = body.newObject("Sketcher::SketchObject","Centers")
        centered = outer and math.hypot(x-ox,y-oy)<tol
        center.Label = "中心定位 · 同轴" if centered else f"{address} 定位 · CenterX / CenterY"
        center.Placement = App.Placement(V(ox,oy,b.ZMin),App.Rotation())
        center.setExpression("Placement.Base.z", "Pad.Length + (%s mm)" % b.ZMin)
        center.addGeometry(Part.Circle(V(x-ox,y-oy,0),V(0,0,1),r))
        if centered:
            center.addConstraint(Sketcher.Constraint("Coincident",0,3,-1,1))
        else:
            center.renameConstraint(center.addConstraint(Sketcher.Constraint("DistanceX",0,3,x-ox)), "CenterX")
            center.renameConstraint(center.addConstraint(Sketcher.Constraint("DistanceY",0,3,y-oy)), "CenterY")
        hole = body.newObject("PartDesign::Hole","Hole")
        hole.Label = "中心通孔 · 孔径" if centered else f"{address} 通孔 · 初始 Ø{2*r:g}"
        hole.Profile = center
        hole.Diameter = 2*r
        hole.setExpression("Depth", "Pad.Length + 1 mm")
        center.Visibility = last.Visibility = False
        last = hole
        doc.recompute()
    doc.recompute()
    result = body.Shape
    require(result.isValid() and len(result.Solids)==1)
    require(source.cut(result).Volume + result.cut(source).Volume < max(1e-6, source.Volume*1e-7))
    return body


def loft(doc, source):
    # Recover three horizontal circular sections of a single skin. Reject other surfaces.
    solid = bool(source.Solids)
    skins = [f for f in source.Faces if not isinstance(f.Surface, Part.Plane)]
    require(len(skins)==1 and len(source.Faces)==(3 if solid else 1))
    face = skins[0]
    u0,u1,v0,v1 = face.ParameterRange
    def point(t,s):
        return face.valueAt(u0+(u1-u0)*t,v0+(v1-v0)*s)
    swap = abs(point(1,0).z-point(0,0).z) > tol
    sections = []
    for t in (0,0.5,1):
        points = [point(t,i/24) if swap else point(i/24,t) for i in range(25)]
        require((points[0]-points[-1]).Length < tol)
        circle = Part.Arc(points[0],points[8],points[16]).toShape().Curve
        c = circle.Center
        require(all(abs(p.z-c.z)<tol and abs((p-c).Length-circle.Radius)<tol for p in points))
        ring = doc.addObject("Part::Circle","Section")
        ring.Label = ("01 起始截面", "02 中间截面", "03 终止截面")[len(sections)]
        ring.Radius = circle.Radius
        ring.Placement = App.Placement(c,App.Rotation())
        ring.Visibility = False
        sections.append(ring)
    feature = doc.addObject("Part::Loft","Loft")
    feature.Label = "三截面放样 · " + ("实体" if solid else "曲面")
    feature.Sections = sections
    feature.Solid = solid
    doc.recompute()
    shape = feature.Shape
    require(shape.isValid() and abs(shape.Area-source.Area)<source.Area*1e-5)
    if solid:
        require(len(shape.Solids)==1 and abs(shape.Volume-source.Volume)<source.Volume*1e-5)
    skin = next(f for f in shape.Faces if not isinstance(f.Surface, Part.Plane))
    for a,b in ((face,skin),(skin,face)):
        for p in a.tessellate(max(0.05,source.BoundBox.DiagonalLength/100))[0]:
            require(Part.Vertex(p).distToShape(b)[0]<tol)
    return feature


def replay(doc, source, nodes):
    objects = []
    for index, node in enumerate(nodes, 1):
        op = node["op"]
        if op == "box":
            obj = doc.addObject("Part::Box", "Box")
            x, y, z = node["dims"]
            obj.Length, obj.Width, obj.Height = x, y, z
            obj.Placement = App.Placement(V(*node["base"])-V(x/2,y/2,0), App.Rotation())
        elif op == "cylinder":
            obj = doc.addObject("Part::Cylinder", "Cylinder")
            obj.Radius, obj.Height = node["dims"]
            rotation = App.Rotation(V(0,0,1), V(*node["axis"]))
            obj.Placement = App.Placement(V(*node["base"]), rotation)
        else:
            require(op in ("cut","union"))
            obj, *tools = [objects[i] for i in node["inputs"]]
            kind = "Cut" if op == "cut" else "Fuse"
            for tool in tools:
                feature = doc.addObject("Part::"+kind, kind)
                feature.Base, feature.Tool = obj, tool
                feature.Refine = True
                obj.Visibility = tool.Visibility = False
                obj = feature
        obj.Label = f"{index:02} {op} {node['label']}".strip()
        objects.append(obj)
    doc.recompute()
    result = objects[-1].Shape
    require(result.isValid() and len(result.Solids)==1)
    require(source.cut(result).Volume + result.cut(source).Volume < max(1e-6, source.Volume*1e-7))
    return objects[-1]


source = Part.read(str(root/"input.step"))
doc = App.newDocument("CoServe")
try:
    require(source.isValid())
    if source.Solids:
        require(len(source.Solids)==1 and len(source.Faces)==len(source.Solids[0].Faces))
        solid = source.Solids[0]
        curved = any(not isinstance(f.Surface,(Part.Plane,Part.Cylinder)) for f in solid.Faces)
        try:
            result = loft(doc,solid) if curved else plate(doc,solid)
        except (ValueError, RuntimeError, Part.OCCError):
            if not (root/"tree.json").exists():
                raise ValueError("unsupported geometry")
            App.closeDocument(doc.Name)
            doc = App.newDocument("CoServe")
            result = replay(doc, solid, json.loads((root/"tree.json").read_text(encoding="utf8")))
    else:
        result = loft(doc,source)
    result.Visibility = True
    doc.recompute()
    require(all(obj.isValid() for obj in doc.Objects))
    doc.saveAs(str(root/"model.FCStd"))
except ValueError:
    (root/"unsupported").touch()
finally:
    App.closeDocument(doc.Name)
