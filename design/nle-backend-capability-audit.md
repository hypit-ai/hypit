# NLE 后端能力审计

> 状态：当前 NLE 产品能力、所有者事实、Host API 与执行能力的实现审计。

## 目的

这份审计把 NLE 工作台的产品验收能力映射到当前 Hypit 权威边界。它回答四个问题：

1. 哪个 Owner 保存这项能力的作者事实；
2. 它应当表现为 Observation、Command、Operation、Action 还是 Interaction；
3. 当前代码已经闭合到哪一层；
4. 下一项实现应补 Owner fact、产品 planner、Executor，还是仅补 transport projection。

产品能力不能直接展开成一组互不相关的 HTTP 路由。浏览器、Desktop、Agent 和 CLI 应调用同一组类型化
Host 契约；HTTP 只是其中一个 Adapter。

本次取证以 `packages/application`、`packages/project`、`packages/media-asset`、`packages/media-local`、
`packages/nle` 和 `packages/nle-studio` 的当前实现为准，并以 System Constitution、Project Host、NLE、
NLE Editing Surface 与 NLE Studio 的 Owner 设计解释其边界。产品清单只提供验收意图，不替代这些权威。

## 审计状态

| 状态 | 含义 |
| --- | --- |
| **已具备** | 当前事实、Service 或 Action，以及至少一条实际调用路径已经成立 |
| **产品缺口** | Owner fact 和底层命令存在，但缺少 Product Session 的语义 planner、有限投影或 receipt |
| **执行缺口** | 作者事实足以提出请求，但尚无可观察、可取消并持有结果的 Executor Action |
| **事实缺口** | 当前 Owner 文档无法持久表达该能力，必须先建立领域事实 |

“已具备”不表示所有交互已经完善。“产品缺口”也不表示浏览器完全无法操作；它常常意味着当前浏览器在
自行组织底层命令，而权威规划尚未回到后端。

## 当前运行切面

```text
ApplicationHost
├─ ProjectHost
│  ├─ Project Media Service
│  ├─ Package Environment
│  ├─ Project Resource Gateway
│  └─ Owner document registry
├─ NLE Studio Product Session
│  ├─ NLE Project Service
│  ├─ Studio 会话轨锁与导航
│  ├─ NLE Editing Surface
│  └─ package contributions
└─ AIGC Execution Directory
   └─ selected project Capability Invocation clients
```

NLE Studio 在 ApplicationHost 打开的 ProjectHost 上建立 Product Session。`observe` 读取有限视图，
`command` 提交当前 Owner 命令，`operate` 将产品意图规划为守卫过的事务。编辑返回 compact receipt，后续
变化由编排状态和 invalidation event 投影。影音与 Media Action 由发起它们的 Product 或 Owner Service 调用
各自注入的 Executor，再投影进度、取消和资源。AIGC Capability Invocation 使用独立的 Execution Directory。

## 总览

