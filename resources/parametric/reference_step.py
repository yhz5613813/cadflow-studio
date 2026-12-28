"""Bounded, read-only STEP evidence for a reference attachment."""
import io
import json
import math
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
from OCP.BRepAdaptor import BRepAdaptor_Surface
from OCP.BRepCheck import BRepCheck_Analyzer
from OCP.GeomAbs import GeomAbs_Cylinder
from OCP.IFSelect import IFSelect_RetDone
from OCP.STEPControl import STEPControl_Reader
from OCP.StepRepr import StepRepr_NextAssemblyUsageOccurrence
from OCP.TColStd import TColStd_SequenceOfAsciiString
from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED, TopAbs_SHELL, TopAbs_SOLID
from OCP.TopExp import TopExp
from OCP.TopTools import TopTools_IndexedDataMapOfShapeListOfShape, TopTools_IndexedMapOfShape
from OCP.TopoDS import TopoDS
from cadflow.inspect.brep.io import measure_shape_mass_rtuple

import cad_inspect as cad


# Conversion-based unit names may contain arbitrary STEP text.
_LENGTH_UNITS = {"millimetre", "centimetre", "decimetre", "metre", "kilometre", "micrometre",
                 "nanometre", "inch", "foot", "yard", "mil", "microinch", "mm", "cm", "m", "in", "ft"}


def _assembly(model):
    # Product-definition links retain repeated usages without expanding nested
    # assemblies or following external files. IDs are local to this STEP model.
    links = []
    count = 0
    for index in range(1, model.NbEntities() + 1):
        entity = model.Value(index)
        if isinstance(entity, StepRepr_NextAssemblyUsageOccurrence):
            count += 1
            if len(links) < 16:
                parent = entity.RelatingProductDefinition()
                child = entity.RelatedProductDefinition()
                links.append({"usage": index, "parent": model.Number(parent) if parent else None,
                              "child": model.Number(child) if child else None})
    return {"usage_count": count, "product_links": links}


def _body(index, solid, trusted_units, warnings):
    valid = BRepCheck_Analyzer(solid).IsValid()
    closed = cad._closed(solid)
    area, _ = measure_shape_mass_rtuple(solid, "area")
    record = {"id": f"body:{index}", "valid": valid, "closed": closed,
              "bbox_mm": cad._bbox(solid), "surface_area_mm2": cad._finite(area),
              "volume_mm3": None, "centroid_mm": None}
    if trusted_units and valid and closed:
        try:
            volume, center, _ = cad._volume_properties(solid)
        except ValueError:
            warnings.append(f"body:{index} volume integration failed.")
        else:
            if volume > 0:
                record.update(volume_mm3=volume, centroid_mm=cad._vector(center))
    return record


def _cylinder(surface, face, index, owner):
    """Express even reversed parameter frames in a common world-axis frame."""
    cylinder = surface.Cylinder()
    axis = np.array(cylinder.Axis().Direction().Coord())
    if next(x for x in axis if abs(x) > 1e-10) < 0:
        axis = -axis
    origin = np.array(cylinder.Location().Coord())
    foot = origin - axis * (origin @ axis)
    u, end = surface.FirstUParameter(), surface.LastUParameter()
    v, top = surface.FirstVParameter(), surface.LastVParameter()
    span = end - u
    middle = (u + end) / 2
    ends = sorted(float(np.array(surface.Value(middle, t).Coord()) @ axis) for t in (v, top))
    radial = np.array(surface.Value(middle, v).Coord()) - origin
    x = np.cross(axis, np.eye(3)[np.argmin(np.abs(axis.round(10)))])
    angle = math.atan2(radial @ np.cross(axis, x), radial @ x)
    radius = cylinder.Radius()
    inward = (face.Orientation() == TopAbs_REVERSED) == cylinder.Direct()
    # UV extrema alone can span gaps, notches or cut-outs in a trimmed face.
    area, _ = measure_shape_mass_rtuple(face, "area")
    rectangular = math.isclose(area, radius * span * (top - v), rel_tol=1e-8)
    key = (owner, round(radius, 7), tuple(axis.round(10).tolist()), tuple(foot.round(7).tolist()),
           tuple(round(t, 7) for t in ends))
    return key, (index, inward, rectangular, (angle - span / 2) % math.tau, span)


