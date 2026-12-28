# CAStudio

导出面板在有多种可用方式时才提供 CATPart 方式选择。普通桌面构建不带独立写入脚本、格式常量和 catre。内部候选使用经过核对的固定源代码子集，来源见 `scripts/CATPART-SOURCES.txt`。本机 CATIA 需要用户另行安装插件，在自己的许可范围内使用。

外置历史解析最多支持 16,384 个源节点、1,024 个回放特征和 65,536 次展开访问。复杂基体证据限单份 STEP 8 MiB。自动骨架最多 256 套，超过 32 套时默认隐藏。以上为独立预算，不承诺所有历史都能转换为原生特征。

局部检查会区分确认尺寸与普通读数。重排面号后，仅在几何依据仍能唯一对应时复检。相同直径只能说明候选尺寸一致，不能用来重定位某个孔。可选对照 STEP 通过 `expected_baseline_hash` 和版本核对，实体差分给出新增及缺失材料各自的范围。若实例或坐标未能对齐，仍需核实影响范围。

内置 CATPart 预检复用写入器的容量规则。矩形板上的独立圆孔按特征词典和显示点数检查，使用单个闭合实体保留建模历史。内置写入还支持将多张完整的非有理 Bézier 或 B 样条面写成独立静态曲面。可选参考网不驱动面形。某条路线不可用时保留其他有效选项。 新增偏心矩形窗槽及凸台、圆柱毛坯和套筒扩容。部分闭合正交轮廓、连续圆柱加料和单竖边圆角可按原生操作写入，后三类暂不支持源参数联动或附加骨架。

内置和本机 CATIA 零件导出都会计时。本机积累至少三次相近且耗时稳定的成功记录后，才会显示预计总时长。独立安装的插件发现用户已打开工作文档时，会提示 CATIA 正在使用中，普通导出需等空闲后再发起。完成写入后，仍需在 CATIA 中验证修改、保存及重开。

脚本和笔记本共用建模历史存储。紧凑发布记录不超过 2 MiB 时沿用内联 JSON，超过后将完整清单无损压缩到同一发布目录的 `studio-design.json.gz`，索引保留来源、参数快照及归档校验信息。历史、Agent 和导出器从原始发布修订按需读取。移动归档时请保留目录内的索引和压缩文件。紧凑记录超过 64 MiB 才按顺序裁剪可选证据，仍超限时保留可发布的 STEP，标记 `too-large`。旧版已经丢失的记录需从源码重新构建。

对话和工作台共用一份约束清单，每行标明类型和当前状态。发布时绑定的实体检查须与当前 STEP、检查编号、确认行和公差来源一致。没有对应检查时，只对能从几何唯一定位的尺寸做标称比较。参考关系可对照原图，轮廓相近不代表尺寸合格。

首版构建可发送 `expectedSource: null`、根目录中的新 `.py` 文件名和 `candidate`，发布成功后才创建源码。多个 STEP 由 `primaryModel` 指定主产物的构建相对路径。当前文件下载读取磁盘内容，历史下载读取修订快照。发布或恢复时，缺失的输出可重建，磁盘改写或已有同名文件会返回 409。界面展示冲突，用户确认后用响应中的 `confirmFiles` 重试，服务端复核文件内容并保存恢复前快照。每个窗口有未保存源码时每 30 秒续期，连续 120 秒无心跳后释放占用。

零件的 `id` 用于路径，`partId` 标识本次登记。同名创建返回原件，显式派生需另取名称并传入来源 `derivedFrom`（原件的 `partId`）。`GET /api/projects/:id/part-suggestions` 只列出待确认的目录、版本后缀零件和文件。

普通构建可在 `expectedSource` 之外传入 `candidate`，成功发布才替换原入口。参数化发布可传入 `requestId` 和 `baseRevision`。两条路径的模型修订按新到旧列在 `GET /api/projects/:id/publications`，普通保存仍记入内部历史。用 `GET .../history/:revision/file?path=...` 读取该版文件。关闭参数化编辑器后向 `POST .../publications/:revision/restore` 提交 `partId`、`baseRevision` 和唯一的 `requestId`，恢复结果会新增一版。

