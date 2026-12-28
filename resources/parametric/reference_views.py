"""Render only the in-memory geometry already transferred for inspection."""
from math import asin, degrees, isfinite, sqrt
from pathlib import Path

from cadflow.inspect.brep import render_shape_views_rpath
from OCP.TopoDS import TopoDS_Shape
from PIL import Image, ImageChops, ImageDraw, ImageFont


# Orthographic cameras in row-major order, looking toward the model center.
# Eye directions are (+X,-Y,+Z), +Z, -Y, +X. Top uses +Y up, the others +Z.
VIEWS = (
    (degrees(asin(1 / sqrt(3))), -45, "isometric"),
    (90, -90, "top / X-Y"),
    (0, -90, "front / X-Z"),
    (0, 0, "right / Y-Z"),
)
# Screen right/up after bottom roll: +X/-Y, -X/+Z, -Y/+Z.
OPPOSITE_VIEWS = (
    (-degrees(asin(1 / sqrt(3))), 135, "opposite-isometric"),
    (-90, 90, ""),
    (0, 90, "back / -X +Z"),
    (0, 180, "left / -Y +Z"),
)
BOTTOM_LABEL = "bottom / +X -Y"


def _check_camera(camera):
    vectors = {"position", "target", "up"}
    if not isinstance(camera, dict) or set(camera) not in (vectors | {"height"}, vectors | {"viewAngle"}):
        raise ValueError("Specify position, target, up and exactly one of height or viewAngle")
    for key in vectors:
        if not isinstance(camera[key], list) or len(camera[key]) != 3:
            raise ValueError(f"Expected XYZ for {key}")
    scale = camera["height"] if "height" in camera else camera["viewAngle"]
    values = [scale, *camera["position"], *camera["target"], *camera["up"]]
    if any(type(v) not in (int, float) or not isfinite(v) for v in values):
        raise ValueError("Expected finite camera numbers")
    if scale <= 0 or ("viewAngle" in camera and not 1 <= scale <= 150):
        raise ValueError("Expected positive frame height or vertical field of view in [1, 150]")


def render_detail(shape: TopoDS_Shape, output: Path, camera: dict) -> Path:
    """Render one opaque full-model view. Camera coordinates and frame height are in mm."""
    import numpy as np
    from cadflow._engine.geometry.inspection.brep import render
    from vtk.util.numpy_support import vtk_to_numpy

    if output.exists():
        raise FileExistsError("Candidate image already exists")
    _check_camera(camera)
    eye = np.asarray(camera["position"], dtype=float)
    gaze = camera["target"] - eye
    up = np.asarray(camera["up"], dtype=float)
    right = np.cross(gaze, up)
    if not np.isfinite(right).all() or not np.any(right):
        raise ValueError("Camera needs distinct position and target and a nonparallel up vector")

    vtk, _, _ = render._vtk_modules()
    surface = render._mesh_polydata([shape], 0.02, 0.1)
    if surface is None or not surface.GetNumberOfPoints():
        raise ValueError("No candidate surface")
    # A positive depth for every vertex places the eye outside the whole mesh.
    # Fit both planes to the full scene, never the target or a local selection.
    depths = (vtk_to_numpy(surface.GetPoints().GetData()) - eye) @ (gaze / np.linalg.norm(gaze))
    near, far = float(depths.min()), float(depths.max())
    if not 0 < near <= far < float("inf"):
        raise ValueError("Move the camera back until the whole model is in front of it")

    window = render._offscreen_window(1600, 1200)
    renderer = vtk.vtkRenderer()
    window.AddRenderer(renderer)
    renderer.SetBackground(0.94, 0.96, 0.98)
    renderer.AddActor(render._surface_actor(surface, (0.55, 0.64, 0.73), 1.0))
    edges = render._edge_polydata([shape], deflection=0.02)
    if edges is not None:
        renderer.AddActor(render._line_actor(edges, (0.16, 0.21, 0.27), 1.0))
    view = renderer.GetActiveCamera()
    view.SetPosition(*eye)
    view.SetFocalPoint(*camera["target"])
    view.SetViewUp(*up)
    view.OrthogonalizeViewUp()
    if "height" in camera:
        view.ParallelProjectionOn()
        view.SetParallelScale(camera["height"] / 2)
    else:
        view.ParallelProjectionOff()
        view.SetViewAngle(camera["viewAngle"])
    view.SetClippingRange(near * 0.5, far * 1.01)
    window.Render()

    # A tightly framed flat face can fill the image with a single color.
    depth = vtk.vtkWindowToImageFilter()
    depth.SetInput(window)
    depth.SetInputBufferTypeToZBuffer()
    depth.ReadFrontBufferOff()
    depth.ShouldRerenderOff()
    depth.Update()
    if depth.GetOutput().GetScalarRange()[0] >= 1:
        raise ValueError("No candidate geometry in the requested frame")
    render._write_window(window, output)
    return output


def render_reference_views(shape: TopoDS_Shape, output_png: str | Path, *, view_set="primary") -> Path:
    """Write one 2×2 PNG to a fresh job path. Raise if any view is unavailable."""
    views = {"primary": VIEWS, "opposite": OPPOSITE_VIEWS}[view_set]
    output = Path(output_png)
    if output.exists():
        raise FileExistsError("Reference image already exists")
    render_shape_views_rpath(
        shape, output, views=views, title="", image_size=(16, 12), dpi=100,
        show_brep_edges=True, linear_deflection=0.02, angular_deflection=0.1,
    )
    with Image.open(output) as image:
        if image.format != "PNG" or image.size != (1600, 1200):
            raise ValueError("Invalid reference image")
        for index, (_, _, label) in enumerate(views):
            x, y = index % 2 * 800, index // 2 * 600
            # Compare each row with its left margin, excluding captions. Allow
            # background dithering but keep even a one-pixel edge-on projection.
            tile = image.crop((x, y, x + 800, y + 550)).convert("L")
            background = tile.crop((0, 0, 1, tile.height)).resize(tile.size, Image.Resampling.NEAREST)
            if ImageChops.difference(tile, background).getextrema()[1] <= 3:
                raise ValueError(f"Reference view unavailable: {label or BOTTOM_LABEL}")
        if view_set == "opposite":
            # CadFlow fixes both polar views to +Y up. Roll the entire unlabelled
            # bottom projection 180° so +X points right and -Y points up.
            box = (800, 0, 1600, 600)
            image.paste(image.crop(box).transpose(Image.Transpose.ROTATE_180), box)
            ImageDraw.Draw(image).text((816, 566), BOTTOM_LABEL, fill="#141c26", font=ImageFont.load_default(size=17))
            image.save(output)
    return output
