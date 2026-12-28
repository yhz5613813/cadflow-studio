# cadflow-wheel — official Windows CadFlow build

This directory holds one CadFlow 0.2.0 wheel for CPython 3.12 on Windows x64. The wheel bundles the Python frontend, `cadflow_core.dll` and the Open CASCADE (OCCT) 7.9.3 runtime DLLs inside `cadflow/`.

## Provenance

- Source: <https://github.com/yhz5613813/CadFlow> `main` @ `8d377be`
  (`8d377be5e0fb785b2a41b3de93f592d3c5715a70`). Upstream still reports
  0.2.0. This build adds verified spline fits and fixes revolved profiles.
- The bundled `28design2` build includes local Python frontend changes on top of
  that native baseline. Model and GraphSession capture design records with
  frames, shared inputs, single-input arithmetic, ordered affine combinations
  of two to sixteen lengths and detected untraced dependencies. GraphSession
  preserves zero-valued symbolic rotations and ordered, repeated operands.
  Named workplanes keep their own capture-local identity through Model and
  GraphSession operations. The optional workplane list is separate from the
  four-vector geometry of each v2 frame. Unnamed planes need no new fields.
  Build `28design2` tracks dependencies through omitted arguments and
  recognizes supported edge selections. Unproven filters stay untraced.
  Build `27design2` accepts label changes but discards pattern evidence
  when a member, its seed or an ancestor has been modified in place.
  Build `26design2` improves scalar provenance in unpacked loop rows and
  captures linear and radial pattern calls separately from the v2 record.
  It reuses the native libraries from build 25.
  Build `25design2` adds surface grid analysis revision 1 for supported
  Bézier and B-spline surfaces. It retains capture analysis revision 4, control analysis
  revision 2 and design record v2. It can separate direct scalar inputs in
  fixed, unpacked rows when immutable literal fields identify the active row.
  Ambiguous rows keep their possible dependencies. The same input can still
  affect which operations run. Rectangular profiles with a fixed normal
  omit zero projections when tracing their coordinates. The native DLLs
  and dependencies remain identical to build 22.
  Build `22design2` raised capture analysis revision 3 to 4 and kept design
  record v2. Builds `20design2` and `21design2` both used revision 3. Build 21
  tracks coefficients in supported bounded loops and dependencies in conditions that determine which operations run. It also
  preserves supported weight scales from literal sine and cosine projections.
  Activate build 28 in the modeling environment, then rebuild from source and republish older models,
  even when the previous receipt already reports revision 3.
  Capture analysis revision 3 tracks shape selection through container aliases
  and preserves selection uncertainty through `capture_result(value=...)`
  without rebinding the producing node. Ambiguous external exports remain
  untraced. Older receipts do not
  establish observed inputs for new automatic diameter links. Notebook patterns can retain
  source spacing expressions. Variable directions and skipped dependencies
  can appear as untraced. Cancellation noise cannot establish a driver.
  Bézier and clamped B-spline grids retain coordinate-level dependencies for
  supported expressions, including grids returned from traceable notebook
  helpers with immutable intermediate assignments and nested row/point calls.
  Known-length slices can run backwards. Bounded `zip(*rows)` can retain
  parameter provenance when transposing a control grid. Escaped mutating
  methods invalidate the affected list as evidence of parameter order.
  Exact equal binary scalings of the same length can cancel in a centered grid.
  Ambiguous helpers and excessive expression expansion leave dependencies
  untraced. GraphSession can replay explicit nonperiodic NURBS
  with fixed degrees, knots, multiplicities and optional positive weights.
  Fixed UV outer polygons and holes use the distinct replay operation
  `make_trimmed_bspline_surface_rface`. Older builds reject this operation.
  Model replay restores the saved expression graph for subsequent design
  capture. The design record keeps the public constructor name
  `make_bspline_surface_rface` and the supplied trim rings.
  Capture checks the expanded grid against actual coordinates
  and invalidates uncertain bindings after container edits. Symbolic weights
  remain distinct from length drivers. Sewn faces retain their input order,
  shared sources and tolerance expressions. The notebook bridge can capture
  Model operations and flag unresolved selection of operands or output shapes.
  Build 15 preserves repeated operands in supported Boolean operations and
  closed lofts, including output slots. Graph scheduling still uses unique
  dependency edges. The source analyzer identifies revision 1 on observed
  exports, traces result selection and flags unproven uses. Older records
  remain readable but cannot certify these observations.
  A captured relation does not guarantee
  a matching constraint in another CAD system.
  It uses the same native libraries. Keep the corresponding CadFlow Python
  working tree with this build to reproduce it.
