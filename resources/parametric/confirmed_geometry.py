"""Bind a confirmed dimension to geometry without using its target value to find the subject."""
import math
import re

import numpy as np
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeVertex
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.BRepGProp import BRepGProp
from OCP.GProp import GProp_GProps
from OCP.TopAbs import TopAbs_EDGE
from OCP.TopExp import TopExp_Explorer
from OCP.gp import gp_Pnt

_POINT = re.compile(r"【(轴过点|面内点|axis point|face point)\s+([^】]+)】", re.I)
_PITCH = re.compile(r"孔距|孔间距|轴距|轴间距|孔心距|中心距|(?:hole|bore|axis|centre|center)[ -](?:to[ -](?:centre|center)[ -])?(?:distance|pitch|spacing)", re.I)
_HOLE = re.compile(r"孔|bore|hole", re.I)
_AXIS = re.compile(r"(?:沿\s*|轴向\s*|方向\s*|along\s+|in\s+)([xyz])(?![a-z\d])|([xyz])(?:轴|向|方向|[- ](?:axis|direction)\b|\s+孔距)", re.I)
_CENTRAL = re.compile(r"中心孔|中心通孔|中孔|cent(?:er|re|ral) (?:through )?(?:hole|bore)", re.I)
_OUTER = re.compile(r"外径|外圆|轴径|outer diameter|outside diameter|\bOD\b", re.I)
_INNER = re.compile(r"内径|inside diameter|inner diameter|\bID\b", re.I)
_RELATIVE = re.compile(r"水平|垂直|横向|纵向|横排|竖向|左右|上下|前后|horizontal|vertical|transverse|longitudinal|left.to.right|top.to.bottom", re.I)


class UnboundSubject(ValueError):
    """A valid reading with no independent proof that the selected faces belong to this feature."""

    def __init__(self, message, projected=None):
        super().__init__(message)
        self.projected = projected


def _adjacent(faces, index, candidates):
    """Only real common edges establish adjacency, including on a tilted part."""
    def edges(face):
        it = TopExp_Explorer(face, TopAbs_EDGE)
        while it.More():
            yield it.Current()
            it.Next()
    boundary = list(edges(faces[index]))
    return [i for i in candidates if any(edge.IsSame(other) for edge in edges(faces[i]) for other in boundary)]


def _plate_faces(faces, indices):
    # A flat plate has two opposing broad skins. Ties with another face are ambiguous.
    areas = []
    for index in indices:
        props = GProp_GProps()
        BRepGProp.SurfaceProperties_s(faces[index], props)
        areas.append((props.Mass(), index))
    areas.sort(reverse=True)
    if len(areas) > 2 and abs(areas[0][0] - areas[1][0]) <= 1e-7 and areas[1][0] - areas[2][0] > 1e-7:
        n = BRepAdaptor_Surface(faces[areas[0][1]]).Plane().Axis().Direction()
        return [i for i in indices if n.IsParallel(BRepAdaptor_Surface(faces[i]).Plane().Axis().Direction(), 1e-8)]
    return indices


def _round_candidates(label, records):
    if _HOLE.search(label) or _INNER.search(label):
        bores = [r for r in records if r.get("bore_candidate")]
        if _CENTRAL.search(label):
            boxes = [r["bbox_mm"] for r in records if r["bbox_mm"]]
            centre = (np.min([b["min"] for b in boxes], axis=0) + np.max([b["max"] for b in boxes], axis=0)) / 2
            bores = [r for r in bores if np.linalg.norm(np.cross(centre - r["origin_mm"], r["axis"])) <= 0.0001]
        return [r["face"] for r in bores]
    if _OUTER.search(label):
        return [r["face"] for r in records if r.get("sweep_deg", 0) >= 359.999 and not r["bore_candidate"]]
    if re.search(r"圆角|fillet", label, re.I):
        # A partial cylinder alone could equally be a notch.
        return []
    return [r["face"] for r in records if "radius_mm" in r]


def _locate(faces, records, tag, coords, eligible):
    point = [float(n) for n in re.split(r"[,，]", coords)]
    if len(point) != 3 or not all(map(math.isfinite, point)):
        raise ValueError("Expected one confirmed XYZ point in mm")
    if tag.lower() in ("轴过点", "axis point"):
        matches = [r["face"] for r in records if r["face"] in eligible and "axis" in r and
                   np.linalg.norm(np.cross(np.subtract(point, r["origin_mm"]), r["axis"])) <= 0.0001]
    else:
        vertex = BRepBuilderAPI_MakeVertex(gp_Pnt(*point)).Vertex()
        matches = []
        for i, face in enumerate(faces):
            distance = BRepExtrema_DistShapeShape(vertex, face)
            if not distance.IsDone():
                raise ValueError("Could not verify the confirmed face point")
            if distance.Value() <= 0.0001:
                matches.append(i)
    if len(matches) != 1:
        raise ValueError("Confirmed location is missing or ambiguous")
    return matches[0]


