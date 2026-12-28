# Third-party notices

CAStudio includes components under their respective licenses. Existing copyright notices, license texts and modification notices are retained in the corresponding resource directories.

| Component | Retained notice |
| --- | --- |
| catre, pinned subset for the internal CATPart writer | [License](resources/catpart/08ee0785dff2818c22aef735969b19c8c355eb3d/LICENSE), [revision and provenance](resources/catpart/08ee0785dff2818c22aef735969b19c8c355eb3d/PROVENANCE.txt), [scope of the internal build](scripts/CATPART-SOURCES.txt). Excluded from standard builds. |
| Git for Windows (MinGit 2.56.1.windows.2, x64) | Git is distributed under GPLv2. The Windows offline installer retains the distribution's `runtime/mingit/LICENSE.txt` and component notices. [Release and source archives](https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2) · [Corresponding Git source](https://github.com/git-for-windows/git/tree/v2.56.1.windows.2) |
| CadFlow resources and contracts | [resources/cadflow/LICENSE](resources/cadflow/LICENSE), [contract license](resources/contracts/cadflow/LICENSE) |
| cadflow engine (official Windows wheel: native `cadflow_core` + OCCT 7.9.3) | [vendored README & provenance](resources/cadflow-wheel/README.md), [OCCT notice](resources/cadflow-wheel/NOTICE-OCCT.md), [OCCT LGPL-2.1](resources/cadflow-wheel/LICENSE_LGPL_21.txt), [OCCT exception](resources/cadflow-wheel/OCCT_LGPL_EXCEPTION.txt); CadFlow MIT license ships in the wheel's `dist-info/licenses/` |
| castudio_runtime (editor/runtime, adapted from SimpleCADAPI) | [adapted-from notice](resources/castudio-runtime/THIRD_PARTY.txt), [license](resources/castudio-runtime/LICENSE), [integration record](resources/parametric/THIRD_PARTY.txt), [legacy contract license](resources/contracts/simplecadapi/LICENSE) |
| Structural analysis resources | [source and integration record](resources/structural-sim/README.txt), [source versions](resources/structural-sim/SOURCE_VERSIONS.json), [retained third-party notices](resources/structural-sim/THIRD_PARTY.md) |

The structural source record identifies ThermoForge-Studio commit 08f0a654e8625199be14c45f2cb0b443b0774cb0 and the underlying source versions. CAStudio-specific cylinder, nonlinear, result/report and semantic adapter modules are included alongside that source.

The structural package's retained upstream notice describes dependencies of the original distribution; it is not an inventory of bundled binaries in this repository. CalculiX, NVIDIA runtimes and system fonts are not distributed here.

JavaScript and Python dependencies retain their own licenses. Exact JavaScript dependency versions are recorded in the package-lock.json files; Python requirements are declared beside each runtime. Building or installing dependencies does not change their licensing.