- Built with MSVC 2022 and CMake/Ninja using the upstream OCCT headers
  and import libraries generated from the existing OCCT 7.9.3 DLL exports.
  The bundled OCCT runtime is unchanged.
- Run `build-native.cmd <directory-containing-OCCT-DLLs>` from a clean
  checkout of that commit. Windows import library support is now upstream.
  Unpack the previous 0.2.0 wheel with `python -m wheel unpack`, refresh
  `cadflow/` from `python/cadflow/`, `cadflow/include/cadflow_core.h` from
  `native/include/` and `cadflow/cadflow_core.dll` from `out/`, then run
  `python -m wheel pack`. Preserve the OCCT libraries and scene contracts.
  The older patch and D-drive build scripts apply only to the previous revision.

## Refreshing the Python frontend

Use [repack_cadflow.py](../../scripts/repack_cadflow.py) for Python-only changes compatible with the bundled native API. Give it the complete working tree at `CadFlow/python/cadflow`, including new files such as `design.py`. The script reads all Python modules, preserves the native files and package metadata, writes the build tag into the filename and `WHEEL`, and regenerates `RECORD`. The distribution version stays at `0.2.0`.

Run the script with absolute paths. Use an empty staging directory outside the application resources. Build `9design2` produces `cadflow-0.2.0-9design2-cp312-cp312-win_amd64.whl`. Choose a new leading build number for each subsequent release.

```sh
python -B "$CS_EN/castudio/scripts/repack_cadflow.py" --source "$CADFLOW/python/cadflow" --build 28design2 --output-dir "$STAGE"
```

After testing the candidate, keep the same source tree and replace `--output-dir "$STAGE"` with `--replace-bundled`. The script replaces the previous wheel in this directory. Include exactly one wheel in the release source snapshot. The desktop build uses the snapshot's `castudio` directory unless `COSERVE_CASTUDIO_SOURCE_DIR` selects another source.

The [offline installer build](../../../apps/desktop/scripts/offline-installer/build-installer.ps1) force-reinstalls the wheel into the staged Python runtime before computing the runtime stamp. It compares Python and DLL bytes, checks box volume, and requires a serializable `design_record` v2 with a named width binding from both `Model` and `GraphSession`. For an overlay release, refresh both the app wheel and the payload Python package before regenerating that stamp.

## Installing

For a manual same-version upgrade, select the wheel by its full filename and use `pip install --force-reinstall --no-deps`. An existing Python environment may still have an earlier build of 0.2.0. CAStudio reports kernel usability as `cadflow` and record capability separately as `designRecord`. Only a successful v2 check sets `designRecordVersion` to `2`.

The wheel carries its own DLLs; no `PATH` or `add_dll_directory` setup is
needed — `cadflow/native.py` loads `cadflow_core.dll` from the package
directory and its OCCT dependencies resolve beside it.

Runtime dependencies (installed separately from PyPI, all with Windows wheels):
numpy, rich, cadquery-ocp (>=7.9.3.1), jsonschema, rfc8785, typing-extensions,
py-slvs (==1.0.6), ocp-gordon, marimo, starlette, uvicorn, websockets — see
`resources/parametric/requirements.txt`.

## Licensing

- CadFlow Python/C++ source: MIT — see the wheel's
  `cadflow-0.2.0.dist-info/licenses/LICENSE`.
- Bundled OCCT 7.9.3 runtime libraries: LGPL-2.1 with the OCCT special
  exception — see `NOTICE-OCCT.md`, `LICENSE_LGPL_21.txt` and
  `OCCT_LGPL_EXCEPTION.txt` in this directory. OCCT source:
  <https://github.com/Open-Cascade-SAS/OCCT> (tag V7_9_3).
