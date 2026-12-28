CAStudio Structural Simulation 0.2.0

Source: https://github.com/tianyuzong/ThermoForge-Studio
Pinned commit: 08f0a654e8625199be14c45f2cb0b443b0774cb0

The strength package is migrated upstream code for solid linear static FEM,
load mapping, constraints, CalculiX execution, field extraction and reports.
The forge directory retains upstream coupled-analysis source for future adapters;
its coupled workflows are not exposed or acceptance-tested by this release.
Only the capabilities listed by structural_sim doctor are enabled.

The structural_sim CLI inspects STEP faces and runs solid_static cases with SI material and load data. See SKILL.md for the project API.
