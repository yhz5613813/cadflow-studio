"""File-local face evidence and explicit engineering checks on a STEP B-rep."""
import math
import re
import numpy as np
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBndLib import BRepBndLib
from OCP.BRepClass3d import BRepClass3d_SolidClassifier
from OCP.Bnd import Bnd_Box
from OCP.BRepLProp import BRepLProp_SLProps
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.Geom import Geom_UndefinedDerivative, Geom_UndefinedValue
from OCP.GeomAbs import GeomAbs_C1, GeomAbs_C2, GeomAbs_Cylinder, GeomAbs_Plane, GeomAbs_Sphere
from OCP.IntCurveSurface import IntCurveSurface_In, IntCurveSurface_Out
from OCP.IntCurvesFace import IntCurvesFace_ShapeIntersector
from OCP.LProp import LProp_NotDefined
from OCP.Precision import Precision
from OCP.Standard import Standard_ConstructionError, Standard_DomainError, Standard_Failure
from OCP.StdFail import StdFail_NotDone, StdFail_UndefinedDerivative, StdFail_UndefinedValue
from OCP.TColStd import TColStd_Array1OfReal
from OCP.TopAbs import TopAbs_IN, TopAbs_OUT, TopAbs_REVERSED, TopAbs_SOLID
from OCP.TopExp import TopExp
from OCP.TopLoc import TopLoc_Location
from OCP.TopTools import TopTools_IndexedMapOfShape
from OCP.TopoDS import TopoDS
from OCP.gp import gp_Ax3, gp_Lin, gp_Pnt, gp_Dir, gp_Trsf


def unit(x):
    v = np.array(x, dtype=float)
    if v.shape != (3,) or not np.isfinite(v).all() or not np.linalg.norm(v):
        raise ValueError("Expected a nonzero direction")
    return v / np.linalg.norm(v)


def angle(a, b, *, oriented=False):
    dot = np.dot(a, b)
    return math.degrees(math.atan2(np.linalg.norm(np.cross(a, b)), dot if oriented else abs(dot)))


def locate_anchors(shape, anchors):
    """Reacquire the first surface along each datum ray on the new B-rep."""
    probe = IntCurvesFace_ShapeIntersector()
    probe.Load(shape, 1e-7)
    points = []
    for anchor in anchors:
        ray = gp_Lin(gp_Pnt(*anchor["point"]), gp_Dir(*unit(anchor["direction"])))
        probe.Perform(ray, 0., 1e10)
        if not probe.IsDone() or not probe.NbPnt() or probe.State(1) != TopAbs_IN:
            raise ValueError(f'{anchor["name"]}: ray missed or hit a boundary')
        if probe.NbPnt() > 1 and probe.WParameter(2) - probe.WParameter(1) <= 1e-7:
            raise ValueError(f'{anchor["name"]}: overlapping surfaces')
        points.append(probe.Pnt(1).Coord())
    return points


def section_depths(probe, check):
    """Ordered boundaries from an exterior datum, including internal voids."""
    ray = gp_Lin(gp_Pnt(*check["origin"]), gp_Dir(*unit(check["direction"])))
    probe.Perform(ray, 0., 1e10)
    if not probe.IsDone() or not probe.NbPnt() or probe.NbPnt() % 2:
        raise ValueError("Need complete section crossings from outside the solid")
    depths = []
    for i in range(1, probe.NbPnt() + 1):
        depth = probe.WParameter(i)
        transition = IntCurveSurface_In if i % 2 else IntCurveSurface_Out
        if (probe.State(i) != TopAbs_IN or probe.Transition(i) != transition
                or depth - (depths[-1] if depths else 0) <= 1e-7):
            raise ValueError("Ambiguous section: boundary, tangent or overlapping solids")
        depths.append(depth)
    return depths


