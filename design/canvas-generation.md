# Canvas 生成后端设计

> 节点文件、模型装配、报价与生成回填由 Canvas Service 实现。精确操作见 [Canvas 后端和项目文件](canvas.md)及[操作与终端接口](canvas-api.md)。

## Owner 与调用边界

| Owner | 负责的事实与动作 |
| --- | --- |
| Canvas Service | 保存生成配方、输入关系、运行历史和当前引用。解析下游输入，提交生成，观察运行并写回选用。 |
| ApplicationHost 与 ProjectHost | 为 Studio、CLI、Agent 和项目程序提供同一个 Canvas Service。装配项目模型、Media 和允许访问的 Execution client，并持有未完成动作需要的会话。 |
| Execution Environment | 接受模型请求，维护 Invocation、状态、取消和恢复。生成结束后发布具名输出和实际文件。 |
| Provider | 把模型请求映射为服务请求，负责端点适配、凭证、报价、计量和参考素材策略。HypiHub 适配器连接 HypiHub 服务。 |

CLI 可以直接向 Execution 提交相同的模型请求，取得 Invocation 地址和 Publication。Canvas 可以把该运行
加入节点历史。如果调用者要选用其中一个文件，Canvas 在同一事务里关联所属运行并保存具体文件引用。
Execution 的请求、恢复和产物地址在这两条路径中相同。连线描述取值关系。A 的文件选用落盘后，B 变为可生成，
仍由调用者发起 B 的运行。
[Execution 与 Canvas 的现有边界](explicit-programs-and-execution.md#executionhost-boundary)

## 项目模型装配

沿用 NLE 的项目装配方式。ProjectHost 按项目 manifest 加载选定包的 `./hypit`，并解析启用的创建目录项。
Canvas Service 从共享的 ProjectPackageEnvironment 装配模型定义、编辑器描述和创建目录。模型按模型家族发行，
图片、视频、音频共享一套协议。每个模型有自己的符号和执行 Capability。实际可用端点由 Execution Environment
报告。缺包诊断包含所需包、模型符号和引用它的节点。 [NLE 装配入口](../packages/nle-studio/src/packages.ts#L264)

- Canvas 生成节点只有一个媒体输出口，类型在节点上确定为图片、视频或音频。模型定义指明对应的 Publication
  输出及其文件顺序。每次运行可以发布多个候选，节点同时只有一个有效输出文件。历史、选用和预览共用该规则。
- Canvas 统一提供「生成」。Provider 的数量参数属于模型和端点的能力，候选数以实际发布的文件为准。
  Seedream 5 Lite 的一次 `n=3` 实测交付了一个三格 JPEG，在 Canvas 中计为一个候选。

### 受控输入与面板控件

`recipe.inputs` 是由当前模型定义约束的键到输入绑定的表。模型为各输入声明稳定键、值类型、默认值、必填条件和
约束，可按模式提供不同的启用字段、选项和默认值。Canvas 根据类型定义可用的取值来源。文件保存作者实际写入的
绑定；缺省字段由模型在观察与准备请求时解析。同一模型定义也供直接提交给 Execution 的请求校验使用。

| 输入值类型 | Canvas 中允许的绑定 | 有限控件 |
| --- | --- | --- |
| 文本、布尔、数字、枚举 | `{ value }`，数字与枚举按当前模式校验范围和选项 | 单行或多行文本、开关、数字框、下拉 |
| 单个图片、视频或音频 | `{ media: { path } }` 指向项目素材，或 `{ from: { node, output } }` 读取上游节点当前输出 | 媒体选择，可接收连线 |
| 有序媒体列表 | `{ items: [...] }`，每项是一个该输入允许的媒体绑定，按列表顺序解析 | 媒体列表，支持添加、替换、移除和排序 |

模型声明值的约束，例如秒数须为整数、分辨率的可选值、输入素材类型和列表数量上限。Canvas Service 校验作者
提交的输入键、来源、形状和端口兼容性。必填项可以留空作为草稿；上游仍在生成时，连线可以保存。预检和提交再
解析完整请求，报告缺项或上游未就绪。切换模式及调整失效输入由后端在同一笔事务中处理。模型特有的跨字段约束
继续由模型的请求校验负责。Execution 收到的是解析后的模型请求和具名输入资源。

#### 平铺、折叠和 Canvas 自有控件

NLE 由精确的 `{ package, symbol }` 解析 Inspector 表单。包声明普通字段和折叠组，NLE 按选中对象补上空间、
变速等自有区域。Canvas 沿用这个边界。每个模型符号确定一份输入定义和一份控件描述。平铺与折叠描述都引用同一
份 `recipe.inputs` 中的键。展开和收起设置是会话状态，只改变显示位置。
[NLE 面板结构](nle-studio-inspector.md#面板按选中对象切换) · [NLE 控件与写回](nle-surface.md#field-display-and-writeback)

| 面板位置 | 声明者与行为 |
| --- | --- |
| 表层显示树（`surface`） | 模型包显式声明三段表层结构：`media`（参考素材槽顺序、标签及拖入自动激活字段如 `{ field: "images", activates: { mode: "edit" } }`）、`content`（主内容文本区，单文本隐去外标题，多文本自动具名组合并支持行内附属开关）、`bar`（底栏紧凑参数条，可选 `select` / `segmented` / `toggle` / `number` 控件形态）。 |
| 扩展参数树（`extended`） | 模型包声明收在「更多设置」中的有序分组与单/多列行（`sections[].items`），可选系统提供的标准控件：`switch`、`segmented`、`select`、`number`（支持 `randomizable`）、`slider`、`text`、`multiline`、`color`、`readout`。 |
| Canvas 自有区域 | Canvas 在底栏左侧提供同类模型选择器，用节点配方命令切换模型。卡片顶部标题支持行内重命名。报价、生成和贴靠卡片侧边独立解耦的历史切换走各自的后端操作。 |

`recipe.inputs` 持久化继续保持扁平键值对；呈现协议由模型包在 `./hypit` 中以纯声明式的两棵树（`surface` + `extended`）装配系统提供的有限控件，并配合 Schema 的通用条件规则（`when` / `disabledWhen` / `overrides`）由 `@hypit/canvas` 统一求值与本地化。以下是给 Seedance 与 MiMo Voice Design 的声明示意：

```ts
// Seedance（单文本框 + 底栏胶囊音频开关 + 扩展区真开关与可随机种子）
{
  surface: {
    media: [
      { field: "firstFrame" }, { field: "lastFrame" },
      { field: "referenceImages" }, { field: "referenceVideos" }, { field: "referenceAudios" },
    ],
    content: [{ field: "prompt", control: "textarea", emphasis: "primary" }],
    bar: [
      { field: "mode", control: "select" },
      { field: "aspectRatio", control: "select" },
      { field: "resolution", control: "select" },
      { field: "duration", control: "select" },
      { field: "generateAudio", control: "toggle" },
    ],
  },
  extended: [
    {
      id: "advanced",
      items: [
        { row: [{ field: "webSearch", control: "switch" }, { field: "seed", control: "number", randomizable: true }] },
      ],
    },
  ],
}

// MiMo Voice Design（多具名文本框 + 行内附属开关 + 底栏分段格式选择；text 禁用态由 Schema disabledWhen 声明）
{
  surface: {
    media: [],
    content: [
      { field: "description", control: "textarea", emphasis: "primary" },
      { field: "text", control: "textarea", emphasis: "secondary", toggle: { field: "autoGenerateText" } },
    ],
    bar: [{ field: "format", control: "segmented" }],
  },
  extended: [],
}
```

`extended[].items` 明确列出进入「更多设置」的控件与单/多列行排布。Canvas 按当前配方输入实时求值 `when` 与 `disabledWhen` 过滤可见项，无可见扩展项时自动隐去「更多设置」入口。

图片、视频和音频使用同一份控件协议。媒体类型确定创建类别和输出类型，模型符号声明节点所需的输入及其展示位置。
Canvas 提供有限控件及统一行为，包括单行、多行、下拉、数字、开关、只读值、具名媒体选择和具名媒体列表。Canvas
Service 在装配时校验控件引用的输入键和类型，按当前配方投影可见控件、值、选项、可编辑状态和字段诊断。浏览器按
节点 ID 和输入键提交带修订的 `input.set` 或 `input.clear`，CLI 和 Agent 使用同一命令。下拉和开关在选定时提交
一个值，文字和自由数值可先保留会话草稿，结束编辑后提交。

#### 档位、时长和媒体输入

画幅、分辨率、尺寸和时长的有限档位都使用同一个下拉协议。控件接收模型声明或从有效整数档位生成的选项，每项的值
是带类型的参数值。例如选「5 秒」写入数值 `5`。Seedance 2.5 Flash 可从模型的有效整数秒档位产生时长下拉，
Seedance 2.5 还能在其定义允许时提供「自动」。允许自由数值的模型可以声明数字控件；由输入素材决定的时长可以投影
为只读值。 [Seedance 时长定义](../packages/seedance/src/index.ts#L10)

具名媒体输入和具名媒体列表是另外两种控件。`firstFrame`、`lastFrame` 各绑定一个可替换的图片，
`referenceImages` 绑定一个可添加、移除和重排的图片列表。选素材和拖线都提交同一个输入键的绑定，列表重排一次
保存新的顺序。各槽的媒体类型、是否可用和数量限制由模型定义决定。

#### 多语言

Canvas 自有控件使用 Canvas 的界面文案。模型包为自己的标签和选项提供可读的回退文案，可显式使用共享术语，或按
需要在包的 `./hypit` 提供可选的本地化字典。后端沿用 NLE 的 `ProjectPackageEnvironment.message` 解析包文案，
然后把当前语言下的标签投影给浏览器。常用术语可以共享，模型只补充自己的专有文案。单位格式由控件统一处理，输入键、
选项值和文件内容跨语言保持一致。 [现有包文案解析](../packages/project/src/package-environment.ts#L148)

#### 模型符号与模式

Seedance 2.5 与 Seedance 2.5 Flash 各有一个模型符号。一个符号可以声明枚举输入 `mode`，用它选择同一套
定义中的可用字段与有效约束。Seedance 把模式保存在 `recipe.inputs.mode`，可取 `text`、`frames` 或
`references`，创建目录仍按模型列项。未声明模式的模型直接使用自己的字段集合。
[Seedance 模型变体](../packages/seedance/src/index.ts#L25) · [视频请求的模式定义](../packages/execution/src/model-media.ts#L136)

模型定义声明哪一个输入值会影响其他字段的启用、必填、档位或默认值。Canvas Service 统一解析这些依赖，使用同一
份有效输入定义投影控件、校验写入、报价和生成。比如 Seedance 2.5 Flash 的 `frames` 模式提供首尾帧，并把画幅
选项限定为自适应。切到 `references` 后，Canvas 显示参考素材列表，保留兼容的提示词和参数，在同一事务清理失效的
首帧绑定。用户通过参考图输入明确决定是否复用该素材。拖线建卡时，选中的接法可以在同一次事务填入 `mode` 和
对应输入。两种编辑都使用同一个模型符号，下一次报价和生成按保存后的参数准备请求。

### 创建目录与节点配方

创建目录一级按模型定义声明的主媒体类型 `image`、`video`、`audio` 分组，二级按具体模型名称显示。
一条模型目录项指向一个 `{ package, symbol }`。项目启用 Seedance 2.5 和 Seedance 2.5 Flash 时，两者在「视频」下并列。
它们共享 `@hypit/seedance` 包，各自有独立的符号、参数和 Capability。 [Seedance 包目录](../packages/seedance/src/hypit.ts#L6)

生成节点落盘时同时具备固定的媒体类型和具体模型配方。配方包含已选模型和当前输入。用户可以先建好带模型的卡，
再填写提示词等必填输入。模型自身的参数默认值由它的定义提供。

| 入口 | 从选择到保存 |
| --- | --- |
| 左侧添加或空白处添加 | 打开同一份两级目录，选中二级模型才保存节点。某类只有一个模型时，同样由用户选定。 |
| 拖线到空白处 | 打开同一份目录，按这条线可用的模型和端口筛选。选定模型后，若有多个接法，继续选具体模式和输入。节点、配方和连线一次保存。 |
| CLI、Agent 或项目程序建卡 | 提交包含媒体类型和模型引用的具体配方，由同一个 Canvas Service 校验并保存。 |

Canvas 后端提供创建目录和拖线可用的接法，并在保存时再校验模型的媒体类型及具体端口。浏览器负责展示和收集选择。
创建目录的顺序用于展示。模型切换器复用同一份目录，只打开当前节点所属的媒体类型。

### 同类模型切换

模型切换是对已有节点配方的编辑。Canvas 后端解析目标模型，保留语义和约束都匹配的参数与输入连线。目标模型
无法使用的参数回到它自己的默认值或待填写状态。需要断开的连线在确认切换前明确指出，配方和受影响的连线在同一
事务保存。比如从 Seedance 2.5 切到 2.5 Flash 时，兼容的提示词和首帧可沿用，1080p 参数要重新解析为 Flash
支持的设置。 [两个模型的分辨率约束](../packages/seedance/src/index.ts#L25)

节点 ID、媒体类型、对外输出口、现有运行历史和当前引用随切换保留。已经受理的 Invocation 继续使用提交时的
模型和输入，结果仍可按节点媒体类型选用。切换后，下一次报价和生成使用新配方。换产物类型通过新建对应类型的
节点完成。

### Seedance 的人物素材

Canvas 配方只保存素材引用。人物处理由 HypiHub 侧的端点策略负责，编辑器不询问用户，公共模型输入和报价
也不依赖这个回答。HypiHub Provider 在 Seedance 路由的视觉素材上传请求中采用保守审核选项，由服务执行其所选路由的处理策略。
纯音频引用采用普通上传策略。无法处理的素材由后端返回诊断。

## `.canvas.json` 保存运行历史和当前引用

`invocations[]` 记录属于这个节点的运行地址。`current` 记录节点现在在等哪次运行，或者正在使用哪个文件。

### 视频节点键值树

以 `shot-1` 使用 Seedance 2.5 Flash、从 `image-1` 和 `image-2` 取首帧和尾帧为例。`frames` 模式下首帧必填，
尾帧可选。面板显示两个控件，尾帧留空时文件省略 `lastFrame`。`env-a`、`R1`、`R2` 是示例地址。精确 Reader、
事务和接口类型由 Canvas 包定义。

```text
.canvas.json
├─ nodes[id=shot-1]
│  ├─ id: shot-1
│  ├─ name: 镜头推进
│  ├─ media: video
│  └─ recipe
│     ├─ model
│     │  ├─ package: @hypit/seedance
│     │  └─ symbol: seedance-2.5-flash
│     └─ inputs
│        ├─ mode        { value: frames }
│        ├─ prompt      { value: 镜头缓慢推进 }
│        ├─ duration    { value: 5 }
│        ├─ resolution  { value: 720p }
│        ├─ aspectRatio { value: adaptive }
│        ├─ firstFrame  { from: { node: image-1, output: image } }
│        └─ lastFrame   { from: { node: image-2, output: image } }
├─ layout[shot-1] { x: 480, y: 160, width: 320, height: 180 }
└─ results[shot-1]
   ├─ invocations[]
   │  ├─ { environment: env-a, invocation: R1 }
   │  └─ { environment: env-a, invocation: R2 }
   └─ current
      ├─ kind: resource
      ├─ address { environment: env-a, invocation: R2 }
      ├─ output: video
      └─ resource: video-1
```

生成中 `current` 写为 `kind: invocation`，只带环境和运行地址。清空选择时省略 `current`。节点进度、失败原因、
平铺的产物历史和预览由观察接口返回，报价由 Application 预检返回。`layout` 的宽高是画布卡片的尺寸。

节点的持久历史只存运行地址。地址在提交或显式关联时写入，切换当前选择时继续保留。Execution 按地址提供真实的
运行状态、终态原因和 Publication。任意已关联运行发布的匹配文件都进入节点的平铺历史，和 `current` 指向哪里
无关。`current` 对应的运行必须在 `invocations[]` 中。使用具体文件时，后端校验项目访问、输出类型和具名资源。

`current` 的持久形态只有三种。字段缺省表示还没有当前选择，Invocation 引用表示当前跟随这次运行，文件引用
表示已选用具体文件。运行失败、取消或确认零产物时，继续保存这次 Invocation 引用，原因从 Execution 的终态
读取。这样重开后仍能看到同一次失败，也能查到它的运行记录。卡片临时预览属于会话，用户点「选用」才会把预览的
文件设为当前输出。

### 提交、选用与恢复

1. 生成操作在同一 Canvas 事务里增加运行地址，并把 `current` 切到新 Invocation 地址，再按这个地址提交给
   Execution。两次点击产生两个地址，第二次保存立即成为当前选择。只把已有运行加入历史时，当前选择由
   调用者决定是否更新。
2. Canvas 打开时先核对当前引用，运行观察或定期检查发现变化时继续走同一条路径。若当前仍指向这次运行，且
   已读到可用的 Publication，按其中声明的顺序选第一个匹配文件。在 Canvas 单写入事务中重新比对当前地址，
   再把 `current` 写成完整文件引用。一个文件时直接选它，多个文件时其余项也进入历史。只有引用实际变化才
   写盘，界面在保存成功后结束等待。保存失败时保留运行引用，下一次核对可以继续写回。排队、进度和暂时读取失败
   只更新观察投影。
3. 晚完成的旧运行只更新历史投影。用户手动选用文件也会改写 `current`，先前的完成通知无法覆盖这个选择。
   移动、改名等编辑与新文件写回并行时，只校验该节点仍在、类型匹配且当前引用仍是同一个地址。
4. Application 在浏览器或 CLI 离开后继续持有完成写回所需的项目和文档会话。Application 退出期间，
   Execution 按自己的持久记录继续执行或恢复。重开 Canvas 时，若当前仍指向同一次且产物已经发布，用第 2 步
   补写。只要当前选择和可读取的 Publication 相同，持续打开与关闭后重开最终写入同一个具体文件引用。
   两种情况下历史都来自同一份 `invocations[]` 和 Publication。提交回执丢失时按同一个地址查询。

| 当前引用 | 节点状态 | 下游取值 |
| --- | --- | --- |
| 无当前引用 | 尚未选用输出 | 未就绪 |
| 排队、生成或收集中 | 等待当前运行 | 未就绪 |
| 已发布 1 个或多个文件，正在写回 | 仍在等待选用保存 | 未就绪 |
| 具体文件已经保存且可读取 | 已选用 | 读取这一文件 |
| 运行结束，0 个可用文件 | 显示失败、取消或无可用产物的原因 | 未就绪，直到再次生成或明确改选 |
| 执行环境或文件暂不可读取 | 显示暂不可用，保留引用 | 未就绪，恢复后仍解析同一个地址 |

Execution 区分可恢复的交付等待和确认没有可用文件的终态。如果在 Canvas 已保存地址、Execution 尚未受理的
间隙关闭，重开时查不到运行就显示「提交未确认」，由调用者明确决定是否重新生成。一次新提交若明确被拒且
没有创建运行，Canvas 移除这次保留的地址。当前仍指向它时清空当前选择并报告原因。

当 A 连到 B，A 一开始生成，B 的报价和提交就都返回「上游 A 的当前运行尚未交付」。之前选过的文件仍能在历史中
选择。A 连续生成两次，两个运行都能观察，B 只等 A 当前选中的第二个运行。A 改回具体历史文件后，B 可以使用这个
明确的值。已被接受的 B 运行继续使用提交时冻结的输入。

## 结果历史按文件返回

Canvas Service 像 Media Service 一样提供文件级列表。它从 `invocations[]` 读取 Publication，将匹配的文件按
完整地址去重后平铺。文件按发布时间倒序排列，同一次发布内保留资源顺序。每项提供精确地址、媒体类型、选用状态
和预览信息。用户从列表选用文件时，Canvas 将其完整地址保存为 `current`。运行进度和零产物诊断通过运行观察提供。
Application 提供预览访问。CLI、Agent 和 Studio 使用同一投影。Canvas 后端观察活跃运行并发布更新，打开历史时按需
生成文件列表。 [Media 资产列表](../packages/media-asset/src/service/types.ts#L19)

## 报价和提交由 Application 后端提供

Application 暴露统一的生成预检。Canvas 解析模型、默认参数、字面值和连线当前选中的精确资源，生成一份可执行
请求；Execution 和 Provider 根据所选账户和路由补充计量、调用 HypiHub 报价，并返回后端能否提交及原因。报价
使用素材元数据，无需上传素材或创建任务。Project Media 和 Publication 提供相同的计量事实。例如参考视频时长
从已解析的素材元数据读取；缺失时由后端按精确资源补读，仍取不到便返回缺项。 [现有计量入口](../packages/provider-hypihub/src/pricing.ts#L44)

| 预检结果 | 后端保证 |
| --- | --- |
| 当前输入未就绪 | 返回节点和输入级原因。上游运行未交付时，不发起报价或生成。 |
| 可生成，已有估价 | 返回金额、计价单位和对应的请求、执行目标。 |
| 可生成，暂无估价 | 返回原因及后端允许提交的决定。界面按这个结果明确表示无估价。 |
| 不可生成 | 返回能力、账户或路由诊断。界面和脚本使用同一决定。 |

报价与提交共用准备逻辑。提交进入 Canvas 写入队列后，复核解析后的配方、上游具体文件和执行目标仍与预检一致，
再保存新运行订阅。A 一切到新 Invocation，B 之前的报价立即失效；客户端即使拿旧报价直接提交，后端也会拒绝。
移动节点或同一节点追加自己的运行记录不改变已解析的生成输入。同配方连续点两次可以各自提交，每次使用独立地址。
预计费用和最终结算采用服务返回的数据，候选数量以 Execution 实际发布的文件为准。

## 落地与验收

在现有发行单元内完成。先改 Canvas 的引用、写回和就绪校验，并同步其 CLI、HTTP 和 Studio 消费者；再把运行观察、
平铺历史和报价投影接到相同的后端操作；最后收敛模型包的编辑器描述与 Provider 特有字段。每批涉及持久化或公开
契约的变动同步更新相应 Reader、调用端和工作文档。

走一遍实际的 A → B 操作，确认旧报价失效、连点两次时两条记录均可观察、旧运行晚完成只进入历史、当前运行
落盘后 B 恢复可用。对同一已受理的运行，验证持续打开与关闭后重开选用同一个具体文件；关闭期间若用户另行
改选，重开后保留改选。再用 CLI 独立提交一次，验证选用具体文件时原子关联其所属运行，该运行发布的其他匹配文件
也进入平铺历史。覆盖未确认、确认零产物、单文件和多文件，通过类型检查、构建和这些实际操作验证实现。

从左侧、空白处和拖线三处打开创建目录，核对同一个模型生成相同类型和配方的卡片。用 Seedance 2.5 与 2.5 Flash
核对并列显示、同类切换后的输入处理、既有输出和历史。重复核对只启用一个模型的项目，确认仍在选定模型后建卡。

用同一模型分别通过面板、拖线和 CLI 修改输入，核对落盘绑定一致。切换首帧与参考素材模式后检查控件和绑定随同
一笔事务更新，并核对非法键、错误媒体类型和未就绪上游都由后端报告到对应输入。

检查 Seedance 时长使用数字档位下拉并写回数值；平铺和折叠状态只改变展示；切换语言时同一配方仍能按原字段和
选项值编辑。用一个缺少该语言翻译的模型检查文案回退。