热仿真通过服务数据目录中的 `thermal-runtime.json` 选择 `cpu` 或 `cuda`，默认使用 CPU。GPU 不可用时明确报错，不自动回退。解释器由 `STUDIO_THERMAL_PYTHON` 或运行时设置提供；热求解桥接器、独立引擎路径与 CPU/CUDA 配置见 [ThermoForge bridge](integrations/thermal-bridge/README.md)。几何、网格与矩阵组装在 CPU 执行，CUDA/cuDSS 参与热方程求解。

> 本目录是 CoServe AI 仓库（`coserve-agent`）内的 CAStudio 服务工作树：打包时由 `apps/desktop/scripts/prepare-castudio.ts` 安装并构建，再暂存到应用的 `resources/castudio`。它自带 `package-lock.json` 与工具链，不属于 pnpm workspace；随附第三方组件的许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## DSH 桌面集成

桌面端使用 DSH 原生对话和 harness，CAStudio 提供右侧 CAD、文件、编辑器、构建和仿真界面。`GET /api/dsh/projects` 返回真实项目目录；`POST /api/dsh/projects/:id/prepare` 保留已有 AGENTS.md 并准备 `.coserve/skills`，供 DSH 原生工具使用。嵌入地址加上 `embedded=1&harness=dsh` 后使用桌面对话。DeepSeek 凭据和会话由 DSH 管理。

本地 AI CAD 与结构仿真工作台。通过对话、参数化源码和三维视图构建模型，在同一项目中完成 CAD 发布、结构分析、结果查看。

## 主要功能