_SURFACE_ERRORS = (Geom_UndefinedDerivative, Geom_UndefinedValue, LProp_NotDefined,
                   Standard_ConstructionError, Standard_DomainError, Standard_Failure,
                   StdFail_NotDone, StdFail_UndefinedDerivative, StdFail_UndefinedValue)


def _at_surface_break(surface, u, v, continuity):
    """Avoid evaluating derivatives on a knot without the required continuity."""
    for value, count, intervals, resolution in (
        (u, surface.NbUIntervals, surface.UIntervals, surface.UResolution),
        (v, surface.NbVIntervals, surface.VIntervals, surface.VResolution),
    ):
        n = count(continuity)
        if n > 1:
            bounds = TColStd_Array1OfReal(1, n + 1)
            intervals(bounds, continuity)
            if any(abs(value - bounds.Value(i)) <= resolution(1e-7) for i in range(2, n + 1)):
                return True
    return False


def _surface_sample(probe, classifiers, face_ids, check):
    """First trimmed entry only. Curvature uses -dN with outward N, convex negative."""
    if any(key in check for key in ("a", "b", "target", "tolerance", "annotation")):
        raise ValueError("Surface samples accept no face selection or numeric target")
    origin = np.asarray(check["origin"])
    direction = np.asarray(check["direction"])
    if any(v.shape != (3,) or v.dtype.kind not in "iuf" or not np.isfinite(v).all()
           for v in (origin, direction)):
        raise ValueError("Need finite XYZ origin and direction")
    scale = max(abs(float(x)) for x in direction)
    if not scale:
        raise ValueError("Need a nonzero direction")
    point = gp_Pnt(*origin)
    ray = gp_Lin(point, gp_Dir(*(direction / scale)))
    for classifier in classifiers:
        classifier.Perform(point, 1e-7)
        if classifier.State() != TopAbs_OUT:
            raise ValueError("Ray origin must be strictly outside every solid")
    probe.Perform(ray, 0., Precision.Infinite_s())
    if not probe.IsDone():
        raise ValueError("Ray intersection unavailable")
    if not probe.NbPnt():
        raise ValueError("No intersection along this ray")
    depth = probe.WParameter(1)
    hit = probe.Pnt(1).Coord()
    if not all(math.isfinite(x) for x in (depth, *hit)) or depth <= 1e-7:
        raise ValueError("Unresolved first intersection")
    if probe.State(1) != TopAbs_IN or (probe.NbPnt() > 1 and probe.WParameter(2) - depth <= 1e-7):
        raise ValueError("First hit on a boundary or tied with another surface")
    if probe.Transition(1) != IntCurveSurface_In:
        raise ValueError("First hit is grazing or not an entry")
    face = probe.Face(1)
    index = face_ids.FindIndex(face) - 1
    if index < 0:
        raise ValueError("First hit has no current face index")
    surface = BRepAdaptor_Surface(face)
    u, v = probe.UParameter(1), probe.VParameter(1)
    if not math.isfinite(u) or not math.isfinite(v) or _at_surface_break(surface, u, v, GeomAbs_C1):
        raise ValueError("First hit has ambiguous surface derivatives")
    props = BRepLProp_SLProps(surface, u, v, 1, 1e-7)
    if not props.IsNormalDefined() or props.D1U().Crossed(props.D1V()).Magnitude() <= 1e-14:
        raise ValueError("Degenerate first hit")
    sign = -1 if face.Orientation() == TopAbs_REVERSED else 1
    normal = sign * np.asarray(props.Normal().Coord())
    if not np.isfinite(normal).all() or normal @ ray.Direction().Coord() >= -1e-7:
        raise ValueError("Grazing or ambiguous outward normal")
    result = dict(available=True, actual=depth, unit="mm", face=index, point_mm=list(hit),
                  surface=surface.GetType().name, normal=normal.tolist(), principal_curvatures_per_mm=None)
    try:
        if not _at_surface_break(surface, u, v, GeomAbs_C2) and props.IsCurvatureDefined():
            values = sorted([sign * props.MinCurvature(), sign * props.MaxCurvature()])
            if all(math.isfinite(k) for k in values):
                result["principal_curvatures_per_mm"] = values
                return result
    except _SURFACE_ERRORS:
        result["curvature_reason"] = "Local second derivative evaluation failed"
    else:
        result["curvature_reason"] = "No reliable local second derivatives"
    return result


