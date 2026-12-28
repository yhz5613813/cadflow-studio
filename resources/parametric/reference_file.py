"""Inspect or render source.step in a private request directory."""
import argparse
import json
import sys
from pathlib import Path

try:
    from reference_step import analyze_reference_step
except ImportError:
    sys.exit(3)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--candidate-views", choices=("primary", "opposite", "detail"))
    args = parser.parse_args()
    source = Path("source.step")
    if args.candidate_views:
        from cad_inspect import load_step
        from reference_views import render_reference_views

        _, model = load_step(source)
        if args.candidate_views == "detail":
            from reference_views import render_detail

            camera = json.loads(Path("camera.json").read_text(encoding="utf-8"))
            render_detail(model.root, Path("views.png"), camera)
            return
        render_reference_views(model.root, Path("views.png"), view_set=args.candidate_views)
        return

    geometry, shape = analyze_reference_step(source)
    Path("geometry.json").write_text(json.dumps(geometry, ensure_ascii=False, allow_nan=False), encoding="utf-8")

    # Keep measurements available even when the renderer cannot load or exits.
    from reference_views import render_reference_views

    render_reference_views(shape, Path("views.png"))


if __name__ == "__main__" and sys.argv[1:] != ["--check"]:
    main()