CATIA V5 原生导出由用户单独安装的插件提供。Windows 内部候选包已集成[独立写入 CATPart](../../docs/design/M-004/catpart-lab.md#工作台实验入口)，开发版从源码运行时仍需配置隔离环境。恢复发布版本后，Agent 查询和原生导出按发布链读取原构建记录。未固定修订的总成子件继续使用工作区文件。

Windows 桌面版在「插件」面板用「＋」选择 ZIP。相同标识的较新版本经确认后自动备份并更新，需要重新验证启用。插件操作与更新互斥，普通导出只使用空闲的后台 CATIA。若用户中途接手，下一处检查会停止工作。详见[安装、更新及使用指南](../plugins/coserve-catia/README.md#分发与安装)。

用 `cad_part action=design` 按参数查询时，`parameterEvidence` 汇总整份设计记录，即使部分特征因长度限制未显示。观察到输入、存在表达式映射和存在未追踪用途可以同时成立。导出时，插件实际确认的单件参数关系随 CATPart 保存在同目录 JSON 中。总成使用 ZIP 内的 `assembly-report.json`。不要用参数数值相同推断设计关系。

- **统一工作台**：模型居中，检查、参数、仿真、文件和源码是画布上的卡片与抽屉，跟随桌面端的浅色或深色；见[工作台界面](#工作台界面)。
- **参数化建模**：Python notebook、步骤缓存、参数调整、实体/面/边/顶点选择、源码关联，以及 STEP 和场景包发布。
- **三维检查**：STEP/STP、STL、OBJ、GLB/GLTF 与结构化场景包；模型树、显隐、剖切、拆分、参考模型对比和截图。STEP 装配树显示实例名，未命名的实例显示产品名。
- **几何选择**：STEP 来源面整体高亮；同目录同名 STL/STEP 优先预览 STEP。STL 仅含显示网格时提供三角面选择，不自动恢复 CAD 特征。
- **CAD 实体检查**：直接读取 STEP/STP，计算材料并集体积、表面积、质心与包围盒；按自定义密度估算质量，并比较两个版本实际增加或减少的材料，支持差异实体预览与检查 JSON 导出。
- **项目管理**：文件编辑、构建记录、参数校验、项目快照、差异比较、恢复、几何批注及网格检查。
- **结构分析**：选择 STEP 实体的固定面和受力面，设置材料，查看应力与位移。多个实体独立求解时，各实体默认使用工作台设置的材料；API 可按实体编号覆盖。

## 快速启动

需要 Node.js 22.19 或更新版本。以下命令启动工作台；CAD 与求解环境需另行配置。

~~~sh
npm ci
npm run build
npm start
~~~

打开 <http://127.0.0.1:4317>。开发模式使用 `npm run dev`；Windows 也可运行 `start.ps1`。


**参数化编辑器与结构分析的安装步骤见 [运行环境配置](docs/runtime.md)。** Python 依赖、编辑器前端和 CalculiX 不会随 `npm ci` 自动安装；参数化 CAD 环境也可由 `scripts/setup-cad-env.mjs` 一键安装（可选，约 1.1 GB，需联网）。

## 日常工作流

### 设计、仿真、自动反馈与完整交付

在 DSH 设计对话中明确要求“完成设计、GPU 热仿真、依据结果自动优化，并导出设计文件和报告”，内置 `castudio` skill 会沿用 Gmsh 构建与发布、热表面检查、基准仿真、宿主自动优化和成对加密复核。仅请求单次建模或仿真时不会自动启动优化。缺少改变物理问题的工况时仍需补全；示例工况不会被描述为实测工况。

热分析结果页的“自动优化”区域提供“导出完整交付包”。任务结束且实际子任务停止后，服务逐个核对历史源码、构建 STEP 和全部成功求解文件的 SHA-256，生成独立 ZIP，保留导出历史。点击“下载完整 ZIP”保存全部文件，点击“查看闭环报告”查看可打印的完整对比报告。打包失败会显示具体原因，不交付部分成功文件。

交付包的 `final/` 含可编辑 Gmsh Python 源码、STEP、仿真配置与运行关联；`baseline/` 保留原设计和冻结工况；`candidates/` 保留各轮提案、修改理由、源码、STEP 与失败原因；`simulations/` 保留所有成功计算及复核的 PDF、温度历程、网格、实体温度场、XDMF/HDF5 等求解器原生输出。`reports/overview.html` 可离线浏览和打印，`overview.md` 与 `comparison.csv` 便于继续分析。`manifest.json` 和 `SHA256SUMS.txt` 用于核对文件。只有完成成对加密复核且达到显著改善阈值的候选进入最终推荐；待验证、中断、取消、失败或无显著改善时保留基准，候选证据仍完整可查。

接口：`POST /api/projects/:project/optimizations/:task/deliveries` 创建交付包；同一任务版本的并发点击合并。`GET` 同地址列出已完成交付，`GET .../:delivery` 读取清单，`GET .../:delivery/file` 下载 ZIP，`GET .../:delivery/view/reports/overview.html` 查看报告。导出在服务数据目录持久化，恢复任务导致版本变化时正在生成的包会被拒绝；历史交付保持不变。源码包不包括专有 CAD 特征树、制造公差图纸或 CFD 风场结论。

DSH 的新实体设计可使用显式 Gmsh/OpenCASCADE 构建：向项目 `POST .../builds` 提交 `{source,expectedSource,engine:'gmsh'}`，由 `thermal-runtime.json` 的绝对 Python 路径执行；省略 engine 保持原 CAD 运行时。成功构建经 `POST .../builds/:run/publish` 校验并发布到独立目录，随后检查实际热表面、保存工况并调用 `/thermal`。DSH 不持有旧 Pi 编辑锁，可在同一对话回合轮询至完成并读取真实结果；工作区生成的 castudio 技能包含完整步骤。该路径支持新实体热分析，不替换已有 CadFlow notebook，也不将任意模型用于专用圆柱结构分析。Windows 阻止 CadFlow 依赖时仍保持系统安全策略。

热分析运行时，右侧工作区显示求解器实际保存的温度帧和温度曲线。默认跟随最新帧，拖动时间滑块可回看已保存数据。取消或中断后保留的帧带有未完成预览标记，报告下载和保存结果仍以完整求解成功为准。稳态分析显示初始状态与收敛后的稳态解。

「编辑工况」中先选择已发布的 STEP/STL，点击「准备热模型」，再放置表面点、嵌入式点、矩形贴片或整面热源。拖动中心移动，矩形边角调整尺寸；嵌入式点用坐标轴或 XYZ 定位。坐标与尺寸显示毫米，求解配置使用米。矩形高亮和实际面积采用热表面交集，曲面请用点或整面。STL 整面是连通平面组。新增热源需要填写功率与范围；材料预设只是示例值。局部散热沿用相同选区操作。Escape 取消拖动，Ctrl+Z / Ctrl+Shift+Z 撤销与重做。

表单包括整体材料、环境、对流、辐射及功率曲线；高级 JSON 保留未展示字段。保存可保留未完成草稿，点击「运行热仿真」才执行严格物理校验并冻结工况，计算时编辑被锁定。热源结束时间可以早于仿真总时长，以观察断电冷却。结果页保留上一轮结果并提示工况变化，编辑与结果共享相机姿态。

编辑接口：`GET /api/thermal/schema` 返回 schema 与材料预设；项目 `POST .../thermal/inspections` 以 `{source,units}` 启动独立进程检查，`GET .../inspections/:inspection` 查询，`POST .../cancel` 取消，`GET .../surface` 读取真实热表面分组。`POST .../resolve` 接收 `{surfaceHash,selection}`，`POST .../validate` 接收 `{config}`。编辑器元数据作为 case 的独立 `editor` 保存，禁止混入严格求解配置。运行可携带 `inspectionId`、`surfaceHash`、`expectedHash`，源 SHA 或热表面变化后必须重新确认选区。

DSH 设计智能体向项目的 `POST /api/projects/:id/thermal` 提交 `{source,units,config,expectedHash}`，然后轮询至完成并读取真实结果。面板自动选中新任务。`GET /api/projects/:id/thermal/:run` 返回可选 `preview`，其帧通过 `GET /api/projects/:id/thermal/:run/preview/:frame` 读取，稳定的 `.../:run/geometry` 地址提供对应表面。历史完成记录沿用原有结果接口。

1. 创建项目，导入模型或通过设计助手生成源码。
2. 在三维视图检查部件；在参数化工作区调整参数和建模步骤。
3. 在「几何检查与对比」中检查 CAD 实体，按需选择当前文件或已加载的历史参考，比较材料变化；发布经过校验的 CAD，运行受支持的分析。
4. 检查载荷完成度、力平衡、应力与位移结果，再导出报告。
5. 使用项目历史比较和恢复版本；恢复前自动保留当前成果。

源码构建在项目快照副本中执行，可查看日志、取消并发布成功产物。该执行目录不是操作系统沙箱。项目数据保存在 `.studio/`，可通过 `STUDIO_DATA_DIR` 更改；凭据、运行记录、缓存和本机分析结果不随源码仓库提交。

热分析使用独立运行环境，相关操作说明位于 `resources/thermal-sim/`。

## 工作台界面

模型始终在画布中央，其他内容是浮在画布上的卡片：

- 右侧「设计工作室」默认打开，可收起。依次为装配树与约束、参数、特征树、分析、发布历史；结构仿真和热分析在同一张卡片内分步完成，运行后才出现结果小卡。
- 文件、源码和参数程序是左侧抽屉。画布宽度不足 1180 px 时抽屉临时代替卡片，关闭后卡片回到原来的步骤；参数程序较宽，界限为 1420 px。宽度不足 760 px 时卡片改在模型下方。
- 两到三个零件并排显示，点一下即切换；更多零件在菜单中选择。切换后沿用当前视角方向，回到原零件时恢复它的视角和卡片位置。
- 对话或滑块触发重建时，正在变化的参数排到最前并显示当前值、目标值和单位，模型从旧形状连续过渡到新形状，可与上一版对比。模型上同时染色受影响的面，用半透明体积表示它们移动的范围，其余部分淡化；旁边一张临时卡片随形状变化显示数值，超出源码声明的范围时标红，完成数秒后一起消失。染色以新旧几何的实际差异为准，无法从几何确定对应面时只显示数值。
- 源码中的 `# constraint:` 行会列为约束。能读懂的写法会按当前参数算出要求；没有几何测量时一律标为「未测量」，不判定是否满足。
- 根零件以已发布的模型文件命名。新建时输入相同名称（忽略大小写）会打开原件，重命名或派生时须另取名称。空零件显示「暂无模型」，装配树不计入示例部件。
- CAD 服务离线时，首轮工具检查识别项目的 `.coserve/skills/castudio/SKILL.md`，也兼容旧目录 `.agents` 和 `.claude`，继续限制直接写入、命令执行和未确认路由的读图。

## 视口桥接（AI 代理接口）

打开的 CAD 工作台页面会向服务端上报实时三维视口状态，并执行一组白名单指令，供 AI 代理查看和操作视口。状态在界面变化时上报并每 5 秒心跳一次；`connected` 表示 20 秒内收到过上报。纯鼠标旋转视角不触发界面状态变化，状态里的相机位置最长可能滞后约 5 秒。

- `GET /api/projects/:id/viewport/state` → `{ connected, ageMs, state }`；`state` 包含工作区、模型状态、网格列表（最多 500 项）、当前选择、显示选项和相机。
- `POST /api/projects/:id/viewport/command` → 白名单指令：`fit`（视角）、`select` / `select_face`（选择网格或 CAD 面）、`visible`（显隐）、`options`（边线/网格/正交/剖切/拆分/选择模式）、`workspace`（切换工作区）、`snapshot`（视口截图）。工作台未打开时返回 409，页面 10 秒无响应返回 504，参数非法或页面执行失败返回 422。
- `GET /api/dsh/viewports` → 当前已连接（20 秒内有上报）的全部工作台，按最近上报时间倒序：`[{ id, name, workspacePath, ageMs, state }]`，`state` 为完整视口状态；未连接的项目不出现，供代理一次获取所有打开的工作台。
- `snapshot` 指令把当前视口渲染为 PNG，写入项目 `artifacts/viewport/viewport-<UTC 时间戳>.png`，每个项目仅保留最新 10 张；响应返回工作区相对路径 `path`、绝对路径 `absolutePath`、字节数和宽高，可通过 `GET /api/projects/:id/file?path=<path>` 读取。

视口状态与指令结果由打开的页面执行，服务端只负责转发、超时判定和截图落盘；状态只保存在内存中、不落盘，服务重启后需页面重新上报。关闭页面后 `connected` 在 20 秒内变为 false，此时应请用户打开 CAD 工作台标签页。多窗口同时打开时指令结果采用先到先得；接口沿用现有回环地址与来源检查，无额外身份验证。生成到项目 `.coserve/skills/castudio/SKILL.md` 的技能文档包含全部指令的请求示例。

## 散热器自动优化 Skill

内置 [heatsink-optimization](resources/heatsink-optimization/SKILL.md) 指导有 Gmsh Python 源码的散热器依据实测结果调整几何、修复失败候选，并说明制造与网格风险。热仿真结果页点击“自动优化”后，每次设计提案自动携带技能全文与 SHA256；DSH 的原有消息日志保留实际输入，不需要手动调用技能。技能不新增工具权限，任务服务继续独立负责冻结工况、几何约束、预算、求解和复核。

准备 CAD 项目时，同一技能会安装到 `.coserve/skills/heatsink-optimization/SKILL.md`，供普通设计对话发现。已有项目在下次打开时补装；用户修改过的项目副本不覆盖。自动优化始终使用随安装分发的版本，项目副本修改不会改变自动任务。当前只使用任务内历史，不提供跨项目学习或模型训练。

## 开发与验证

~~~sh
npm test
npm run build
~~~

Python 几何、结果解析和网格研究回归，以及内嵌编辑器的构建命令，见 [运行环境配置](docs/runtime.md)。

| 目录 | 内容 |
| --- | --- |
| `src/` | 工作台、对话、三维视图和分析界面 |
| `server/` | 项目 API、执行任务、参数化服务和结果读取 |
| `resources/parametric/` | 圆柱模板、CAD 发布 |
| `resources/structural-sim/` | 结构求解、结果解析、报告及回归测试 |
| `resources/cadflow-wheel/` | 官方 CadFlow 0.2.0 Windows wheel（原生 `cadflow_core.dll` + OCCT 7.9.3） |
| `resources/castudio-runtime/` | 参数化运行时与内嵌编辑器（改编自 SimpleCADAPI） |
| `tests/` | 工作台自动化测试 |
| `docs/` | 安装与配置说明 |

随源码分发的依赖保留各自的许可证、版权和必要声明，参见 [第三方声明](THIRD_PARTY_NOTICES.md)。