def dimension(check, unit_name):
    """Interpret only a single explicit callout. Never infer limits from precision."""
    target, tol = check.get("target"), check.get("tolerance")
    if "annotation" not in check:
        return target, None if tol is None else (-tol, tol)
    text = check["annotation"].strip().replace("−", "-")
    n = r"(?:\d+(?:\.\d+)?|\.\d+)"
    match = re.fullmatch(rf"([Ø⌀ΦφR]?)\s*({n})\s*(mm|°)?\s*(?:±\s*({n})|([+-]{n}|0)\s*/\s*([+-]{n}|0))?\s*(mm|°)?", text)
    if not match:
        raise ValueError("Unsupported or ambiguous dimension callout")
    symbol, raw, suffix, symmetric, upper, lower, end = match.groups()
    expected = {"diameter": "Ø", "radius": "R"}.get(check["kind"], "")
    if (("Ø" if symbol in ("⌀", "Φ", "φ") else symbol) != expected
            or any(s and s != ("°" if unit_name == "deg" else "mm") for s in (suffix, end))
            or (unit_name == "deg" and not (suffix or end))):
        raise ValueError("Callout symbol or unit conflicts with measurement")
    nominal = float(raw)
    if not math.isfinite(nominal) or (target is not None and target != nominal):
        raise ValueError("Conflicting dimension target")
    if symmetric or upper:
        limits = (-float(symmetric), float(symmetric)) if symmetric else (float(lower), float(upper))
        if (not all(map(math.isfinite, limits)) or limits[0] > limits[1]
                or (tol is not None and limits != (-tol, tol))):
            raise ValueError("Conflicting dimension limits")
        return nominal, limits
    return nominal, None if tol is None else (-tol, tol)