def _full_inward_sweep(parts):
    """Every end must meet the next start exactly once, including across zero."""
    if not all(inward for _, inward, _, _, _ in parts):
        return False
    arcs = sorted((start, span) for _, _, _, start, span in parts)
    following = arcs[1:] + [(arcs[0][0] + math.tau, 0)]
    return all(span > 1e-8 and abs(start + span - next_start) <= 1e-8
               for (start, span), (next_start, _) in zip(arcs, following))


def analyze_step(source):
    """Return JSON geometry without retaining the transferred shape."""
    return analyze_reference_step(source)[0]


def analyze_reference_step(source):
    """Return the bounded evidence and the same transferred shape for rendering."""
    source = Path(source)
    if source.suffix.lower() not in {".step", ".stp"}:
        raise ValueError("Only STEP/STP geometry is supported")
    reader = STEPControl_Reader()
    stream = io.BytesIO(cad.disk_path(source).read_bytes())
    if reader.ReadStream("reference.step", stream) != IFSelect_RetDone:
        raise ValueError("Could not parse STEP geometry")
    lengths = TColStd_SequenceOfAsciiString()
    reader.FileUnits(lengths, TColStd_SequenceOfAsciiString(), TColStd_SequenceOfAsciiString())
    names = {lengths.Value(i).ToCString() for i in range(1, lengths.Length() + 1)}
    units = sorted({name if name.lower() in _LENGTH_UNITS else "unknown" for name in names})
    trusted_units = bool(units) and "unknown" not in units
    reader.SetSystemLengthUnit(1.0)
    transferred = reader.TransferRoots()
    if not transferred or not reader.NbShapes():
        raise ValueError("STEP transferred no geometry")
    root = reader.OneShape()
    warnings = []
    partial = transferred < reader.NbRootsForTransfer()
    if partial:
        warnings.append("Some STEP roots were not transferred. Measurements cover transferred geometry only.")
    if not trusted_units:
        warnings.append("Missing or unknown STEP length unit. Dimensions in mm are unconfirmed.")
    assembly = _assembly(reader.StepModel())
    solids = cad._shapes(root, TopAbs_SOLID)
    bodies = [_body(i, solid, trusted_units, warnings) for i, solid in enumerate(solids[:8])]
    valid = BRepCheck_Analyzer(root).IsValid()
    if not valid:
        warnings.append("Invalid B-rep. Treat measurements as provisional.")
    if len(solids) > 1:
        warnings.append("No material union computed. Solid volumes may overlap.")

    owners = TopTools_IndexedDataMapOfShapeListOfShape()
    TopExp.MapShapesAndAncestors_s(root, TopAbs_FACE, TopAbs_SOLID, owners)
    surfaces = Counter()
    free_faces = 0
    solid_ids = TopTools_IndexedMapOfShape()
    TopExp.MapShapes_s(root, TopAbs_SOLID, solid_ids)
    groups = defaultdict(list)
    faces = cad._shapes(root, TopAbs_FACE)
    for i, shape in enumerate(faces):
        face = TopoDS.Face_s(shape)
        surface = BRepAdaptor_Surface(face)
        kind = surface.GetType()
        surfaces[kind.name.removeprefix("GeomAbs_")] += 1
        ancestors = owners.FindFromKey(face)
        if ancestors.IsEmpty():
            free_faces += 1
        if kind == GeomAbs_Cylinder:
            owner = solid_ids.FindIndex(ancestors.First()) - 1 if ancestors.Extent() == 1 else None
            key, part = _cylinder(surface, face, i, owner)
            groups[key].append(part)

    # Prioritize one occurrence per radius before filling in repeated axes.
    by_radius = defaultdict(list)
    rings = set()
    excluded = {"no_unique_solid": 0, "invalid_owner": 0, "nonflat_or_trimmed_rim": 0}
    owner_valid = {i: body["valid"] for i, body in enumerate(bodies)}
    for key, parts in groups.items():
        owner, radius, *_ = key
        by_radius[radius].append(key)
        if not _full_inward_sweep(parts):
            continue
        # Count each exclusion once. A bad sibling must not suppress a valid
        # solid, including owners outside the bounded body sample.
        if owner is None:
            excluded["no_unique_solid"] += 1
            continue
        if not valid and owner not in owner_valid:
            owner_valid[owner] = BRepCheck_Analyzer(solids[owner]).IsValid()
        if not valid and not owner_valid[owner]:
            excluded["invalid_owner"] += 1
        elif not all(rectangular for _, _, rectangular, _, _ in parts):
            excluded["nonflat_or_trimmed_rim"] += 1
        else:
            rings.add(key)
    ordered = []
    repeated = []
    for keys in by_radius.values():
        keys.sort(key=lambda key: key not in rings)
        ordered.append(keys[0])
        repeated.extend(keys[1:])
    ordered.extend(repeated)
    cylinders = []
    examples = []
    candidates = []
    candidate_groups = []
    profile = {"group_count": len(groups), "radius_count": len(by_radius),
               "radii_mm": list(by_radius)[:64],
               "inward_face_count": sum(part[1] for parts in groups.values() for part in parts),
               "examples": examples}

    area, _ = measure_shape_mass_rtuple(root, "area")
    single = valid and not partial and len(solids) == 1 and not free_faces and bodies[0]["volume_mm3"] is not None
    summary = {"valid_brep": valid, "bbox_mm": cad._bbox(root), "solid_count": len(solids),
               "surface_area_mm2": cad._finite(area), "surface_area_basis": "input-brep",
               "material_valid": single, "material_volume_mm3": bodies[0]["volume_mm3"] if single else None,
               "centroid_mm": bodies[0]["centroid_mm"] if single else None, "bodies": bodies}
    topology = {"shell_count": len(cad._shapes(root, TopAbs_SHELL)), "free_face_count": free_faces,
                "face_count": sum(surfaces.values()), "surface_counts": dict(surfaces)}
    truncated = []
    result = {"source": {"input_units": units[:8], "units_confirmed": trusted_units},
              "units": {"length": "mm", "area": "mm2", "volume": "mm3"},
              "summary": summary, "assembly": assembly, "topology": topology, "cylinders": cylinders,
              "cylinder_groups": profile,
              "inferences": {"bore_candidate_faces": candidates, "bore_candidate_group_count": len(rings),
                             "excluded_full_inward_groups": excluded,
                             "bore_candidate_groups": candidate_groups}, "warnings": warnings, "truncated": truncated}
    if units != result["source"]["input_units"]:
        truncated.append("input_units")
    if len(by_radius) > len(profile["radii_mm"]):
        truncated.append("radii_mm")
    for name, records, total in (("bodies", bodies, len(solids)), ("product_links", assembly["product_links"], assembly["usage_count"])):
        if len(records) < total:
            truncated.append(name)
    while len(json.dumps(result, allow_nan=False)) > 10000 and bodies:
        bodies.pop()
        if "bodies" not in truncated:
            truncated.append("bodies")
    # Reserve space for truncation markers and retain individual face evidence.
    for key in ordered:
        owner, radius, axis, origin, limits = key
        parts = groups[key]
        if len(parts) > 16 and "group_faces" not in truncated:
            truncated.append("group_faces")
        examples.append({"body": owner, "radius_mm": radius, "axis": list(axis), "origin_mm": list(origin),
                         "axial_mm": list(limits), "faces": [p[0] for p in parts[:16]], "face_count": len(parts),
                         "inward": sum(p[1] for p in parts), "same_radius_groups": len(by_radius[radius])})
        if key in rings:
            candidate_groups.append(len(examples) - 1)
        if len(json.dumps(result, allow_nan=False)) > 10500:
            examples.pop()
            if key in rings:
                candidate_groups.pop()
            break
    if len(examples) < len(groups):
        truncated.append("cylinder_groups")
    # Include one face per sampled axis before additional faces of split cylinders.
    samples = [(key, groups[key][0]) for key in ordered[:16]]
    for key in ordered[:16]:
        samples.extend((key, p) for p in groups[key][1:17])
    for key, (index, inward, _, start, span) in samples[:16]:
        owner, radius, axis, origin, _ = key
        face_id = f"face:{index}"
        cylinders.append({"face": face_id, "body": owner, "axis": list(axis), "origin_mm": list(origin),
                          "radius_mm": radius, "start_deg": math.degrees(start), "sweep_deg": math.degrees(span),
                          "inward": inward, "bbox_mm": cad._bbox(faces[index])})
        if key in rings and len(groups[key]) == 1:
            candidates.append(face_id)
        if len(json.dumps(result, allow_nan=False)) > 11960:
            cylinders.pop()
            if face_id in candidates:
                candidates.pop()
            break
    if len(cylinders) < surfaces["Cylinder"]:
        truncated.append("cylinders")
    if len(json.dumps(result, allow_nan=False)) > 12000:
        raise ValueError("Reference geometry exceeds output budget")
    return result, root
