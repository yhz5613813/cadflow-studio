"""Refresh the Python frontend of the vendored Windows wheel without loading its DLLs."""

import argparse
import base64
import csv
import hashlib
import io
import re
import tempfile
import zipfile
from pathlib import Path


BUNDLE = Path(__file__).resolve().parents[1] / "resources" / "cadflow-wheel"
DIST = "cadflow-0.2.0"
TAG = "cp312-cp312-win_amd64"
WHEEL = f"{DIST}.dist-info/WHEEL"
RECORD = f"{DIST}.dist-info/RECORD"


def repack(source: Path, bundle: Path, output: Path, build: str) -> Path:
    if not re.fullmatch(r"[0-9][0-9a-zA-Z]*", build):
        raise ValueError("Wheel build must start with a digit and contain only ASCII letters and digits")
    wheels = list(bundle.glob("*.whl"))
    pattern = rf"{re.escape(DIST)}-(?:[0-9][0-9a-zA-Z]*-)?{TAG}\.whl"
    if len(wheels) != 1 or not re.fullmatch(pattern, wheels[0].name):
        raise ValueError(f"Expected one {DIST} Windows CPython 3.12 wheel in {bundle}")
    previous = wheels[0]
    target = output / f"{DIST}-{build}-{TAG}.whl"
    replacing = output.resolve() == bundle.resolve()
    if bundle.resolve() in output.resolve().parents:
        raise ValueError("Stage candidates outside the bundled resources")
    if not replacing and any(output.glob("*.whl")):
        raise ValueError("Use a staging directory without other wheels")
    python = {"cadflow/" + p.relative_to(source).as_posix(): p for p in source.rglob("*.py")}
    if "cadflow/design.py" not in python:
        raise ValueError("Expected the CadFlow python/cadflow directory including design.py")

    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as staging:
        candidate = Path(staging) / "candidate.tmp"
        rows = []
        with zipfile.ZipFile(previous) as base, zipfile.ZipFile(candidate, "w") as wheel:
            names = set(base.namelist())
            if len(names) != len(base.namelist()) or not {WHEEL, RECORD, "cadflow/cadflow_core.dll"} <= names:
                raise ValueError("Invalid CadFlow wheel contents")
            missing = {n for n in names if n.startswith("cadflow/") and n.endswith(".py")} - python.keys()
            if missing:
                raise ValueError(f"Incomplete Python source tree, missing {sorted(missing)}")
            header = base.read(WHEEL).decode("utf-8").splitlines()
            if f"Tag: {TAG}" not in header:
                raise ValueError("Incompatible wheel tag")
            header = [line for line in header if line and not line.startswith("Build: ")]
            header.insert(header.index(f"Tag: {TAG}"), f"Build: {build}")

            # ZipInfo fixes member timestamps. Never inherit source mtimes or host permissions.
            def write(name, data):
                info = zipfile.ZipInfo(name)
                info.create_system = 3
                info.external_attr = 0o100644 << 16
                wheel.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
                digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
                rows.append((name, "sha256=" + digest, len(data)))

            for name in sorted((names | python.keys()) - {RECORD}):
                if name == WHEEL:
                    data = ("\n".join(header) + "\n\n").encode()
                elif name in python:
                    data = python[name].read_bytes()
                    compile(data, name, "exec")
                else:
                    data = base.read(name)
                write(name, data)
            manifest = io.StringIO(newline="")
            csv.writer(manifest).writerows([*rows, (RECORD, "", "")])
            write(RECORD, manifest.getvalue().encode())

        candidate.replace(target)
        if replacing and previous != target:
            try:
                previous.unlink()
            except OSError:
                target.unlink()
                raise
    return target


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True, help="CadFlow/python/cadflow")
    parser.add_argument("--build", required=True, help="Wheel build tag, e.g. 1design2")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--output-dir", type=Path, help="Stage a candidate outside the bundled resources")
    mode.add_argument("--replace-bundled", action="store_true", help="Publish a single wheel in the bundle")
    args = parser.parse_args()
    if args.output_dir and args.output_dir.resolve() == BUNDLE.resolve():
        parser.error("Use --replace-bundled to change the bundled wheel")
    print(repack(args.source, BUNDLE, args.output_dir or BUNDLE, args.build))