| 产品能力 | 当前主要所有者 | 审计结论 |
| --- | --- | --- |
| 文件和媒体显示 | Project Media Service、Media Executor | 接受、目录、资源读取、派生视图、素材试听和可见范围请求已具备 |
| 轨道和拖放 | NLE Project、NLE Studio planner | Studio 后端规划最终落点、锁、关联成员与补轨 |
| 插入和磁吸 | NLE Project、产品编辑策略 | 显式范围插入和闭合已具备；接近片段边缘时可按精确时间吸附 |
| 片段剪辑和关联 | NLE Project | move、trim、split、slip、roll、ripple 和 detach 已具备生产路径 |
| 复制和复合片段 | Product Session clipboard、NLE Composition | 同一文档内 clipboard、多轨复合与拆解、原地独立化和 Session 导航已具备 |
| 画面和动画 | NLE Picture appearance、package Operator | 布局、源画面裁剪和效果编辑已有后端路径；关键点新增和移动待定 |
| 变速和定格 | NLE source time、Media Frame | 定时媒体和复合片段支持符合条件的恒速及正向曲线。音频正向变速保留音调，无声画面可倒放，正向视频可定格 |
| 转场 | NLE Transition、package Operator | 相接切点物化、效果替换、参数、对称时长和移除已具备。Roll 移动公共切点，编译读取两侧延拓画面 |
| 滤镜、调节和特效 | Present Process、Present、Adjust、package Operator | 片段效果与独立处理片段已有创建和参数通路，特效还可由组件提供画面 |
| 文字和字幕 | package Component、NLE materialization | 文字与字幕走同一根表单和正文读取契约。字幕支持逐段时刻、具名样式记录和同时间线跳转 |
| 包目录 | Project Package Environment、Studio | 项目按 ID 显式选择卡片，同一符号可有多套初值。卡片支持小类、包文案及随包分发的封面和动效 |
| 属性面板 | NLE Editing Surface、Studio selection | 已有单选投影；时间线详情与多选边界见 [属性面板审计](nle-studio-inspector.md#当前实现与验收) |
| 声音 | NLE Audio Process、Reconstruction | 片段增益、已有包络点编辑、混音波形和正向保音调变速已具备 |
| 播放和导出 | Audiovisual Executor | 单帧、有限音画播放区间、混音波形、导出与统一 Action 观察已具备 |
| 保存和撤销 | NLE Project Service、Node Owner Provider | revision、事务、历史、显式保存、compact receipt 与变化事件已具备 |

## 1. 文件和媒体显示

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| 接受视频、音频和图片 | Adoption Action；Project Media Service | Node Media adoption 检查容器、写入 Media Asset、刷新 Catalog；Studio 提供文件上传 Adapter | **已具备**。默认导入保留已知色彩与透明通道，并报告需要转换的素材 |
| 从字幕文件创建 Item | Caption materialization input | Jensen 从 Script 和已对齐 Transcript 物化字幕。Studio 暂无 SRT 导入或分轨入口 | **产品缺口**。SRT 导入还需要确定输入文件的寿命 |
| 目录元数据与失败诊断 | Observation；Project Media Service | Catalog 暴露引用、媒体类型、时长、画面尺寸、旋转、音频存在性及 available/missing/invalid | **已具备** |
| 多个 Item 复用同一素材 | NLE occurrence；NLE Project | 多个 Media Present 保存同一便携 Media Asset 引用，trim、retime 和 Process 属于 occurrence | **已具备** |
| 缺失素材保持作者结构 | Media observation + NLE reference | Catalog 可报告 missing；Timeline 提供 Item 到 Media identity，客户端可定位受影响片段 | **已具备** |
| 从项目素材库移除素材 | Project Media Service + 项目引用检查 | `asset.remove` 检查已保存的引用和打开的 NLE 快照，然后移除素材清单及目录归属 | **已具备**素材库移除，源文件及附件保留 |
| 原媒体按需读取 | Project resource capability | Project Resource Gateway 与 Studio resource route 支持 capability token 和 byte range | **已具备**，但只是资源读取，不等于解码后的逐帧/同步播放 |
| 素材与 Item 缩略图 | Media / Studio source-preview Action | 素材与媒体 Item 共用源采样，Item 通过 source-time 定位每格画面。子时间线与组件使用编译采样，缓存可复用并按需细化 | **已具备** |
| 波形 | Media / Studio source-preview Action | Studio 以数值峰值块绘制素材与 Item 波形。子时间线使用自己的混音峰值，节目波形读取当前 Composition 的混音图 | **已具备**，包络的映射限制见下文 |
| 包卡片预览 | Project Resource Gateway + Studio Catalog | 选中的包条目可发布静态和悬停预览，使用会话资源 URL。Jensen 的「淡入」「淡出」各有封面和动效 | **已具备** |
| 官方库的浏览与获取 | Application 索引 Observation、刷新与备货 Action；Project 获取 Action；清单 Command | [分发设计](distribution.md#host-operations-and-callers)把这些定义为 Host 操作，Studio、CLI 和 Agent 是平等的调用方。各 tab 先列本项目分区，再列索引分区。当前 Package Environment 在打开项目时载入一次，Studio 只投影清单选中的卡片，侧栏小类来自 Studio 源码 | **执行缺口**。缺索引读取与刷新、发行存储与备货、包管理器执行端口、清单命令、安装后的目录失效，以及对应的终端命令 |
| 音频试听 | Media/NLE playback Action | 素材可输出指定 Media 区间的 WAV；NLE 播放区间可包含混合音频 | **已具备**素材与节目试听；独立 occurrence 试听范围待定 |

## 2. 轨道和拖放

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| Item 移动与换轨 | Product Operation -> NLE transaction | `timeline.drop` 依据锚点、落点和选区统一计算精确 delta 和逐 Item destination | **已具备** |
| 空白区域补轨 | Product Operation -> `track.add` + `item.move` | 后端生成身份与轨道顺序，新增 Track 和移动 Item 作为一次 NLE 事务提交 | **已具备** |
| 兼容轨道与锁 | NLE Studio planner + Surface guard | 后端跳过锁定及异类目标，并拒绝从锁定源轨道移动 | **已具备** |
| 落点冲突分配 | NLE Studio planner | 按 Studio 交互策略为新 Picture Present 冲突寻找邻轨或补轨，保留已移动成员间的画面关系和 Audio mix | **已具备** |
| 多选保持相对布局 | NLE Studio planner | 同源轨道成员作为一个批次；Group、Transition 和 Matte 端点闭包共享时间位移，保留轨道相对显示顺序 | **已具备** |
| 默认时长 | Materialization planner | Studio 采用 Interpretation 或 offering 的 duration，常量媒体采用 SVML 帧网格上的五秒默认时长 | **已具备** |
| Track 层级排序 | NLE Command | `track.move` 修改 Composition 中 Track 顺序；lowering 按 Picture Track 后到前组合 | **已具备**，当前浏览器直接发底层命令 |
| Track 类型兼容 | NLE fact + product planner | 拖动沿用源轨道的输出域，物化使用各 offering 或 Media 的输出域 | **已具备** |
| Track 锁定 | Studio 会话操作 | `track-lock.set` 与 Surface guard 已实现 | **已具备**，但多成员 Operation 必须在后端一次检查所有触达 Track |
| Track 画面与声音开关 | NLE Project Command | `track.update` 分别写入 `pictureEnabled` 和 `audioEnabled` | **已具备**。分别控制画面和混音贡献 |
| 空轨回收与空间联动 | NLE transaction + Studio 会话操作 | 事务回收由有片段变为空的轨道。空间联动把本次布局编辑写回同轨的自有布局，裁剪仍逐片段编辑 | **已具备** |

## 3. 插入和磁吸

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| 在播放头插入并后移范围 | NLE Studio Operation | Media、Component 和 Composition 物化接受显式目标 Track 和 `insertTracks`，后移和插入一次提交 | **已具备**边界与空隙内的插入 |
| 关联成员随插入移动 | NLE Studio planner | 后移验证 Group、Transition、Matte 成员均在同一受影响范围，提交守卫所有触达轨道 | **已具备**显式范围 |
| 拖动磁吸 | Product Session policy + NLE time | 浏览器选择候选边缘，Studio 放置规划器根据目标片段 ID 计算精确时间位移 | **已具备**片段边缘吸附 |
| 关闭空隙 | NLE Studio Operation | `timeline.close-gap` 从播放头及指定 Tracks 求精确空隙边，整体位移后段，并守卫关系范围 | **已具备**单个显式空隙 |

## 4. 片段剪辑和关联

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| move、trim、slip、roll、ripple trim | NLE Studio Operations | 精确移动、裁剪、移动素材窗口、双侧调整直切、显式范围内的尾部连动；边缘延长检查当前素材边界 | **已具备**后端路径 |
| split | NLE Studio Operation + NLE Command | `timeline.split` 对选区内跨越播放头的 Items 一次提交，各自切分 source/control time | **已具备** |
| 删除播放头一侧 | NLE Studio Operation | `timeline.trim` 按精确帧位置修改指定 edge | **已具备** |
| 删除并保留空隙 | NLE Studio Operation + NLE Command | `timeline.remove` 原子删除显式选区及关联 Transition/Matte，保留其它 Item 的时间 | **已具备** |
| 删除并闭合空隙 | NLE Studio Operation | `timeline.ripple-remove` 删除连续选区，在显式 Tracks 内整体移动后段 | **已具备**显式范围 |
| Picture/Audio 协调编辑 | NLE Present | 一个 Present 可同时拥有 Picture 与 Audio appearance，共享 occurrence 时间和 source-time | **已具备** |
| 分离音频 | NLE Studio Operation + NLE Command | `audio.detach` 将同一个有声媒体 Present 拆成独立画面与声音，轨道放置与拆分一次提交 | **已具备** |
| 编辑分组 | NLE Project | Group 引用同一 Composition 内的 Item，移动统一位移，分割和删除维护成员关系 | **已具备** |

## 5. 复制和复合片段

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| 复制、剪切和粘贴 | Product Session clipboard + NLE Studio Operation | Session 保存选区；粘贴重建身份、精确时间和轨道分配 | **已具备**同一 NLE 文档内 |
| 复制 Transition、Matte 和 Group | NLE Studio paste planner | 完整的 Transition、Matte 和 Group 与新 Item 在同一次 Project 事务中粘贴 | **已具备** |
| 建立复合片段 | NLE Composition + Operation | `composition.compound` 将选中的多轨 Present 和完整关系收进子 Composition，校验父时间线的画面层级和音频调节顺序 | **已具备**可等价替换的选区 |
| 进入与返回复合片段 | Product Session | 进入按源时间映射定位内部播放头，返回时恢复 Session 保存的父播放头位置 | **已具备** |
| 使内部时间线独立 | NLE Studio Operation | `composition.make-unique` 深复制本地定义并在原位重绑当前 Item，保留 Media 引用并复制片段参数 | **已具备** |
| 外层移动、裁剪和变速 | Composition Present | occurrence 拥有独立 placement 与 source-time；Nested lowering 已实现 | **已具备**底层语义 |
| 拆解复合片段 | NLE Studio Operation | `composition.explode` 将全长、原速、原布局的复合片段展开为父时间线上的有序轨道和关系 | **已具备**可等价展开的实例 |

## 6. 画面和动画

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| 位置和画框尺寸 | NLE Picture layout | layout 保存 x、y、width、height；Canvas 与 Inspector 有有限投影和 guarded spatial edit | **已具备** |
| fit 与内容焦点 | NLE Picture layout | fit、contentX、contentY 已持久化并参与 lowering | **已具备** |
| 旋转与镜像 | NLE Picture layout | 原生布局以 `rotationDegrees` 和 `mirrored` 保存方向；空间编辑可在缩放越过边界时更新手性 | **已具备** |
| 不透明度与局部变换 | Picture Process + package Operator | Jensen 的 Filter 和 Transform 提供不透明度与局部变换参数 | **已具备** |
| 源画面裁剪 | NLE Picture appearance | `crop.set` 写入 occurrence 的 `picture.crop`，四边按解释后的源画面归一化，编译先裁剪再适配画框 | **已具备**事实、写入与求值 |
| 画面属性关键帧 | package Operator parameters | Jensen 的 Transform 和 Filter 通过 Inspector 编辑已有关键帧的值与插值方式 | **已具备**已有点值与插值；新增、移动和移除点仍缺 |
| 关键帧移动、冲突和剪辑跟随 | package authoring + Process Control time | Process 的 local Control relation 会随 split、trim 和 roll 切片、重定时 | **产品缺口**。package authoring 负责点级操作，NLE 负责 occurrence 时间关系 |

NLE 保存画面处理的放置、顺序、启用状态、Control time 和实例参数。具体属性、关键帧和插值由对应的
Operator 包定义，产品通过该包的 authoring contribution 显示并编辑它们。

## 7. 变速和定格

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| 恒定速度与倒放 | NLE source-time + Studio Operation | `timeline.retime` 保留单段源区间和 Item 左边缘，以有理倍率计算新的时长与映射。包含声音的 Item 使用正向速率 | **已具备**单段变速与无声画面倒放 |
| 曲线变速 | NLE source-time + Studio Operation | `timeline.speed-curve` 从源位置和倍率生成连续正向映射。Studio 可加点、拖动、删除、恢复正常倍率，并在提交前查询事务可用性。子时间线切分与内裁保留已写入的曲线并调整读取窗口 | **已具备**符合条件的定时 Media 和 Composition |
| 音画协调变速 | NLE Present + Audio Executor | 同一 Present 的 Picture/Audio 共用 source-time，本机执行器消费正向无回绕的恒速和曲线映射 | **已具备**正向变速 |
| 保持音调策略 | Audio Executor | 恒速使用 FFmpeg 的 `atempo`，曲线按映射位置对齐并交叠 PCM 读取，预览与导出使用同一输出采样格 | **已具备** |
| 定格 occurrence | Media Frame Present + source-time | `media.freeze` 在画面轨插入固定取样片段，分割和后续位移同一笔提交。被遮罩者的各段继续引用原位遮罩源，且须保持覆盖 | **已具备**无活跃 Picture Process、未参加联动且未充当遮罩源的正向 Media 采样 |
| 变速期间的动画与音量点 | Process Control time + package parameters | 保留完整的显式 Control time，变速后的可见区间限制求值。出入场仍锚定片段边缘，点值由各 package 拥有 | **已具备**独立的 Process 时钟 |

## 8. 转场

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| 添加 Transition | NLE relationship + package Operator | 相接的 outgoing/incoming、精确时长和包参数存入一条关系 | **已具备**基础路径 |
| 从选区添加 Transition | NLE Studio Operation | 两个选中 Item 由后端按精确时间排序并校验直切关系 | **已具备** |
| 从播放头选择切点 | NLE Studio Operation | 按显式 Picture Track 和精确播放头时间查找唯一的直切 | **已具备**后端路径 |
| 修改类型、参数和时长 | Studio Operation + package Inspector | 可替换 offering，用转场把手编辑关系时长，用右栏编辑包投影的有限字段。时间线标题来自算子展示贡献 | **已具备** |
| 素材边界补帧 | NLE lowering + exact source mapping | 切点两侧读取 Picture，沿方向和速率延拓到 Source 边界并保持边界帧 | **已具备** |
| move、trim、split 后维护关系 | NLE Studio planners + NLE transaction | 移动随关系展开，Roll 协调裁剪公共边，分割在转场窗口外重绑切点端点 | **已具备** |
| 删除 Transition | NLE Studio Operation | `transition.remove` 删除切点关系，并检查端点轨道锁 | **已具备** |

## 9. 滤镜、调节和特效

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| occurrence-local 处理 | Present Process | Picture/Audio appearance、Reader、Serializer、validator 与 lowering 使用同一 `processes` 事实 | **已具备** |
| Programme-scope 处理 | Adjust Item | Adjust 是独立 Timeline Item，对同层以下累计信号生效 | **已具备**事实和求值 |
| 添加片段效果 | NLE Studio catalog + Operation | `hypit.nle-process` 物化到已有 Present 对应的信号处理链；Adjust offering 也可显式声明 `onItem` 配方。多目标统一校验并以一笔事务提交 | **已具备** |
| 启用、停用、排序、删除 | Studio Operations + NLE Commands | 有限 Inspector 投影各信号处理链；操作寻址当前 Process 并检查 Project revision 和会话轨道锁 | **已具备** |
| 独立效果创建与长度编辑 | Adjust offering + Timeline edit | Adjust 通过目录放置，沿用通用 move/trim，裁剪由 NLE 切片 Control 时间 | **已具备**基础路径 |
| 标准调节 | 调节轨 Adjust + `@hypit/picture-adjustments#grade` | 同一个 Item 开放明暗、色彩、HSL、曲线、色轮、细节和可选项目内 `.cube`，从中性值或包预设物化 | **已具备**后端参数、写回与渲染，见[标准调节设计](nle-picture-adjustment.md) |
| 参数编辑 | package authoring + Inspector | Operator 通过 Inspector 写回所选对象的参数 | **已具备**基础路径 |
| 效果预览 | NLE Preview Action | 单帧和播放区间消费含 Process/Adjust 的同一 NLE Programme | **已具备** |

滤镜和特效的控制由各自的 package symbol 声明。标准调节的控件和值域由调节算子包声明，与它们共用
现有的 NLE 放置、有限表单和写回契约。[NLE 轨道角色](nle.md#filters-adjustments-and-effects)

## 10. 文字和字幕

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| 从 catalog 创建文字或字幕 | Component offering + materialization | Jensen 选择 Reference title 和 Fine Caption，初始时长、布局与值由 offering 提供 | **已具备** |
| 参数显示和编辑 | package Inspector + authoring contribution | Host 投影有限标量、稳定 row collection 和可用行操作，提交时重新解析地址并调用 reducer | **已具备**有限结构化路径 |
| 时间线标题与正文 | Track 角色、源标题、Component 正文读取 | 文字和字幕轨优先显示组件读取的正文。滤镜、调节和特效显示包符号的投影标题。画面和音频轨消费对应预览 | **已具备** |
| Component Media inputs | Component occurrence + package declaration | Package 声明当前 slot 与信号要求，Studio 投影 Inspector、验证物化 seeds 并接受 bind/unbind；`ranking` 使用逐条目静态图片 slot | **已具备** |
| 字幕逐段和内部时间 | caption Component parameters、NLE source time | `caption-fine` 保存字面内容和按段 ID 寻址的精确时刻。逐段高亮和动画只读组件源时间；样式显式声明动画帧率，NLE 独立负责取样及使用窗口 | **已具备** Jensen 编辑路径 |
| SRT 导入和多轨分配 | Studio Operation | 批量物化已有 Jensen Script 路径。由 Studio 接收 SRT 并把重叠字幕分轨的入口待定 | **产品缺口**，并依赖导入文件的寿命决策 |
| 字幕样式 | Component parameters、SVML parameter record | 包声明样式参数组。当前样式写向本地参数或所引用的具名记录，正文与逐段时刻保留在选中字幕。列表页可按当前时间线片段起点跳转 | **已具备** |
| 预览和导出一致性 | NLE 交付编译 | Frame Preview、Playback Preview 与导出共用 NLE 编译入口和 `HtmlProgram` 帧接口 | **已具备** |

### 组件验收切片

三个 package 作为通用契约的验收切片，而不是三个专用后端：

| 验收 package | 必须证明的通用能力 |
| --- | --- |
| Reference title | Jensen 实测 Component offering、标量 Inspector、Picture layout、Timeline 文本和真实帧预览 |
| `caption-fine` | 字幕段表、精确内部时间、可引用的样式记录、按当前时间线跳转和真实帧预览 |
| Ranking Tier board | 可重复折叠组、稳定行 ID、顺序编辑、行内 Media 绑定和真实帧预览 |

## 11. 声音

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| Audio occurrence 与处理 | NLE Audio appearance | Present 可有 Audio appearance，并绑定有序 Audio Processes | **已具备**基础 |
| 片段增益 | Audio Process + package Operator | Jensen 选择 Gain offering，通过 Inspector 编辑倍数，播放与交付消费同一 AudioProgram | **已具备** Jensen 路径 |
| 淡入淡出 | Audio Process + package Operator | fade 是 Audio Operator 的时间化 closed value | **产品缺口**。需要标准 envelope package 与属性面板控件 |
| 音量包络与关键点 | package Operator parameters | Gain 投影已有线性关键点的精确时间和可编辑增益；NLE 保存其 Process 与 Control relation | **已具备**已有点的增益编辑；创建、移动和移除点仍缺 |
| Track 混音开关 | NLE Track | Track 的 `audioEnabled` 参与 lowering | **已具备** |
| 混合播放、导出与波形一致性 | AudioProgram / Media Actions | 播放、交付和 Programme 波形共用 Audio lowering 与本机混音图；Jensen 验证停用轨道只改变 Programme 波形 | **已具备** |

音量、淡化和包络可以成为官方标准 Audio Operator，但不因此成为 NLE 中央字段。NLE 产品可以为标准 package
提供一等手势；该手势仍通过 package authoring contribution 规划对 closed value 的替换。

## 12. 播放和导出

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| 确定性 Programme 构造 | NLE lowering | accepted NLE snapshot 可编译为闭合的 Picture 与 Audio 程序，包括 Nested、Process、Adjust、Transition 和 Matte | **已具备** |
| 结构 Canvas | NLE projection | 无 Preview Executor 时可显示 Item frame 与直接 Media identification | **已具备**，它不是渲染结果 |
| 单帧预览 | HTML frame Action | 调用方以当前 revision 和 Composition 请求精确一帧并获得 PNG capability | **已具备** |
| 暂停定位与逐帧 | Studio Session Picture Programme | 浏览器复用当前 Composition 的文档，在同一个播放头位置交接编辑后的新版本 | **已具备** |
| 播放 | Studio Session Programme 与浏览器 transport | 在原预览页连续播放画面，提前排程同一 Audio Programme 的短 PCM 缓冲 | **已具备**；超出原生路径的源按闭合采样逐帧请求 |
| 导出 | HTML video Delivery Action | Project 范围的 `NleDeliveryService` 已提供启动、观察、取消与资源交付，并调用注入的 `HtmlVideoExecutor`；Jensen Project 已完成生产路径 | **已具备**后端路径 |
| Action 恢复与结果生命周期 | Delivery Service + selected Executor | 当前 Service 保存打开进程内的 Action；跨进程重启恢复尚未实现 | **执行缺口** |

Preview 与 Export 消费同一 accepted Project revision、NLE 编译 和 `HtmlProgram` frame ABI。输出
时钟、编码和任务恢复属于 Executor，不进入 NLE Project。

## 13. 保存和撤销

| 能力 | 形态与所有者 | 当前证据 | 状态与缺口 |
| --- | --- | --- | --- |
| Project 保存与重开 | Owner Provider + NLE Project Service | 显式 save、savepoint 与 reload 已实现；Media、Component、Process 和 Adjust 均经同一 SVML Reader/serializer 往返 | **已具备** |
| 原子用户编辑 | NLE transaction + Editing Surface | 一次 transaction 完整校验后提交；失败不改变 Service state | **已具备** |
| revision 冲突 | Owner Services | Surface 检查 Project expected revision 与当前会话轨锁 | **已具备** |
| undo/redo | Owner Services | Project Service 保留剪辑历史；新 transaction 清空 redo 分支 | **已具备** |
| Session 状态恢复 | Product Session | selection、playhead、zoom 和 pointer draft 当前在浏览器；不属于 剪辑撤销 | **产品缺口**仅限产品体验，不进入作者历史 |
| compact receipt | Product Session | Studio command、物化、Media import、save 和 reload 均返回 status、changed、invalidated 与有限 result；浏览器按 invalidation 重读有限 observation | **已具备** |
| change event | Application/Project/Product/Action event projection | Application lease/session、Project Media generation 与 document inventory、Studio owner invalidation 和 Delivery progress 均可订阅并经 loopback SSE 投影 | **已具备** |

Project 时间保持精确有理值。SVML 的 edit rate 定义工作台帧网格，Studio Operation 在边界把帧位置转换为精确
时间；持久文档不把 Programme 时间降格为某一界面的整数帧。

## 目标 API 族

以下 API 建立在当前 SVML、Project validator 与 lowering 对同一 NLE Project 事实的无损闭合上。

### Product Session

```ts
interface NleStudioProductSession {
  observe(request: NleStudioObservationRequest, locale?: string): Promise<NleStudioObservation>;
  command(command: NleEditingSurfaceCommand): Promise<NleStudioOperationReceipt>;
  operate(operation: NleStudioOperation): Promise<NleStudioOperationReceipt>;
  subscribe(listener: NleStudioEventListener): () => void;
  startAction(request: NleStudioActionRequest): Promise<NleStudioActionObservation>;
  observeAction(handle: string): NleStudioActionObservation;
  cancelAction(handle: string): NleStudioActionObservation;
  save(): Promise<NleStudioOperationReceipt>;
  reload(): Promise<NleStudioOperationReceipt>;
  resource(token: string): ProjectHostResourceResolution;
  close(): Promise<void>;
}
```

`command` 服务已经闭合的 Owner 命令。`operate` 服务需要根据当前 Project、Package 与 Session 上下文
规划事务的用户意图。浏览器可以保留 pointer draft，但不能决定最终轨道分配或事务边界。

### Observation

第一组有限 Observation 是：

- `open`：首屏所需 status、Timeline、Canvas、Media、Catalog 与 Preview 状态；
- `timeline`：当前 Composition 的有限 Timeline scene、affordances 与 Media 源时间映射；
- `canvas`：NLE-owned Item frames；
- `inspector`：一个 Item 及其 Process 的有限编辑表面；
- `transition-inspector`：一个 Transition 的端点、精确时长和有限字段；
- `media`：Project Media Catalog；
- `catalog`：Project manifest 选中的 author-facing offerings；
- `component-inputs`：一个 Component occurrence 的 Media slots 与当前绑定；
- `action`：一个 Action handle 的有限状态。

Observation 不向不可信前端发布完整 Project 文档、package 函数、绝对路径或 Executor 私有状态。

### Operation

当前事实已经足以支持的第一组产品 Operation 是：

- Timeline drop、显式插入、close-gap、trim、split、slip、roll、ripple、remove、clipboard 和画面 retime；
- Media、Component、Process、Adjust、Transition 与 Composition materialization；
- Composition compound、make-unique、explode、进入与返回；
- Component Media bind/unbind；
- Inspector finite edit/action；
- Track add、move、enable 与 会话轨锁；
- Group create/replace/remove；
- detach audio。

每个 Operation 接受 expected Project revision，重新读取当前 package declarations 与 会话轨锁，生成
一个完整 owner transaction，再返回 revisions、结果地址和 invalidated projection names。

### Action

Product Session 或 owner Service 需要为自己调用的 specialized Executor 投影 Action contract：

- start；
- observe；
- subscribe；
- cancel；
- owner 明确承诺时的 reopen/recover；
- open completed resource。

当前 Action kinds 包括 Media source-preview、thumbnail、storyboard、waveform 和 audio-preview，以及 NLE
picture.source-preview、audio.source-preview、frame-preview、playback-preview、programme-waveform 和 delivery。
它们的 handle 分别属于 Media 或 NLE Product/Service。Provider/model Capability Invocation 的 handle
属于选中的 AIGC Execution Environment，并按该 Environment 的恢复契约长于 Product Session 和调用者连接。

### HTTP projection

NLE Studio 的 loopback Adapter 应投影少量稳定路由，而不是每个按钮一条业务路由：

```text
POST       /api/observe
POST       /api/command
POST       /api/operate
GET        /api/events
POST       /api/actions
GET        /api/actions/:handle
DELETE     /api/actions/:handle
GET|HEAD   /api/resources/:token
POST       /api/save
POST       /api/reload
```

影音和 Media Action 由发起它们的 Product 或 owner Service 投影，并由各自注入的 specialized Executor 持有；
只有 AIGC Capability Invocation 才由 ApplicationHost 的 Execution Directory 路由到选中的 Environment。

## 待讨论的产品策略

- 穿过已有 Item 的插入需要确定切分时 Transition、Matte 和 Group 的处理。头部 ripple trim 需要确定移动的侧和保留的基准边。
- 一次压缩多个不相交空隙需要明确各段的联动范围和处理顺序。当前单空隙操作使用调用者提供的 Tracks。
- 字幕源需要先确定引用和寿命，再开放导入和批量分轨。
- 跨 NLE 文档或 OS 剪贴板需要明确 Media 和 Composition 引用的导入与重绑边界。
- 多轨复合与任意解除复合需要明确跨轨混合、Adjust 作用域、外层处理和非线性时间关系如何转写为父级作者事实。
- 独立 occurrence 试听需明确是否包含所在 Track 的 Adjust 与上层混音。
- 时间线画面按映射结果取样并保留间隙。波形已按可见映射分段绘制，回绕或零速段的波形表现仍待定。
- 淡化时长、关键点添加和移动需要确定 Process Control 时间坐标、冲突与裁剪后保留策略。预览和交付已消费同一闭合值。

## 待补执行能力

- 需要精确源帧的媒体映射逐帧取样，复杂素材的连续预览吞吐仍取决于本机解码能力。
- Delivery Action 保持打开进程内的状态。进程重启后的恢复需要持久计划、结果提交与清理协议。
- 针对增量缓存、空间 Process、预览管线、SVML 表达能力与核心硬编码的系统性问题与演进建议，见
  [NLE 与 SVML 架构全量审计](nle-architecture-review.md)。

## 闭合标准

一项能力只有同时满足以下条件才从审计中标记为“已具备”：

1. 当前 Owner 文档能持久保存全部必要作者事实；
2. Owner Reader 和 Service 能验证并原子接受它；
3. Product Session/owner Service 暴露有限 Observation 与语义 Operation/Action；AIGC Capability Invocation
   由选中的 Execution Environment 暴露；
4. 会话轨锁、revision 和 package selection 在提交时重新验证；
5. mutation 返回 compact receipt，事件只发布 invalidation 和当前地址；
6. Preview 与 Export 消费同一 accepted NLE meaning；
7. 浏览器无需解释完整作者文档、执行 package 代码或重建事务规划。