def measure(faces, records, check):
    def face_id(key):
        i = check[key]
        if type(i) is not int or not 0 <= i < len(faces):
            raise ValueError("Unknown face")
        return i

    a = face_id("a")
    kind = check["kind"]
    if kind in ("diameter", "radius"):
        record = records[a]
        evidence = check.get("evidence", "")
        if re.search(r"孔|bore|hole", evidence, re.I) and not record.get("bore_candidate"):
            raise ValueError("Hole needs a full inward cylinder; verify partial or split faces separately")
        if re.search(r"圆角|fillet", evidence, re.I) and record.get("sweep_deg", 360) >= 359.999:
            raise ValueError("Full cylinder cannot establish a fillet")
        return (2 if kind == "diameter" else 1) * records[a]["radius_mm"]
    if kind in ("profile", "tangent", "normal_angle"):
        # A ray from an explicit section station selects the trimmed surface.
        origin, direction = gp_Pnt(*check["origin"]), gp_Dir(*unit(check["direction"]))
        ray = gp_Lin(origin, direction)
        def hit(i):
            probe = IntCurvesFace_ShapeIntersector()
            probe.Load(faces[i], 1e-7)
            probe.Perform(ray, 0., 1e10)
            if not probe.IsDone() or probe.NbPnt() != 1:
                raise ValueError("Section ray needs one intersection per face")
            if kind == "normal_angle" and probe.State(1) != TopAbs_IN:
                raise ValueError("Ambiguous surface boundary")
            props = BRepLProp_SLProps(BRepAdaptor_Surface(faces[i]), probe.UParameter(1),
                                      probe.VParameter(1), 1, 1e-7)
            return probe.WParameter(1), props
        distance, first = hit(a)
        if kind == "profile":
            return distance
        if kind == "normal_angle":
            if not first.IsNormalDefined():
                raise ValueError("Undefined surface normal")
            n = np.asarray(first.Normal().Coord())
            if faces[a].Orientation() == TopAbs_REVERSED:
                n = -n
            return angle(n, unit(check["normal"]), oriented=True)
        b = face_id("b")
        other, second = hit(b)
        if abs(distance - other) > 1e-7 or not first.IsNormalDefined() or not second.IsNormalDefined():
            raise ValueError("No regular common seam point")
        # Surface derivatives omit the topological orientation of the face.
        def normal(i, props):
            n = np.asarray(props.Normal().Coord())
            return -n if faces[i].Orientation() == TopAbs_REVERSED else n
        return angle(normal(a, first), normal(b, second), oriented=True)
    b = face_id("b")
    if kind == "side":
        # Measure geometric Z extrema in a frame whose Z is page-right.
        transform = gp_Trsf()
        transform.SetTransformation(gp_Ax3(gp_Pnt(), gp_Dir(*unit(check["direction"]))))
        location = TopLoc_Location(transform)

        def projected_center(i):
            bounds = Bnd_Box()
            BRepBndLib.AddOptimal_s(faces[i].Moved(location), bounds, False, False)
            if bounds.IsVoid() or bounds.IsOpenZmin() or bounds.IsOpenZmax():
                raise ValueError("Projected extent unavailable")
            _, _, low, _, _, high = bounds.Get()
            return (low + high) / 2

        return projected_center(b) - projected_center(a)
    if kind == "plane_distance":
        planes = [BRepAdaptor_Surface(faces[i]) for i in (a, b)]
        if a == b or any(p.GetType() != GeomAbs_Plane for p in planes):
            raise ValueError("Need two distinct planar faces")
        p, q = (s.Plane() for s in planes)
        if not p.Axis().Direction().IsParallel(q.Axis().Direction(), 1e-10):
            raise ValueError("Nonparallel dimension planes")
        return p.Distance(q.Location())
    if kind == "gap":
        gap = BRepExtrema_DistShapeShape(faces[a], faces[b])
        if not gap.IsDone():
            raise ValueError("Separation unavailable")
        return gap.Value()
    if kind == "alignment":
        # Signed separation of face bounding-box centres on a named world axis.
        axis = ("x", "y", "z").index(check["axis"])
        def centre(i):
            box = records[i]["bbox_mm"]
            return (box["min"][axis] + box["max"][axis]) / 2
        return centre(b) - centre(a)
    if kind not in ("axis_angle", "axis_distance"):
        raise ValueError("Unknown check")
    u, v = records[a]["axis"], records[b]["axis"]
    if kind == "axis_angle":
        return angle(u, v)
    delta = np.subtract(records[b]["origin_mm"], records[a]["origin_mm"])
    normal = np.cross(u, v)
    # Within 0.01 degrees, use B's reference point on the axis. The infinite
    # lines can intersect far outside the parts despite a local offset.
    if np.linalg.norm(normal) <= math.sin(math.radians(0.01)):
        return np.linalg.norm(np.cross(delta, u))
    return abs(np.dot(delta, unit(normal)))


def _anchor_point(coords):
    return tuple(round(float(x), 7) or 0 for x in coords)


def _axis_anchor(prefix, origin, axis, first, last):
    foot = origin - np.dot(origin, axis) * axis
    direction = min(_anchor_point(axis), _anchor_point(-axis))
    geometry = (_anchor_point(foot), direction)
    low, high = sorted(np.dot(origin + v * axis, direction) for v in (first, last))
    return f'{prefix}:{geometry}|{low}:{high}'


