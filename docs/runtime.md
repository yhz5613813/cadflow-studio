# 运行环境配置

以下命令从仓库根目录执行。工作台、参数化 CAD 和结构分析使用独立环境。Windows 建议给 Python 虚拟环境使用短路径。

## 1. 参数化 CAD

参数化 CAD 环境是可选组件，不随安装包分发。需要时运行一次一键安装脚本：它会自动寻找 Python 3.12（依次尝试 `--python`、`py -3.12`、`python3.12`、conda），创建环境、安装全部锁定依赖并写入 `parametric-runtime.json`。安装需要联网访问 PyPI，环境约占用 1.1 GB 磁盘。重复运行时，脚本会复用健康环境并核对 CadFlow 构建号，从 `27design2` 升到 `28design2` 时只重装 CadFlow wheel。`--force` 可重建环境，`--dry-run` 只打印计划。

~~~powershell
# 已安装 CoServe AI（Windows）：用应用自带的 Node 运行时执行打包脚本
$env:ELECTRON_RUN_AS_NODE = '1'
& "C:\Users\<用户>\AppData\Local\Programs\CoServe AI\CoServe AI.exe" "C:\Users\<用户>\AppData\Local\Programs\CoServe AI\resources\castudio\scripts\setup-cad-env.mjs"

# 或在源码检出根目录执行（默认环境目录为数据目录下的 env/cad）
node scripts/setup-cad-env.mjs --env-dir D:/castudio-env/cad
~~~

可选参数：`--data-dir`（默认依次取 `--data-dir`、`STUDIO_DATA_DIR`、`$COSERVE_HOME/castudio` 或 `~/.coserve/castudio`）、`--env-dir`、`--python <解释器>`、`--mirror pip=<PyPI 镜像地址>`、`--mirror npm=<npm 镜像>`、`--force`、`--dry-run`。

下面的手动步骤等价于脚本内部执行的操作，供自定义路径或调试时参考。安装 Python 3.12，然后在 PowerShell 中执行：

~~~powershell
py -3.12 -m venv D:/castudio-env/cad
$cadPython = 'D:/castudio-env/cad/Scripts/python.exe'
& $cadPython -m pip install -r resources/parametric/requirements.txt
& $cadPython -m pip install --no-deps resources/cadflow-wheel/cadflow-0.2.0-28design2-cp312-cp312-win_amd64.whl resources/castudio-runtime
~~~

`28design2` 追踪省略实参时默认值对分支的影响。能够确认来源的选边操作会保留尺寸依赖，无法确认的筛选条件仍标记为未追踪。保留曲面控制网分析修订 1、v2 设计记录、采集分析修订 4 和控制分析修订 2。对可由固定字段唯一定位的循环行，直接传入的标量可以保留各自的尺寸来源。手动升级已有的 CadFlow 0.2.0 环境时，使用 `& $cadPython -m pip install --force-reinstall --no-deps resources/cadflow-wheel/cadflow-0.2.0-28design2-cp312-cp312-win_amd64.whl`。

升级不会改写已发布的记录。`20design2` 和 `21design2` 都标注修订 3，单凭修订号无法判断是否包含循环系数和条件分支依赖的追踪修复。确认建模环境已加载 `28design2` 后，请从源码重新构建旧模型并再次发布，以更新尺寸来源信息。

参数化内核现为官方 CadFlow 0.2.0 Windows wheel（`resources/cadflow-wheel/`，含编译的 `cadflow_core.dll` 原生后端与 OCCT 7.9.3 运行库；MIT，见 [第三方声明](../THIRD_PARTY_NOTICES.md) 与 `resources/cadflow-wheel/README.md`）加 CAStudio 自有的 `castudio_runtime`（`resources/castudio-runtime`，编辑器 webui 已预构建，无需再跑 npm）。原生 `cad.Model()` 后端与录制图 r-op 均可用；wheel 自带全部 DLL，无需额外 PATH 或 `add_dll_directory` 配置。

