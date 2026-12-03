# NLE Studio 后端 API

> 本文记录联调时可调用的接口。请求和回执字段以
> [Studio 协议](../packages/nle-studio/src/protocol.ts)、
> [Editing Surface 命令](../packages/nle/src/surface/types.ts)和
> [Node HTTP 适配器](../packages/nle-studio/src/node-adapter.ts)为准。

## 左上角素材区

素材区默认打开「导入」，在同一个列表展示项目已接受的图片、视频和音频。这个列表读的是
**ProjectHost 持有的 Project Media Service**。该 Service 根据项目 `media/` 下的
`*.media.json` 重建 Catalog。同一 ProjectHost 下的 NLE 和 Canvas 等产品共享这份 Catalog。
Studio Session 调用 `project.media.observe()`，把 Catalog 投影成卡片所需的字段，并通过 Project Resource
Gateway 取得会话内可用的资源地址。素材 ID 是项目相对的 manifest 路径，例如
`media/aroll-alice/aroll-alice.media.json`。卡片名称使用 `media.displayName`，缺省时取清单文件的主名，
并显示主媒体文件的扩展名。
同一素材可以在多个 NLE 文档中被引用，每次放到时间线都会创建自己的 Item。
[Project Media Service](media.md#project-media-service) · [Studio Media 投影](../packages/nle-studio/src/host.ts)

左侧分类栏使用固定宽度。素材面板右侧顶部放导入、搜索、视图、排序和筛选。桌面窗口中，素材面板最窄 328 px，
默认 416 px，宽窗口里可拉到 704 px。素材和预设的网格卡片宽度均为 136 px，按可用空间增减列。素材列表预览横向占满内容区，
高度固定。视图、排序和筛选始终独立显示在搜索框右侧。空搜索框的「搜索文件名」随可用宽度从右侧截断并显示省略号。
「全部」指向素材库根目录。素材区可进入子目录、拖动素材卡片修改归属。
右键素材或文件夹可重命名、删除，右键内容区空白处可在当前文件夹新建文件夹。
项目应用在删除素材前检查已保存的 SVML 和画布，以及当前 NLE 会话中的时间线快照。

文件夹与素材共同参与排序。按导入时间排序使用素材的 `adoptedAt` 和文件夹的 `createdAt`，按名称排序
使用各自的显示名称。按时长排序时，无时长的项排在计时素材之后。同一时间或时长的项按名称排列。

卡片右上角以文字显示素材时长，长文件名在中间省略。左上角的「已添加」取自 `project.usedMedia`，表示这个 NLE 文档
已有引用，包括嵌套 Composition 里的素材放置和组件的素材绑定。编辑或撤销后，Studio 随 Project 投影更新标记。

以下 `api/…` 路径都相对于当前 Studio 会话 URL。第一次打开和重连读 `open`。Media Catalog
产生新 generation 后，Session 在事件流发 `media.catalog`，浏览器据此重读 `media` 等失效投影。
Project Media 采用成功会主动刷新 Catalog。直接改 `media/` 时需要显式刷新 Project Media Service
或重开 ProjectHost。Studio 的 `media` 观察读取当前 Catalog。
整理文件夹只发布 `media.library` 事件，使 `media-library` 观察失效。
[Project Media Service 实现](../packages/media-asset/src/service/service.ts)

| 用户动作 | 当前接口 | 当前行为 |
| --- | --- | --- |
| 打开素材区、刷新列表 | `POST api/observe`，`{ "kind": "open" }` 或 `{ "kind": "media" }`；`GET api/events` | 返回 `generation`、`derivedViews` 和 `entries`。每条包含 ID、名称、媒体类别和可用状态。成功读取 manifest 时携带导入时间 `adoptedAt`，其他字段包括 MIME、画面类型、素材时长 `duration`、按编辑帧率折算的 `durationFrames`、资源 URL 和诊断。 |
| 搜索素材 | 浏览器过滤 `media.entries` | 在「导入」集合里按卡片显示名称搜索，包含媒体文件扩展名。 |
| 切换视图、排序或筛选 | 浏览器浏览状态 | 网格和列表共享当前素材范围。默认按导入时间从旧到新，也可按名称和时长排序。排序菜单保持打开并按所选字段更新方向选项。支持图片、视频、音频筛选。`pictureKind` 为 `constant` 表示图片，为 `signal` 表示视频，纯音频从 `kind: "audio"` 识别。类型筛选只保留含匹配素材的文件夹，包含后代目录。 |
| 浏览素材文件夹 | `POST api/observe`，`{ "kind": "media-library" }`；`open.mediaLibrary` | 返回 `media/library.json` 的目录树和修订。未分组的素材显示在根，子目录可含素材和子目录。 |
| 框选素材和文件夹 | 浏览器选择状态 | 从内容区空白处拖动，与框相交的卡片被选中。贴边拖动时滚动，按 `⌘` / `Ctrl` 可追加，按 `Esc` 恢复框选前的选择。源素材预览单独维护。 |
| 整理素材库 | `POST api/media/library` | 传 `expectedRevision` 和 `folder.create`、`folder.rename`、`folder.move`、`folder.remove` 或 `asset.move`。目标为 `null` 时指向根。删除文件夹把直接内容移到上一级，子文件夹名称发生冲突时拒绝整次编辑。 |
| 重命名或删除素材 | `POST api/media/asset` | 传 `expectedGeneration`、素材引用和 `asset.rename` 或 `asset.remove`。重命名保存显示名。删除在通过引用检查后移除素材清单及其目录归属，保留媒体文件和附件。 |
| 素材卡片与列表预览 | `GET api/resources/:token`；列表画面和音频提交 `media.source-preview` | 接近视口时取样。网格用居中缩略图，列表用 50 px 高的全宽预览带。视频按整段源时间选帧，静态图复用同一张图。两者都等比铺满固定 3:4 的竖格并居中裁切。预览带绘制完成前在同一位置显示素材图标。音频按整段源时间选择分辨率，网格与列表使用同一个 Media 缓存并按实际宽度重画。 |
| 点选素材并预览 | `GET` 或 `HEAD api/resources/:token`，支持单段字节 Range；音频复用 `media.source-preview` 的波形数据 | 节目和素材共用播放器。图片完整居中，底栏置灰。音频和视频共用进度条，音频也能在波形上定位。素材时长以 Media 为准，显示到百分之一秒。打开文件夹、选中时间线片段或按 Esc 回到节目。 |
| 导入文件 | `POST api/media/import?name=…`，可带 `folder`，请求体为单个文件的原始字节 | Project Media 采用并写入项目 `media/`，按当前文件夹记录归属。回执的 `result.media` 给出素材 ID。浏览器逐个提交选中的文件。 |
| 系统文件拖入时间线 | 导入后调用 `POST api/operate` 的 `media.place-on-new-tracks` | 提交松手时的 Composition、工程修订、播放头帧和有序素材 ID 列表。新轨放在时间线最上方，混合拖入时画面轨紧接在音频轨上方。同类素材依次接排。这是一笔可撤销的 NLE 编辑，素材入库独立生效。 |
| 双击卡片、点加号 | `POST api/operate`，`media.place-on-new-tracks` | 用当前 Composition、工程修订、播放头帧和卡片的素材 ID，在时间线最上方新建对应轨道。 |
| 素材拖入时间线 | `POST api/observe` 的 `media-drop`，`POST api/operate` 的 `media.drop` | 预览和提交向同一规划器传素材、工程修订、时间和目标轨或轨间空位。预览返回片段时长、源时间和切点插入将后移的片段。 |
| 请求素材派生视图 | `POST api/actions`，`media.source-preview`、`media.thumbnail`、`media.storyboard`、`media.waveform`、`media.audio-preview` | 按素材 ID 和 `expectedMediaGeneration` 请求，取样使用 Media 时间。源预览按画面采样时刻和可选密度，或按波形层级和块编号取样，完成后经资源 URL 取结果。时间线根据 Item 的源时间映射请求同一套数据。 |

导入和放入时间线是两次独立操作。导入改变 Project Media，放置改变当前 NLE 文档。
素材第一次进入时间线后显示浮动片段。素材拖入和已有 Item 移动共用时间、轨道和轨间空位的寻址，松手时提交当前落点。
`timeline-drop` 观察用于已经在时间线上的 Item。
[素材区](../packages/nle-studio/src/browser/StudioBin.tsx) ·
[卡片预览](../packages/nle-studio/src/browser/MediaThumbnail.tsx) ·
[Studio 放置入口](../packages/nle-studio/src/browser/Studio.tsx)

左上角的组件、文本、字幕、贴纸、形状、样式、动画、转场、滤镜、调节和特效从 `{ "kind": "catalog" }` 读取
当前 Project 选择的 package offerings。投影统一返回 `catalog.entries`，每个条目的 `category` 指定页签，
`kind` 指定放置动作。条目用 `package` + `offering` 寻址，放置时调用
`component.materialize`、`adjust.materialize`、`process.materialize` 或 `transition.materialize`。
投影只在条目的小类 ID 属于当前页签时返回 `subcategory`。未识别的小类保留在「全部」，
并在 `catalog.diagnostics` 中以 `kind: "subcategory"` 返回原始 ID、页签、包与 offering。
Studio 顶栏可选择简体中文或 English。调用方也可用页面查询参数 `?lang=en-GB` 指定打开时的语言。
切换语言时，Studio 通过 `POST api/observe?locale=en-GB` 重新读取相关包文案。
条目可声明包内相对路径 `preview.poster` 和可选的 `preview.motion`。封面支持 WebP、PNG 和 JPEG，
动效支持 WebM 和 MP4。投影把可用资源转成 Session 的 `api/resources/` 地址。资源缺失或格式不支持时，
`catalog.diagnostics` 以 `kind: "preview"` 返回包、条目、资源类型与具体原因。放置仍使用条目原有配方。
Component 和 Adjust 条目的 `role` 指定目标轨道，独立 Process 条目用 `medium` 指定所需信号。包声明独立
Process 时必须选定 `style`、`animation` 或 `effect` 分类。同一包可提供多个 offerings，每项可带自己的
初始参数和默认值，也可让多条配方指向同一算子。包在 `hypitPackage.catalog` 声明条目，Project 清单按 ID 选择。
Adjust offering 可用 `onItem` 声明同一条目拖到片段时采用的 Process recipe，
其信号、算子、参数与时间均由配方给出。
组件和 Adjust 卡片拖入时间线时，`component.materialize` 与 `adjust.materialize` 接收
`at` 和与素材放置相同的 `target`。`{ "track": "…" }` 指定兼容轨道的空位，
`{ "gap": true, "before": "…" }` 指定显示顺序中紧邻该轨上方的轨间空位。省略 `before` 指向最下方。
轨间放置在同一笔编辑中创建轨道和片段。点卡片或加号时省略整个 `target`，使用播放头和各自的自动选轨规则。
`process.materialize` 接受非空且无重复的 `items` 数组。拖放传入松手时命中的单个兼容片段，
点加号传入选中的兼容片段。两种操作都由包配方确定 Process 的控制时间。所有目标验证通过后一次写入，
产生一条撤销记录。可选 `before` 只用于单个目标。
[Studio catalog](nle-studio.md#catalog-and-property-panel)

## 其余现有接口

查看选中对象、SVML 字段与面板的对应关系，见 [属性面板设计](nle-studio-inspector.md)。

### 会话、读取和订阅

| 入口 | 分类 | 现有能力 |
| --- | --- | --- |
| `POST /api/application/projects`、`POST /api/application/sessions` | ApplicationHost 生命周期 | 用项目目录打开 ProjectHost，再用项目句柄、产品 ID `hypit.nle-studio` 和文档路径启动 Studio。 |
| `POST api/observe` | Session、文档和界面投影 | `open`、`project`、`status`、`timeline`、`canvas`、`clipboard`。这里的 `canvas` 是 NLE 监视器的空间布局投影。 |
| `POST api/observe` | 时间线范围 | `timeline.scene.programmeEndFrame` 是播放结束边界，最后一帧索引比它小一。 `timeline.scene.editEndFrame` 是最晚的作者片段末端，可以是分数帧。 |
| `POST api/observe` | Inspector | `inspector` 和 `component-inputs` 以 Item 寻址，`transition-inspector` 以 Transition 寻址。 |
| `POST api/observe` | 策略、目录与能力 | `timeline-drop`、`media-drop`、`timeline-cuts`、`timeline-speed`、`composition-actions`、`relation-sources`、`media`、`catalog`、`preview`、`delivery`、`action`。 |
| `GET api/events` | SSE | 发送 Project、Studio 会话、Project Media 的投影失效及 Action 进度。调用方按 `invalidated` 重读对应投影。 |
| `api/resources/:token`（`GET`、`HEAD`） | 字节资源 | 提供素材、包卡片封面和动效，以及 Action 结果。地址由 Session 投影或回执给出。 |

应用级会话和项目 lease 的完整入口见 [Host 后端 API](host-backend-api.md)。

### 编辑和持久化

`POST api/command` 接受 `{ command }`。`POST api/operate` 直接接受带 `kind` 的操作体。
编辑用 `expectedProjectRevision` 校验文档版本，用当前 Composition 和会话轨锁校验编辑目标。
回执给出 `status`、`changed`、`invalidated` 和可选 `result`。过期修订返回 HTTP 409。

字体选择器通过 `POST api/fonts/catalog` 提交 `{ sources }`，读取项目文件、已安装 Fontsource 和本机字体，
同时检查已有字体栈的引用。`POST api/fonts/import?name=...` 接收一个最大 32 MiB 的字体文件并复制到项目。
采用字体时，`inspector.edit` 将完整的有序字体引用数组写给 `font-stack` 字段。

| 入口 | 分类 | 现有操作 |
| --- | --- | --- |
| `command` | Owner 事务与历史 | `project.transact` 编辑 Composition、Track、Item、Group、Process、Transition、Matte 等。 撤销与重做使用 `project.undo` 和 `project.redo`。 |
| `command` | 预览区与 Inspector | `spatial.edit`、`inspector.edit`、`inspector.invoke`、`inspector.list`、`inspector.curve`、`inspector.wheel`、`transition-inspector.edit`。空间操作 `frame.rotate` 接收绝对角度 `rotationDegrees`，写入 Item 的布局。`crop.set` 写入当前 Item 的源画面裁剪比例，传 `null` 恢复完整源画面。 |
| `operate` | 时间线 | `timeline.drop`、`timeline.track-reorder`、`timeline.trim`、`timeline.slip`、`timeline.retime`、`timeline.speed-curve`、`timeline.roll`、`timeline.ripple-trim`、`timeline.split`、`timeline.remove`、`timeline.ripple-remove`、`timeline.close-gap`、`media.freeze`。 |
| `operate` | 放置与媒体绑定 | `media.materialize`、`media.drop`、`media.place-on-new-tracks`、`component.materialize`、`component-media.bind`、`component-media.unbind`、`audio.detach`。 |
| `operate` | 效果与转场 | `adjust.materialize`、`process.materialize`、`process.enable`、`process.move`、`process.remove`、`process.timing`、`transition.materialize`、`transition.replace`、`transition.resize`、`transition.remove`。 |
| `operate` | 遮罩 | `matte.bind`、`matte.remove`。 |
| `operate` | 会话轨道设置 | `track-lock.set` 设置当前 Studio 会话的轨道锁。`track-layout-link.set` 接收 `track` 和 `linked`，切换当前会话的空间联动。 |
| `operate` | 剪贴板 | `clipboard.copy`、`clipboard.cut`、`clipboard.paste`。 |
| `operate` | Composition 放置、复制和导航 | `composition.materialize`、`composition.compound`、`composition.duplicate`、`composition.make-unique`、`composition.explode`、`composition.enter`、`composition.select`、`composition.return`。 |
| `POST api/save`、`POST api/reload` | 持久化 | 写入或重读当前 SVML 文档。遇到磁盘写入冲突，用户可在确认后使用文件版本。 |

`project.transact` 中的 `group.link` 接受 Composition 与包含 ID、完整 Item 集合的 `group`。涉及已有组时必须包含该组的全部成员。
`group.unlink` 接受 Composition、组 ID 和要退出的成员。组内剩余成员不足两个时，这笔事务删除该组。

`spatial.edit` 的 `frame.transform` 接收 `from`、`to` 画框和归一化的 `anchor`。启用轨道空间联动时，
预览手势将相对变换写入同轨拥有画面布局的片段。属性栏编辑为片段赋予指定字段值。裁剪仍按片段操作。

`inspector.list` 以 `item`、`section` 和 `collection` 寻址可重复折叠组。它接收 `append`、`remove` 或
`move`。删除和换序提供稳定行 ID，换序的 `before` 指向放置后的下一项，传 `null` 移到末尾。

`inspector.curve` 以 `item`、`section` 和 `curve` 寻址。它接收 `insert`、`move`、`remove` 或
`reset` 编辑。新增点携带稳定的 `point` ID。拖点提交归一化的输入坐标与当前曲线范围内的输出值，
包验证当前通道和控制点，Host 一次写回。

`inspector.wheel` 以 `item` 和 `section` 寻址。编辑可设置整组强度，或按分区设置偏色坐标、明度，
也可重置单个分区。色偏的两个坐标在同一事务内写回。

`spatial.edit` 的 `frame.resize` 接收正宽高的 `frame`。跨过固定边时，Studio 同时提交
`orientation: { rotationDegrees, mirrored }`。尺寸和手性由同一个 Layout 所有者在一笔事务写入。

`media.freeze` 接收 `item`、`at` 和可选的 `durationFrames`。`at` 同时是采样与插入位置。
目标须为画面轨上已启用、可正向采样的视频素材，且未参加联动、未充当遮罩源、没有启用的画面 Process。
操作在原轨插入仅画面的 `media-frame`。
若目标是被遮罩者，其分割片段和定格段继续引用原位的遮罩源。同轨后续片段沿联动、转场和各自的遮罩关系一起移动。
最终状态须满足轨道、布局和遮罩覆盖约束，分割、位移和插入同一笔提交。

`timeline.trim` 接收 `items`、`edge` 和 `at`。同一事务校验并裁剪这些 Item 的指定边，向外裁剪的上限由素材和同轨邻居共同决定。

`timeline.retime` 接收 `item` 和有理 `rate`。保留源区间与片段左边缘，新时长为源跨度除以倍率绝对值。
片段的时长和映射一次提交，最终状态须满足轨道窗口、转场、遮罩和布局关系。

`timeline.speed-curve` 接收 `item` 和按源时间递增的 `points`，每个点包含精确的 `source` 和正有理
`rate`。首尾必须等于当前的源区间边界。适用于带连续正向映射的定时 Media 或复合片段。Timeline 的 `speedCurves`
从现行映射投影可编辑控制点，以及每个点对应的 `itemTime`。曲线和时长一起提交。

`timeline-speed` Observation 接受 `edit`，其值是完整的恒定变速或曲线变速操作。它使用同一规划器校验当前
修订、轨道锁、素材可读范围和片段关系，返回操作后的精确时长或具体的冲突信息。

`timeline.roll` 接收 `left`、`right` 和 `at`，同一事务改动两个 Item 的公共切点，保留外侧边界和转场时长。`timeline.rollRanges` 投影视图按转场 ID 给出合法的精确时间上下限。

`composition-actions` 接收 `selection: { composition, expectedProjectRevision, items }`，按当前选区报告创建复合片段、独立化和拆解的可用性。创建和拆解共用父时间线的放置规则，保留画面顺序和音频调节范围。`composition.make-unique` 原地重绑指定 Item。`composition.enter` 用外层 Item 的源时间映射定位内部播放头，返回时恢复父播放头。

`timeline-cuts` 观察接受 `cut: { composition, expectedProjectRevision, items, at }`，返回播放头实际穿过的 `items` 和整批的 `split`、`trimStart`、`trimEnd` 可用性。单选媒体画面时，还返回默认时长的 `freeze` 可用性和阻挡原因。普通裁剪保留联动组，分割把左右两段留在原组，并把转场保留给拥有切点的那一段。批量裁剪按最终状态校验关系。

`transition.materialize` 接收相接的两个 Item，或接收 `track` 和 `at`。默认时长服从切点两侧和相邻转场的可用范围。
`transition.resize` 通过精确时间 `duration` 写入转场时长，`transition.replace` 选择效果，`transition.remove` 删除关系。合成窗口以两个 Item 的公共切点为中心。
时间线的 `transitionDurationRanges` 按转场 ID 投影时长的精确时间上下限，两侧把手提交 `transition.resize`。
右栏通过 `transition-inspector` 读取转场的参数表单，通过 `transition-inspector.edit` 提交字段编辑。

`GET api/programme/{generation}/transition-pictures.json` 按转场返回两端的 `movingFrames` 和可选的
`roll` 区间，单位为编辑帧。前者表示切点外可继续读取运动画面的长度，后者表示当前源映射可实时计算补帧的切点偏移范围。
读数来自该 Programme 的同一份画面编译。

`relation-sources` 接收 `item`、`relation`（`matte`）、`composition` 和 `expectedProjectRevision`。
客户端发起选源时读取候选 ID，结果为空时读取原因。遮罩候选是通过关系及轨锁校验的画面 Present。
`matte.bind` 接收 `content` 和 `source`，建立该内容的遮罩关系。`matte.remove` 接收 `matte` 关系 ID。
两种操作都保留两端的轨道和时间窗口。

`project.transact` 中的 `composition.move` 以 `id` 指定时间线，可选 `before` 指定紧随其后的时间线。省略
`before` 时移到最后。位置保存为 SVML 中的 Composition 声明顺序。主时间线、当前打开的时间线和嵌套引用均按 ID 选择。

`project.transact` 中的 `track.update` 可分别写入 `pictureEnabled` 和 `audioEnabled`。画面开关影响叠画、
滤镜和遮罩贡献。声音开关影响该轨参与混音的音频，包括画面片段自带的声音。轨道锁由 `track-lock.set` 更新会话。

`audio.detach` 默认在原画面轨正下方新建一条音轨，并在原起点放置独立音频 Item。调用方可用 `track`
显式指定目标音轨。响应返回音频 Item 和目标 Track 的 ID。

### 评论

`GET api/feedback?composition=<id>` 读取当前打开的 SVML 文档和 Composition 的评论。
`POST` 同一路径提交 Feedback 的 `add`、`update` 或 `remove`。服务端以会话中的文档与当前 Composition 为准，
修改和删除校验此前读到的评论，冲突返回 HTTP 409。成功回传当前评论列表，写入项目的
`feedback/project.feedback.json`。[Feedback 归属](feedback.md)

### Seek、播放、派生视图、交付

Studio 的 MP4 导出将用户选择的项目相对路径写入 `delivery.destination`，并在 `profile.picture` 传递输出尺寸、
有理帧率和质量。默认目标为 `exports/<项目名>.mp4`。成功后可以用结果的会话资源 URL 下载一份副本。
草稿、标准和高分别倾向于较小文件、平衡压缩和保留更多细节。见 [本机编码档位](html-video-delivery.md#project-service-与-action)。
用 `delivery` 观察读取运行时可用性及默认项。Action 请求可在顶层指定 `renderer`。
导出弹窗展示 `delivery` Action 的当前阶段。画面阶段按 `completedFrames` 和 `totalFrames` 显示帧数及进度条，
截图回退时显示重试状态。准备、等待音频、封装和完成分别显示状态文字。
完成结果的 `execution` 报告运行时、取帧方式和编码器，Electron 回退时还报告原因。

| 入口 | 现有能力 |
| --- | --- |
| `GET api/programme/:generation/index.html?frame=...` | 取得目标帧所在窗口的可复用预览页。浏览器仍发送节目帧号，页面在暂停定位绘制后回报。资源从会话的 `api/programme-assets/:key` 和同 generation 的 `windows/:window/source/:id/:frame.png` 读取；源请求中的帧号为窗口局部下标。 |
| `GET api/programme/:generation/update.json?base=...&revision=...&window=...&frame=...` | 基于页面实际已安装的 generation、窗口和运行时 revision，为目标节目帧生成结构化更新。内容修订与窗口切换共用此入口。节点、样式和 RGB 处理阶段发送差量。 |
| `GET api/programme/:generation/prepare-window?frame=...` | 有界预取指定节目帧所在窗口；不改变已安装状态。 |
| `POST api/programme/:generation/installed?window=:key` | 运行页确认已安装的具体采样窗口并转移资源 lease；画面呈现仍独立确认。 |
| `GET api/programme-assets/:key` | 读取当前仍被节目持有的版本化资源。 |
| `GET api/programme/:generation/windows/:window/frame/:frame.png` | 按窗口局部帧下标读取本机执行器合成的精确画面。预览页在浏览器无法完成 Alpha 合成时使用。监视器跨 generation 和窗口复用捕获页面及有界源帧缓存；关闭监视器时释放。 |
| `GET api/programme/:generation/audio/:frame.wav` | 读取从指定编辑帧开始的短 PCM 混音缓冲，无音轨时返回 `204`。Studio 按音频时钟连续排程并更新节目播放位置。 |
| `POST api/programme/:generation/activate` | 确认显示新一代画面，Session 据此回收旧版本。 |
| `POST api/actions` | 开始 `frame-preview`、`playback-preview`、`programme-waveform`、`picture.source-preview`、`audio.source-preview`、`delivery` 或上文的 Media 派生 Action。画面截帧使用时间线投影中的 `target`、`version` 和 1–24 个时间点，可选 `samplesPerSecond`（2、4、8、16、32、64，默认 2），返回固定采样区间、代表帧和源画幅。子 Composition 使用自己的时间轴，组件使用其所在 Composition 的时间轴。子 Composition 的音频预览使用 `target`、`version`、`samplesPerPeak` 和 1–64 个 `blocks` 索引，返回子 Composition 时钟上的混音峰值块资源。 |
| `GET api/actions/:handle`、`DELETE api/actions/:handle` | 查询 Action 状态、取消 Action。完成状态附会话内结果资源 URL。 |

联调时可以直接从已打开的会话地址读素材投影。

```sh
curl -sS -H 'Content-Type: application/json' -d '{"kind":"media"}' "${NLE_SESSION_URL%/}/api/observe"
```

## 会话草稿与保存

`POST api/draft` 使用 [NLE 草稿类型](../packages/nle/src/surface/draft-types.ts)：

| kind | 请求 | 行为 |
| --- | --- | --- |
| `begin` | `id`, `expectedProjectRevision` | 固定当前修订与编辑上下文，创建后端候选会话。 |
| `replace` | `id`, `sequence`, `edits` | 从固定基线重新规划完整编辑意图，只影响候选预览。 |
| `commit` | `id`, `sequence`, `edits`, `operationId` | 接受最终意图，提交一个事务与一个撤销步骤。 |
| `cancel` | `id` | 丢弃候选，恢复已接受文档的预览。 |

`edits` 复用 Editing Surface 的语义编辑类型，不携带逐项 revision；撤销与重做仍是文档命令。
乱序、同一序号不同内容、基线冲突和编辑上下文变化都会拒绝。最近 64 个提交回执支持同一
`operationId` 与原始内容重试。回执过期后仍不能重新提交已关闭的草稿。
响应携带候选标识、当前 `preview`，提交响应另带 `receipt`。Programme 的 `contentRevision` 单调递增，
`draft` 标明候选来源；普通文档观察、导出与显式成片预览 Action 始终读取已接受状态。

后端按共享文档合并自动保存；提交回执不等待文件写入。`status.persistence` 表示
`pending`、`saving`、`idle`、`error` 或手动保存策略 `manual`。错误包含消息及是否为外部文件冲突。
`POST api/save` 刷新待保存内容，也用于显式重试；`POST api/reload` 接受磁盘版本并清空撤销历史。
保存只确认实际写入的快照，写入期间新增的编辑继续保持 dirty。草稿不写入 SVML；当前没有进程崩溃恢复日志。


时间线编辑以 `ExactTemporalValue` 传递绝对位置 `at` 和移动量 `delta`。它们由 `ticks` 与
`timeBase` 表示，不受编辑帧网格限制。`timeline.drop`、`timeline.slip` 接收 `delta`；
trim、split、roll、素材放置和粘贴接收 `at`。Timeline Item 投影包含原始 `start`、`end`，
供吸附直接使用。trim/roll 范围的 `minimum`、`maximum` 同样是精确时间。
预览 Action 的 `atFrame`、`durationFrames` 仍然寻址离散输出帧。默认素材长度与参数面板中的
帧数输入是显式帧数，不决定拖动的编辑精度。
