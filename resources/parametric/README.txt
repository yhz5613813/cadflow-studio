CAStudio 参数化建模模块

CAD 内核：官方 CadFlow 0.2.0 Windows wheel（resources/cadflow-wheel，MIT，含编译的 cadflow_core.dll 原生后端与 OCCT 7.9.3 运行库；原生 cad.Model() 与录制图 r-op 均可用）。
运行/编辑器层：castudio_runtime（resources/castudio-runtime，Apache-2.0，改编自 PhySpace/SimpleCADAPI 2.2.6.post2，提交 9e749ed706aa3e40cbf78b2dcfff5717737a0c2f；完整许可证与归属见该目录 LICENSE / THIRD_PARTY.txt）。

使用流程
1. 打开原 CAStudio 项目，进入“参数”工作区。
2. 首次使用可从模板创建参数化程序：圆柱壳（parametric/cylinder.py）、平板（parametric/plate.py，长、宽、厚与可选孔阵列）或空白程序（parametric/blank.py，长、宽、高参数与一个方块 `body`，供 Agent 改写为任意几何；只经 API 安装，面板不显示卡片）。所选模板和入口文件记录在 parametric/program.json；没有该记录的旧项目按圆柱壳处理。已有项目不会覆盖原 CadFlow 源码或结果。
3. 打开编辑器。左侧编辑建模步骤与参数，中间选择实体、面、边、顶点，右侧检查 CAD 属性与标签。
4. 点击“发布”保存源码、STEP 和场景包，再用发布的 STEP 进行实体结构或热分析。

安装环境
- 使用 Python 3.12 的短路径 venv（例如 D:/castudio-env/cad）。
- 安装 requirements.txt 中的依赖，再 pip install --no-deps resources/cadflow-wheel/cadflow-0.2.0-28design2-cp312-cp312-win_amd64.whl resources/castudio-runtime（编辑器 webui 已预构建，无需 npm）。
- 从旧版 0.2.0 手动升级时，仅对上述 wheel 使用 pip install --force-reinstall --no-deps。28design2 追踪省略实参时默认值对分支的影响。能够确认来源的选边操作会保留尺寸依赖，无法确认的筛选条件仍标记为未追踪。保留曲面控制网分析修订 1、v2 设计记录、采集分析修订 4 和控制分析修订 2，支持追踪可唯一识别的固定循环行中的直接标量参数。
- 确认建模环境已加载 28design2 后，从源码重新构建旧模型并再次发布。20design2 和 21design2 的记录均标注修订 3，无法据此区分循环系数和条件分支依赖的追踪行为。
- .studio/parametric-runtime.json 设置 {"python":"<venv>/Scripts/python.exe"}。
- CAStudio 根目录执行 npm run build，并正常启动 CAStudio。

运行方式
- CAD 编辑器是 CAStudio 管理的内嵌模块，每个项目有独立的本机服务和 notebook 工作区。
- cadflow 使用独立 Python 环境；原 CadFlow 和 CalculiX 运行环境保持独立。
- 参数化源码保存在项目 parametric/；每次发布保存在 parametric/exports/<运行编号>/。
- 发布时使用当前有效参数（包括尚未提交到源码的滑块覆盖值），并保存 effective-parameters.json。
- 重建发布快照时，应对 source/cylinder.py 使用 effective-parameters.json 中的覆盖值：
  from castudio_runtime.runtime.runner import run_notebook
  result = run_notebook('source/cylinder.py', overrides=json.load(open('effective-parameters.json')))
- Stage 1：每次运行新建一个共享 GraphSession 并按依赖顺序重放全部单元格，单元格缓存关闭（每次发布/重建完整重跑）；代码结构保留缓存接口供后续恢复。
- 本地模块、notebook 和 SDK 版本进入依赖摘要。不能将缓存命中当成新的求解结果。

Agent 接口
/api/projects/<id>/parametric/start
/api/projects/<id>/parametric/agent/snapshot
/api/projects/<id>/parametric/agent/cells
/api/projects/<id>/parametric/agent/cells/edit|insert|delete|run
/api/projects/<id>/parametric/agent/sdk
/api/projects/<id>/parametric/publish

外部 Agent 操作单元格时，所有请求都要指向同一目标零件。
1. GET /api/projects/<id> 取 partId，勿用零件 slug 或 Python 的 part_id。启动编辑器后，GET /api/projects/<id>/parametric 取 currentRevision 和运行中的 editorId。
2. GET /api/projects/<id>/parametric/agent/cells 读取单元格的 id 和 code。以响应头 X-CAStudio-Editor-Id 作为 editorId，核对它与上一步一致。
3. 向上述 cells/ 下的接口发送 POST 时，JSON 顶层都要带 partId、baseRevision 和 editorId。同一批操作沿用这三个值。baseRevision 照抄 currentRevision，首次发布前也要显式传 JSON null。
   - edit 另传 cell（单元格 id）、base（该单元格修改前的完整 code 字符串，保留空白和换行）、code（新源码）和 run: false。再次编辑时用该单元格刚保存的源码作 base，或重新读取。
   - insert 另传 after（"start"、"end" 或已读取的单元格 id）、code、可选的 name 和 run: false，不传 base。
   - 批量修改后调用 run，只传三个公共字段，检查各单元格的 status 和 errors。
4. 收到 HTTP 409 或发现编辑器标识不一致时，停止本批操作。若正在发布，等发布完成。若编辑器已停止，先重新启动。重新执行第 1、2 步，确认目标零件，核对最新源码和已完成的操作，再提交剩余修改。不要只替换标识后重发旧请求。

源码改动
- resources/cadflow-wheel：官方 CadFlow 0.2.0 Windows wheel（原生 cadflow_core 后端 + OCCT 7.9.3，MIT；构建补丁与脚本见该目录）。
- resources/castudio-runtime：改编自 SimpleCADAPI 的运行时/编辑器层（runtime、editor 含预构建 webui、params/product/scene/build 等 shim）。
- resources/parametric：参数化 notebook、CAD 导出与本机服务适配器。
- ParametricPanel：CAStudio 入口及仿真交接。

纯曲面与原生导出
- 对于仅输出开放面或壳的空白笔记本，在文件顶层单独写一行 # cadflow: surface。令最后的几何变量 body 为面或壳，移除原本创建 cad.Part 的单元。发布后用 STEP 预览。实体笔记本仍校验单实体并生成场景包。
- 普通 cadflow.Model 脚本在构建时记录可重建的操作，可用 # ---- feature: 名称 ---- 标记各步。长方体、圆柱、平移和布尔加减支持数值历史。曲面放样与扫掠使用 solid=False，可使用水平圆、两点线段或非周期插值曲线。CATPart 导出由独立插件提供，当前不支持曲面重建。
- 旧文件、复杂修剪、拟合或缝合等未映射的历史可选“仅几何”。原生重建失败不会自动替换成无历史文件。已发布的源文件与参数应保留，导出的尺寸不与原笔记本双向同步。
- 约束确认页的“直接继续”沿用本零件的旧清单。要撤销全部要求，使用“确认清空约束”。已登记的偏移按零件复测，变更须提交最新版本和修改依据。删除最后一条时明确指定 mode 为 step 或 assembly，并提交空 offsets。