**Stage 1 已知回归：** 录制图会话模型改为「每次运行新建一个共享 `GraphSession`、按依赖顺序重放全部单元格」，因此单元格缓存（cell cache）在本阶段关闭——每次发布/重建都会完整重跑所有单元格，不再有按单元格的增量缓存。代码结构保留了缓存接口，后续阶段可恢复。

在应用数据目录创建 `parametric-runtime.json`。默认应用数据目录是仓库下的 `.studio`；若设置了 `STUDIO_DATA_DIR`，使用该目录。

~~~json
{
  "python": "D:/castudio-env/cad/Scripts/python.exe"
}
~~~

启动工作台，在参数化建模页面创建圆柱并打开编辑器。发布操作会确认草稿保存状态、冻结源码、导出 STEP 与场景包。

## 2. 实体静力分析

~~~powershell
py -3.12 -m venv D:/castudio-env/structural
$solverPython = 'D:/castudio-env/structural/Scripts/python.exe'
& $solverPython -m pip install -e resources/structural-sim
& $solverPython -m structural_sim doctor
~~~

另外准备 CalculiX 可执行文件。圆柱案例此前使用 CalculiX 2.23；求解器不随此仓库分发。可从 [CalculiX 官方网站](https://www.calculix.de/) 获取对应平台版本。

在应用数据目录创建 `structural-runtime.json`：

~~~json
{
  "python": "D:/castudio-env/structural/Scripts/python.exe",
  "packageRoot": "D:/your-checkout/cadflow-studio/resources/structural-sim",
  "solver": "D:/your-tools/calculix/ccx_static.exe",
  "workRoot": "D:/castudio-work/structural"
}
~~~

将示例中的仓库和求解器路径替换为本机绝对路径。省略 workRoot 时，任务保存在应用数据目录的 structural-work 下。

每个分析保存源 STEP 快照、输入请求和独立结果目录。计算过程中可切换页面，返回后查看进度或取消。中断任务不会显示为完成。

## 3. 普通源码构建和热分析

普通「构建」使用界面配置的 Python，或 STUDIO_PYTHON。构建面板会分别检查解释器和 CAD 内核；参数化编辑器的配置不会自动替代普通构建解释器。

热分析仍使用单独的运行配置。参见 resources/thermal-sim 中的使用说明。

## 4. 回归验证

~~~powershell
npm test
npm run build
~~~

## 5. 本地数据

不要提交 .studio、虚拟环境、账号凭据、运行数据库或缓存。应用配置与科学输入分开保存；源码仓库包含参数化模板和测试，运行结果留在配置的数据目录。

## CAD 实体检查

在模型工作区的「工程工具 → 几何检查」中选择「CAD 实体检查」。它复用已配置的参数化 Python 环境，从 STEP/STP 原始几何计算属性；单位转换为毫米，密度以 kg/m³ 输入。密度可留空，填写后仅用于统一材料质量估算，不会修改结构分析材料。

可选择项目中的基准 STEP，或先在项目历史里载入参考版本，再比较。比较沿用模型坐标，不进行自动配准。有效材料并集通过检查后才提供体积和质量；多实体相交部分不重复计算。新增/减少材料通过双向实体差和体积平衡核验，可在模型视口打开或导出检查 JSON。源文件改动后历史记录会标记过期；冻结输入或差异文件被改写、缺失时，结果与预览会被停用并提示重新检查。

检查任务与输入快照保存在项目 `studio/cad-inspections/<run>/`，可取消，服务重启时未完成任务会标记中断。检查产物不替代默认设计预览或结构求解输入。现有「预览网格检查」保留，适用于三角网格拓扑检查。

开发验证（使用参数化建模 Python）：

```sh
python -m unittest discover -s resources/parametric/tests -p test_cad_inspect.py
```

可选的真实圆柱回归需要将 `CASTUDIO_CAD_TEST_CURRENT` 和 `CASTUDIO_CAD_TEST_BASELINE` 设置为改参后及基准 STEP 的绝对路径；未设置时只跳过该用例。曲面体积比较使用自适应积分，并重新导入导出的差异 STEP 核对体积，原布尔和体积平衡阈值保持不变。
