---
name: structural-sim
description: Inspect STEP faces, submit a general solid static analysis, and read the computed fields.
---

# Solid static analysis

Use the current project API as the base URL. POST `/structural/inspect` with `{"source":"path/to/part.step"}` using the actual project-relative STEP path. Choose support and load faces from its surfaces and named selections. Reinspect after changing geometry.

POST `/structural` with `analysis: "solid_static"`, the same `source`, and a `case` containing the material, supports, loads and mesh settings. Use SI units. Set material young_modulus_Pa, poisson_ratio and density_kg_m3. For each support or load use a selection such as `{"kind":"faces","face_ids":[3]}` with the actual selected IDs. Force loads use a vector in N and pressure loads use pressure_Pa. Optional mesh.size_m is in metres. Confirm the material, load and support choices with the user when unspecified.

Poll GET `/structural/<id>` until completion. Read the summary and fields from the successful run. Check its source hash before attributing results to a model. Cancel with POST `/structural/<id>/cancel`.