def _face_anchor(face, surface, record):
    """World-space support and trim, independent of face order and cylinder diameter."""
    prefix = f'{record["surface"]}:{face.Orientation().name}'
    kind = surface.GetType()
    if kind == GeomAbs_Cylinder and record["sweep_deg"] >= 359.999:
        # STEP exporters can reverse the axis or shift its parameter origin.
        origin, axis = np.array(record["origin_mm"]), np.array(record["axis"])
        return _axis_anchor(prefix, origin, axis, surface.FirstVParameter(), surface.LastVParameter())
    elif kind == GeomAbs_Plane and record["bbox_mm"]:
        normal = np.array(surface.Plane().Axis().Direction().Coord())
        geometry = [_anchor_point(normal), _anchor_point(record["bbox_mm"]["min"]), _anchor_point(record["bbox_mm"]["max"])]
    elif kind == GeomAbs_Sphere:
        geometry = _anchor_point(surface.Sphere().Location().Coord())
    else:
        return None
    return f'{prefix}:{geometry}'


def _relocate(check, candidates, records):
    expect = check["expect"]
    anchors = expect.get("anchors") if isinstance(expect, dict) else None
    if not isinstance(anchors, dict):
        raise ValueError("Face numbering changed or prior geometry unavailable; select the faces again")
    resolved = {}
    for name in ("a", "b") if "b" in check else ("a",):
        anchor = anchors.get(name)
        if not isinstance(anchor, str) or not anchor:
            raise ValueError(f"Missing or ambiguous prior anchor for {name}; select the face again")
        # Earlier geometric anchors stored the two trimmed axis endpoints.
        old = re.fullmatch(r"(GeomAbs_Cylinder:TopAbs_\w+):\[\(([^()]+)\), \(([^()]+)\)\]", anchor)
        if old:
            start, end = (np.array([float(x) for x in coords.split(",")]) for coords in old.groups()[1:])
            if start.shape != (3,) or end.shape != (3,):
                raise ValueError("Invalid prior cylinder endpoints")
            anchor = _axis_anchor(old[1], start, unit(end - start), 0., np.linalg.norm(end - start))
        support, _, span = anchor.partition("|")
        matches = candidates.get(support, [])
        if len(matches) != 1:
            kind = anchor.partition(":")[0]
            possible = matches or [r["face"] for r in records if r["surface"] == kind]
            reason = "Ambiguous" if matches else "No matching"
            raise ValueError(f"{reason} anchor for {name}; candidate faces: {possible[:12]}")
        current = records[matches[0]]["anchor"]
        if current != anchor:
            # A thickness edit may move an end, but a disjoint coaxial face is not evidence.
            if not span or not current or "|" not in current:
                raise ValueError(f"Missing axial extent for {name}")
            low, high = map(float, span.split(":"))
            start, end = map(float, current.partition("|")[2].split(":"))
            if not (low < end and start < high and low < high):
                raise ValueError(f"Disjoint axial extent for {name}")
        resolved[name] = matches[0]
    return {**check, **resolved}