def bind_confirmed(faces, records, check, value):
    """Return how the selected faces were identified, or leave an exploratory reading unjudged."""
    row, kind = check["evidence"], check["kind"]
    if kind in ("profile", "normal_angle", "tangent"):
        raise ValueError("Free ray, station or normal is measurement only")
    a = check["a"]
    selected = [a] if kind in ("diameter", "radius") else [a, check["b"]]
    if len(set(selected)) != len(selected):
        raise ValueError("Select distinct faces")
    locators = _POINT.findall(row)
    label = _POINT.sub("", row).split("【附图")[0]
    pitch, direction = _PITCH.search(label), _AXIS.search(label)
    axis = (direction[1] or direction[2]).lower() if direction else None
    if kind == "axis_distance" and (axis or _RELATIVE.search(label)):
        raise ValueError("An axis distance cannot certify a directional projection")
    drawing_only = not axis and _RELATIVE.search(label)
    if drawing_only and kind == "alignment":
        if pitch and not all("axis" in records[i] for i in selected):
            raise ValueError("Pitch needs cylindrical axes")
        spacing = pitch or re.search(r"间距|spacing|pitch", label, re.I)
        raise UnboundSubject("Drawing direction needs a confirmed model axis", abs(value) if spacing else value)
    if pitch:
        if kind != ("alignment" if axis else "axis_distance"):
            raise ValueError("Measure pitch between the named axes, or project on the specified axis")
        if any("axis" not in records[i] for i in selected):
            raise ValueError("Pitch needs cylindrical axes")
        if _HOLE.search(label) and not all(records[i].get("bore_candidate") for i in selected):
            raise ValueError("Hole pitch needs two inward cylinders")
        u, v = (np.array(records[i]["axis"]) for i in selected)
        if np.linalg.norm(np.cross(u, v)) > 1e-8:
            raise ValueError("Nonparallel axes need a confirmed section")
        if axis:
            component = "xyz".index(axis)
            if abs(u[component]) > 1e-8:
                raise ValueError("Oblique bore projection needs a confirmed station")
            value = abs(records[selected[1]]["origin_mm"][component] - records[a]["origin_mm"][component])
    if kind == "alignment" and (not axis or check["axis"] != axis):
        raise ValueError("A projected dimension needs the confirmed direction")
    if kind == "plane_distance" and axis:
        n = BRepAdaptor_Surface(faces[a]).Plane().Axis().Direction().Coord()
        if abs(n["xyz".index(axis)]) < 1 - 1e-12:
            raise ValueError("Plane normal does not match the confirmed direction")
    if kind in ("diameter", "radius"):
        candidates = _round_candidates(label, records)
    elif kind in ("axis_distance", "axis_angle") or pitch:
        candidates = [r["face"] for r in records if "axis" in r and
                      (not _HOLE.search(label) or r.get("bore_candidate"))]
    elif kind == "plane_distance":
        candidates = []
        for r in records:
            if r["surface"] != "GeomAbs_Plane":
                continue
            normal = BRepAdaptor_Surface(faces[r["face"]]).Plane().Axis().Direction().Coord()
            if not axis or abs(normal["xyz".index(axis)]) >= 1 - 1e-12:
                candidates.append(r["face"])
        if not locators:
            if not _HOLE.search(label) and (re.search(r"槽|缺口|凸台|筋|腹板|台阶|slot|notch|groove|boss|rib|web|step", label, re.I)
                    or not re.search(r"板|整体|外形|总[长宽高厚]|法兰|plate|sheet|overall|flange", label, re.I)):
                raise UnboundSubject("Local faces need confirmed locations")
            if re.search(r"厚|thickness", label, re.I) and not axis:
                candidates = _plate_faces(faces, candidates)
            if _HOLE.search(label) and re.search(r"深|depth", label, re.I):
                bores = [r for r in records if r.get("bore_candidate")]
                if re.search(r"沉孔|counterbore", label, re.I):
                    bores = [r for r in bores if any(other["radius_mm"] < r["radius_mm"]
                        and np.linalg.norm(np.cross(other["axis"], r["axis"])) < 1e-8
                        and np.linalg.norm(np.cross(np.subtract(other["origin_mm"], r["origin_mm"]), r["axis"])) <= 0.0001
                        for other in bores)]
                candidates = _adjacent(faces, bores[0]["face"], candidates) if len(bores) == 1 else []
    else:
        candidates = list(range(len(records)))
    if locators:
        if len(locators) != len(selected) or any(
                _locate(faces, records, *locator, set(candidates)) != i for locator, i in zip(locators, selected)):
            raise ValueError("Selected faces do not match the confirmed points in order")
        return "located", value
    if sorted(selected) != sorted(candidates):
        if "expect" not in check and kind in ("diameter", "radius") and a in candidates and all(
                records[i]["radius_mm"] == records[a]["radius_mm"] for i in candidates):
            return "uniform", value
        raise UnboundSubject("Ambiguous subject. Use confirmed axis or face points, or report the reading as unverified", value)
    return "unique", value


def check_subjects(results):
    """A single measurement cannot certify multiple independently named objects."""
    groups = {}
    for item in results:
        if "binding" not in item:
            continue
        check = item["request"]
        subject, sep, _ = check["evidence"].partition("·")
        if not sep:
            continue
        faces = (check["a"],) if check["kind"] in ("diameter", "radius") else tuple(sorted((check["a"], check["b"])))
        groups.setdefault((check["kind"], faces), {}).setdefault(subject.strip(), []).append(item)
    for subjects in groups.values():
        if len(subjects) > 1:
            for items in subjects.values():
                for item in items:
                    item.pop("binding")
                    item.update(status="unknown", reason="Different confirmed subjects reference the same faces")