def inspect_features(shapes, bbox, checks, trusted, root):
    from confirmed_geometry import UnboundSubject, bind_confirmed, check_subjects

    faces = [TopoDS.Face_s(shape) for shape in shapes]
    records, results = [], []
    candidates = {}
    for i, face in enumerate(faces):
        surface = BRepAdaptor_Surface(face)
        record = {"face": i, "surface": surface.GetType().name, "bbox_mm": bbox(face)}
        if surface.GetType() == GeomAbs_Sphere:
            record.update(radius_mm=surface.Sphere().Radius())
        if surface.GetType() == GeomAbs_Cylinder:
            cylinder = surface.Cylinder()
            sweep = math.degrees(surface.LastUParameter() - surface.FirstUParameter())
            record.update(sweep_deg=sweep, bore_candidate=bool(sweep >= 359.999 and face.Orientation() == TopAbs_REVERSED))
            record.update(axis=cylinder.Axis().Direction().Coord(), origin_mm=cylinder.Location().Coord(),
                          radius_mm=cylinder.Radius())
        anchor = _face_anchor(face, surface, record)
        record["anchor"] = anchor
        if anchor:
            candidates.setdefault(anchor.partition("|")[0], []).append(i)
        records.append(record)
    for indices in candidates.values():
        if len(indices) > 1:
            for i in indices:
                records[i]["anchor"] = None
    probe = None
    classifiers = None
    for check in checks:
        item = {"request": check, "status": "unknown"}
        if check.get("kind") == "side":
            item["side"] = "unknown"
        if check.get("kind") == "surface_sample":
            item["available"] = False
        results.append(item)
        try:
            ready = trusted and check.get("evidence") and check.get("toleranceSource")
            if "expect" in check:
                if "target" in check:
                    item["target"] = check["target"]
                check = _relocate(check, candidates, records)
                item["request"] = check
            if check["kind"] in ("section", "surface_sample"):
                if check["kind"] == "surface_sample" and not trusted:
                    raise ValueError("Need a valid solid and confirmed units")
                if probe is None:
                    probe = IntCurvesFace_ShapeIntersector()
                    probe.Load(root, 1e-7)
                if check["kind"] == "surface_sample":
                    if classifiers is None:
                        solids = TopTools_IndexedMapOfShape()
                        TopExp.MapShapes_s(root, TopAbs_SOLID, solids)
                        classifiers = [BRepClass3d_SolidClassifier(solids.FindKey(i)) for i in range(1, solids.Extent() + 1)]
                        face_ids = TopTools_IndexedMapOfShape()
                        for face in faces:
                            face_ids.Add(face)
                    try:
                        item.update(_surface_sample(probe, classifiers, face_ids, check))
                    except _SURFACE_ERRORS:
                        item["reason"] = "Surface intersection or derivatives unavailable"
                    continue
                depths = section_depths(probe, check)
                item.update(depths=depths, unit="mm")
                expected = check.get("depths")
                tol = check.get("tolerance")
                if not expected or tol is None or not ready:
                    item["reason"] = "Need valid solid, section depths, datum evidence and sourced tolerance"
                elif len(expected) != len(depths):
                    item.update(status="fail", reason="Different number of section boundaries")
                else:
                    errors = [x - y for x, y in zip(depths, expected)]
                    worst = max(map(abs, errors))
                    item.update(errors=errors, maxDeviation=worst, status="pass" if worst <= tol else "fail")
                continue
            value = float(measure(faces, records, check))
            if not math.isfinite(value):
                raise ValueError("Undefined measurement")
            item.update(face=check["a"], actual=value, unit="deg" if check["kind"] in ("axis_angle", "tangent", "normal_angle") else "mm")
            if check["kind"] == "side":
                if not trusted:
                    item["reason"] = "Need a valid solid and confirmed units"
                elif abs(value) <= 0.0001:
                    item["reason"] = "Projected centers within 0.0001 mm"
                else:
                    item["side"] = "positive" if value > 0 else "negative"
                    item["reason"] = "Sign of B minus A along the supplied page-right direction only"
                continue
            target, limits = dimension(check, item["unit"])
            if target is not None:
                item.update(target=target, deviation=value - target)
            if ready and target is not None and limits is not None:
                if check.get("confirmed") is True:
                    item["binding"], value = bind_confirmed(faces, records, check, value)
                    item.update(actual=value, deviation=value - target)
                item["limits"] = limits
                item["status"] = "pass" if target + limits[0] <= value <= target + limits[1] else "fail"
            else:
                item["reason"] = "Need valid solid, units, target, evidence and sourced tolerance"
        except UnboundSubject as error:
            # Retain the reading for review. No selected object, ray or unmeasured row earns a pass.
            item["reason"] = str(error)
            if error.projected is not None:
                value = error.projected
                item.update(actual=value, deviation=value - target)
            if target + limits[0] <= value <= target + limits[1] and "expect" not in check:
                item["reviewOnly"] = True
        except (ValueError, KeyError, TypeError) as error:
            item["reason"] = str(error)
    check_subjects(results)
    return {"checks": results, "faces": records}
