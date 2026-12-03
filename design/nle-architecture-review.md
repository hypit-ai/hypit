# NLE 与 SVML 架构全量审计

> 状态：基于当前工作树实现（含缓存、增量 lowering、session draft 与 `PictureSpace` 空间执行优化）的顶层架构审查记录。本文记录已核实的问题、结构性设计缺陷、表达能力边界与硬编码清单，作为后续演进与重构的输入，不替代各 Owner 权威设计文档。

## 1. 顶层结构张力

Hypit 的宪法边界（Owner 归属、SVML 窄腰、不可变快照与事务谱系、有界执行窗口）在概念层保持了高度一致，但随着缓存优化、增量草稿和空间处理链落地，当前架构在四个层面出现了明显的结构性张力：

1. **「浏览器 DOM + 实验性 HTML-in-Canvas 作为唯一合成平面」的底层押注过重**
   最终呈现强制绑定 Blink 实验特性 `CanvasDrawElement`（`requestPaint` + `drawElementImage`），既打断了标准 Chromium 路径并迫使常规浏览器落入服务端逐帧 PNG 退化路径，又把帧延迟锁定在多层 `requestPaint`/`requestAnimationFrame` 屏障上，同时缺乏可编程 GPU Shader 管线。
2. **「服务端唯一真相 + 增量草稿」与「实时交互预览」之间的延迟与状态机错配**
   后端已实现变更谱系、增量 lowering 与结构化 Program 差量，但 Studio 传输层与浏览器驱动层将单次交互放大为多轮 HTTP 往返、SSE 回声风暴与绘制屏障，并在快速拖动和跨 2 秒窗口时反复触发整页重载或 `<video>` 解码器重建。
3. **「Closed SVML Structure + Open Package JSON」的窄腰模型开始触及表达上限**
   混合模式、音频转场与路由、通用遮罩、跨对象参数共享、统一关键帧/时间化参数契约、复合片段参数化及 Operator 外部资源追踪，在当前“固定结构 + 不透明 JSON”模型下难以优雅表达，甚至已在示例工程中催生拆轨、手工关键帧和隐藏路径等变通写法。
4. **「去中心化包扩展」原则在 Surface 与 Studio 层出现回流**
   核心包 `@hypit/nle/surface` 与 `@hypit/nle-studio` 开始特判具体业务包符号，并将调色与字幕的领域专有控件及轨道角色判断写死在核心契约与界面中；与此同时，内置包已实现的高级能力却未通过通用契约暴露给用户。

---

## 2. 缓存优化与 Process 空间执行的已知问题

### 2.1 正确性与必现故障（P0）

| 编号 | 问题 | 位置 | 影响 |
| --- | --- | --- | --- |
| P0-1 | **`html-chromium-local` 缺少 `CanvasDrawElement` 开关，被 `publishFrame()` 打断** | [`packages/html-program/src/picture-runtime.ts`](../packages/html-program/src/picture-runtime.ts)、[`packages/html-chromium-local/src/page.ts`](../packages/html-chromium-local/src/page.ts)、[`packages/html-video-local/src/index.ts`](../packages/html-video-local/src/index.ts) | `publishFrame()` 无条件要求 `requestPaint`/`drawElementImage`；Electron 启用了 `CanvasDrawElement`，但 Chromium 启动参数未传入 `--enable-blink-features=CanvasDrawElement`，而本地交付默认优先选 Chromium。 |
| P0-2 | **增量平移（`remap` fast-path）未同步更新 `data-hypit-geometry`** | [`packages/nle-delivery/src/compiler/compile-picture.ts`](../packages/nle-delivery/src/compiler/compile-picture.ts)、[`packages/html-program/src/picture-runtime.ts`](../packages/html-program/src/picture-runtime.ts) | `shape()` 放行纯 `(tx, ty)` 平移走 `refreshPicture()`，但仅替换内层 `${elementId}:transform`，未更新外层节点携带 `(tx, ty)` 的 `geometry.matrix`；上游 `rgb-transfer`/`alpha-mask`/`alpha-mix` 仍按旧位置分配 `<canvas>`，导致拖动后画面被裁切。 |
| P0-3 | **透明捕获（`alpha: "straight"`）被 `publishFrame()` 与编码器覆盖** | [`packages/html-program/src/picture-runtime.ts`](../packages/html-program/src/picture-runtime.ts)、[`packages/html-render-local/src/render.ts`](../packages/html-render-local/src/render.ts)、[`packages/nle-delivery/src/index.ts`](../packages/nle-delivery/src/index.ts) | `publishFrame()` 无条件用 `background` 填充画布；FFmpeg 编码固定 `-pix_fmt yuv420p`；`compileFrame`/`compileVideo` 硬编码 `alpha: "opaque"`。 |
| P0-4 | **透视近平面穿越直接抛错；空支撑区仍分配 1×1 画布** | [`packages/html-program/src/picture-space-runtime.ts`](../packages/html-program/src/picture-space-runtime.ts) | 任意角点 `w <= 0` 直接抛异常中止整帧，未做近平面裁剪；`every(p.w < 0)` 在包含 `w === 0` 时漏判；空支撑区仍以 `Math.max(1, 0)` 在 `(0, 0)` 分配画布并执行绘制与调色。 |
| P0-5 | **空命令 no-op Inspector 编辑必崩** | [`packages/nle/src/surface/surface.ts`](../packages/nle/src/surface/surface.ts)、[`packages/nle/src/transaction.ts`](../packages/nle/src/transaction.ts) | `surface.command()` 与 `commitDraft()` 先调用 `#plan()` → `assertNleProjectEditAllowed()` → `applyNleTransaction()`，在空命令检查前即因 `"NLE Transaction must contain at least one command"` 抛出异常，导致无变化的参数/绑定提交失败。 |
| P0-6 | **多步 Draft 预览与 Commit 行为分叉** | [`packages/nle/src/surface/surface.ts`](../packages/nle/src/surface/surface.ts)、[`packages/nle/src/transaction.ts`](../packages/nle/src/transaction.ts) | `replaceDraft()` 将每个 edit 作为独立事务依次执行（每步触发事务末自动删空轨），而 `commitDraft()` 合并为单笔事务提交，导致同一批草稿在预览与提交时轨道存留或报错不一致。 |
| P0-7 | **轨锁守卫存在多命令与共享参数绕过** | [`packages/nle/src/surface/guard.ts`](../packages/nle/src/surface/guard.ts)、[`packages/nle/src/surface/authoring.ts`](../packages/nle/src/surface/authoring.ts) | `assertNleProjectEditAllowed()` 用 `try/catch` 吞掉单条命令在前后快照上的定位失败，组合新建与删除锁定轨 Item 可绕过检查；`parameter-record.update`/`rename` 返回空触达轨道集合，编辑共享记录会静默改动锁定轨上的其他片段。 |
| P0-8 | **慢放后向外 trim 尾部在短 `controlTime` 上必崩** | [`packages/nle/src/process-time.ts`](../packages/nle/src/process-time.ts)、[`packages/nle/src/source-time.ts`](../packages/nle/src/source-time.ts) | `item.retime` 拉长 Item 时保留 Process 原始短 `controlTime`；随后向外 trim 尾部，`sliceNleTimeMapping` 在新尾部找不到衔接片段而抛出 `"end boundary is a gap"`。空 `controlTime` 同样触发。 |
| P0-9 | **跨 Composition 越界修改与嵌套曲线越界漏检** | [`packages/nle/src/transaction.ts`](../packages/nle/src/transaction.ts)、[`packages/nle/src/source-time.ts`](../packages/nle/src/source-time.ts) | `item.move`、`item.detach-audio`、`item.ripple-trim` 未校验目标轨道/作用范围属于同一 Composition；`nleCompositionSourceMap` 仅检查三次贝塞尔端点，未检查区间内部控制点超界。 |
| P0-10 | **单批取消销毁整个可复用捕获会话；SVG 阴影/CSS 资源绑定缺口** | [`packages/html-render-local/src/render.ts`](../packages/html-render-local/src/render.ts)、[`packages/html-program/src/text.ts`](../packages/html-program/src/text.ts)、[`packages/html-program/src/picture-program.ts`](../packages/html-program/src/picture-program.ts)、[`packages/html-program/src/drawable-picture-runtime.ts`](../packages/html-program/src/drawable-picture-runtime.ts) | `openHtmlFrameCaptureLocally` 将单次 `batchSignal` 绑定到会话级 `close()`；SVG 文字滤镜按 `objectBoundingBox` 计算边界，窄字形阴影/发光被硬裁；`hypit-dependency://` 与 `bindDrawableVisual` 未覆盖 `element.program.css` 所在 `<head><style>`。 |
| P0-11 | **增量更新与边缘校验缺陷** | [`packages/nle-delivery/src/compiler/picture-demand.ts`](../packages/nle-delivery/src/compiler/picture-demand.ts)、[`packages/nle-delivery/src/compiler/lower.ts`](../packages/nle-delivery/src/compiler/lower.ts)、[`packages/html-program/src/picture-program.ts`](../packages/html-program/src/picture-program.ts)、[`packages/html-electron-local/runtime/capture.cjs`](../packages/html-electron-local/runtime/capture.cjs) | `pictureDemandSelection` 递归访问子 Composition 缺少环路检测；超出 `programmeEnd` 的 Matte 源在裁剪区间后崩溃；`HtmlPictureCompilation` 在 `"program"` 节点 `spans` 变空时残留旧 entry；Electron `capture.cjs` 用单值而非集合记录 `cancelledCapture`。 |

### 2.2 缓存失效漏洞、内存/GPU 泄漏与性能悬崖（P1）

| 编号 | 问题 | 位置 | 机制与后果 |
| --- | --- | --- | --- |
| P1-1 | **`WeakRef` 断链导致采样缓存与草稿谱系非确定性失效** | [`packages/nle-delivery/src/compiler/compile-picture.ts`](../packages/nle-delivery/src/compiler/compile-picture.ts)、[`packages/nle-delivery/src/compiler/graph-changes.ts`](../packages/nle-delivery/src/compiler/graph-changes.ts)、[`packages/nle/src/surface/surface.ts`](../packages/nle/src/surface/surface.ts) | `refreshPicture()` 不推进 `template.sampling` 的基图，连续两次 fast-path 后中间图失去强引用，GC 后断链并清空整张 `NlePictureSamplingCache`；多步 `replaceDraft()` 的中间快照同理。 |
| P1-2 | **Process 缓存键跨 Item 碰撞** | [`packages/nle-delivery/src/compiler/resolve.ts`](../packages/nle-delivery/src/compiler/resolve.ts) | 缓存键使用 `picture:${process.id}` / `audio:${process.id}` 未含 `item.id`；不同 Item 存在相同局部 `process.id` 时每次编译互相覆盖，缓存完全失效。 |
| P1-3 | **4 槽 FIFO 缓存与 5 活跃键互相驱逐** | [`packages/nle-delivery/src/index.ts`](../packages/nle-delivery/src/index.ts)、[`packages/nle-delivery/src/compiler/compile-picture.ts`](../packages/nle-delivery/src/compiler/compile-picture.ts) | `Map.set` 更新已有键不刷新顺序（实为 FIFO 而非 LRU）；上限为 4，但 Studio 同时请求最多 4 个 2 秒窗口加 1 个 `transitionPictures` 需求，活跃编辑窗口会被反复淘汰。 |
| P1-4 | **Font/LUT Resolver 未复用且 Fontsource 绕过文件依赖追踪** | [`packages/nle-delivery/src/index.ts`](../packages/nle-delivery/src/index.ts)、[`packages/nle-delivery/src/project-fonts.ts`](../packages/nle-delivery/src/project-fonts.ts) | 每次解析都在回调内新建 resolver 丢弃内置缓存；`fontsourceFiles()` 直调 `node:fs` 绕过 `ProjectFiles`，更新 `@fontsource` 包不触发缓存失效。 |
| P1-5 | **固有尺寸测量（`measurePictures`）未纳入编译缓存** | [`packages/nle-delivery/src/index.ts`](../packages/nle-delivery/src/index.ts) | 即使组件 `prepare` 命中缓存，改动其位置、旋转、裁剪或局部 Process 仍触发异步 `measurePictures` 测量往返。 |
| P1-6 | **`NlePictureSamplingCache` 与 LUT 深拷贝带来显著内存与序列化开销** | [`packages/nle-delivery/src/compiler/compile-picture.ts`](../packages/nle-delivery/src/compiler/compile-picture.ts)、[`packages/nle-delivery/src/compilation-cache.ts`](../packages/nle-delivery/src/compilation-cache.ts)、[`packages/html-program/src/picture-program.ts`](../packages/html-program/src/picture-program.ts) | 每个 `PictureNode` 重复二次序列化并存储整段 `clockKey` 字符串；65³ LUT（~6.6 MB）在缓存读写时多次 `structuredClone`，破坏引用去重并在增量更新时对整表做 `JSON.stringify`；`files.inherit()` 单调累积历史文件依赖永不收缩。 |
| P1-7 | **WebGL2 调色纹理无界泄漏 + `gl.getError()` 同步刷管线** | [`packages/html-program/src/rgb-correction-runtime.ts`](../packages/html-program/src/rgb-correction-runtime.ts)、[`packages/html-program/src/rgb-transfer-runtime.ts`](../packages/html-program/src/rgb-transfer-runtime.ts) | 每次调色参数更新都 `gl.createTexture()` 新建 `R32F`/`RGBA32F` 纹理且从未 `gl.deleteTexture()`；每次绘制都调 `gl.getError()` 强制 GPU 同步停顿。 |
| P1-8 | **`detail` 阶段强制整帧 GPU→CPU 读回** | [`packages/html-program/src/rgb-transfer-runtime.ts`](../packages/html-program/src/rgb-transfer-runtime.ts) | 任一 `sharpen`/`clarity`/`vignette`/`grain` 非零即每帧执行 `getImageData` → 单线程 JS 9-tap sRGB 采样循环 → `putImageData`，带来严重帧耗与画质振铃。 |
| P1-9 | **未遮罩 `Adjust` 复制整棵上游 DOM 树（`O(N * K)`）** | [`packages/nle-delivery/src/compiler/lower.ts`](../packages/nle-delivery/src/compiler/lower.ts) | 无遮罩 `Adjust` 拆分为 `before`/`active`/`after` 三个分支并复制整棵上游子树（含 `<video>` 与组件实例），未像有遮罩 `Adjust` 那样共享上游快照。 |
| P1-10 | **离线源帧管线串行阻塞与 `O(N^2)` 缓冲拷贝** | [`packages/html-render-local/src/source-frames.ts`](../packages/html-render-local/src/source-frames.ts)、[`packages/html-render-local/src/source-frame-store.ts`](../packages/html-render-local/src/source-frame-store.ts)、[`packages/html-program/src/picture-runtime.ts`](../packages/html-program/src/picture-runtime.ts) | `PngFrameParser` 每块 `Buffer.concat` 为 `O(N^2)`；`source-frame-store` 全局单队列串行跑 FFmpeg 锁死多 worker 并发；非活动视频的 `preparedObjectUrl` 与位图永不回收；`alpha-mix` 的 `snapshot` 每帧无条件重置宽高触发重分配；Chromium CDP 注册了两个 `message` 监听器导致每张 base64 截图被 `JSON.parse` 两次。 |

---

## 3. 预览架构设计中的不合理之处

### 3.1 单次交互的链路放大与 SSE 回声风暴
- 一次画布拖动或调色滑块更新经过：`POST /api/draft` → 服务端 `finally` 无条件发送 SSE `draft.changed`（[`packages/nle-studio/src/host.ts`](../packages/nle-studio/src/host.ts)）→ 浏览器收到自己的 SSE 回声并向主队列追加 `refreshOpen` → 额外触发两次 `POST /api/observe`（`preview` + `status`）。
- 随后 iframe 侧又串行执行：`GET update.json` → `POST installed` → `postMessage("programme-installed")` → 父页回发 `postMessage("programme-seek")` → `paint()`（连续两次 `requestAnimationFrame`）→ `publishFrame()`（再一次 `requestPaint`）→ `postMessage("programme-presented")` → `POST activate`。单步草稿产生 5–6 次 HTTP 往返和至少 3 轮绘制等待。
- 所有普通 `sendCommand()`（含复选框、开关、重命名）也被 [`packages/nle-studio/src/browser/Studio.tsx`](../packages/nle-studio/src/browser/Studio.tsx) 经由 [`draft-client.ts`](../packages/nle-studio/src/browser/draft-client.ts) 包装成 `begin` + `commit` 两趟 HTTP，使常规非草稿编辑延迟翻倍。

### 3.2 Draft 生成与 Programme 回收竞态导致 Iframe 硬重载
- [`NleStudioProgramme.select()`](../packages/nle-studio/src/programme.ts) 仅保留 `#current`/`#previous`（加已进入 `#installing` 的版本）。`POST /api/draft` 同步返回，连续拖动迅速推进 `gen1 → gen2 → gen3`，在 iframe 的 `GET gen1/update.json` 到达前 `gen1` 已被 `#retire()` 销毁。
- [`useProgrammePreview.ts`](../packages/nle-studio/src/browser/useProgrammePreview.ts) 收到安装错误后直接卸载并重建整个 `<iframe>`，导致拖动中途全部 `<video>` 解码器和组件实例冷重启；同时其在 `updating.current !== undefined` 时阻止发送新更新，使底层已实现的抢占/取消机制无法在拖动期间生效。

### 3.3 2 秒窗口切片在边界主动拆毁 `<video>` 解码器
- [`packages/html-program/src/picture-program.ts`](../packages/html-program/src/picture-program.ts) 将窗口局部帧区间 `data-hypit-spans` 编码进了 `node.html`。跨越 2 秒窗口边界（或末尾短窗口）时，`node.html` 改变导致 `diffHtmlProgramState` 将节点判为替换，[`picture-runtime.ts`](../packages/html-program/src/picture-runtime.ts) 随即将 `<video>` 元素卸载重建并释放解码器。
- 缩放/旋转同样因改动 `node.html`/尺寸退出增量 fast-path 并重建 `<video>`。
- 服务端将单槽位 `HtmlProgramMaterializer` 跨窗口复用，预取窗口 `N+1` 会直接冲掉窗口 `N` 的 `WeakMap` 缓存。

### 3.4 `HTML-in-Canvas` 退化路径的双重计算与画质限制
- 在不支持实验性 `CanvasDrawElement` 的普通浏览器中，预览退化为服务端无头浏览器逐帧截 PNG 传回，但隐藏的 iframe 仍照常下载 `HtmlProgramState`/`update.json` 并执行 `player.update()`，与服务端 `html-render-local/src/preview.ts` 重复做两遍 diff 与安装。
- 预览分辨率在 [`programme.ts`](../packages/nle-studio/src/programme.ts) 写死 `maximumEdge = 960` 且 `dpr = 1`，高分屏与放大预览缺乏清晰度与缩放平移能力。

### 3.5 音画耦合失效、废弃管线残留与 Timeline 计算开销
- **纯视觉编辑误清音频**：每次生成新 `Programme` generation 都会重置 `value.audio` 与 `value.audioBuffer`；`nle-delivery` 增量缓存亦仅覆盖 `outputs.audio === false`。播放时音频按 4 秒 FFmpeg WAV 分块拉取，晚到即触发 `programme-seek` 强停并重启原生 `<video>`；原生视频播放允许 ±80ms 漂移。
- **废弃子系统残留**：[`packages/nle-studio/src/preview.ts`](../packages/nle-studio/src/preview.ts)（`NleStudioPreview`）已无任何调用方，但仍在 `host.ts` 实例化、路由并随每次编辑触发失效，违背“彻底清除废弃架构”原则。
- **`#timeline()` 每次编辑跑全事务二分**：[`host.ts`](../packages/nle-studio/src/host.ts) 对所有未锁片段边缘与转场调用 [`trim-planning.ts`](../packages/nle-studio/src/trim-planning.ts) 的 `farthestTime()`，在最高 `Number.MAX_SAFE_INTEGER` 范围内二分并反复调用完整 `applyNleTransaction()`。
- **交互预览不对称**：时间线 Trim / Roll / Slip / 变速曲线 / 转场时长拖动走 `/api/operate` 无 draft，拖动时监视器无实时画面反馈；缩略图/波形临时 PNG 先落 `os.tmpdir()` 再流式读出，不共享 `NleCompilationCache` 且单队列串行。

---

## 4. SVML 与全栈表达能力欠缺

### 4.1 SVML 与 NLE 数据模型层

| 领域 | 当前限制 | 典型受阻场景 |
| --- | --- | --- |
| **混合模式（Blend Modes）** | 仅 `source-over`、`alpha-mask`、`alpha-mix` | 无法表达 `screen`/`add`/`multiply`/`overlay`/`difference`，光效闪屏、纹理叠加无法与下层画面真实混合。 |
| **转场（Transition）与音频交叉淡化** | 仅 Picture、单轨相邻、对称居中、线性、无 `enabled` | 无法表达音频交叉淡化（示例工程被迫拆两条音轨手写 `1/48000` 增益关键帧并建 Group）、非对称/单边转场、J/L-Cut、叠加层转场。 |
| **遮罩（Matte / Mask）** | 仅正向 Alpha、最多 1 个、画布坐标、必须全长覆盖、无 `enabled` | 无法做反选遮罩、Luma 遮罩、多遮罩布尔运算、局部时段遮罩，或随片段缩放/位移运动的 Item 局部遮罩。 |
| **音频路由、总线与发声组件** | `NleComponentItem` 禁音频；复合片段强制挂 `picture` 轨；`AudioNode` 仅单输入 `signal`；双声道硬限；Picture 与 Audio 共享单一轨道序 | 动效组件无法自带音效；无纯音频 Submix/Stem 与 Send/Return 总线；无法实现人声侧链压缩/自动闪避 BGM；调整视频轨画面层级会意外改变其随附音频相对于 Audio `Adjust` 的位置；且 `assertAudioProgram` 目前未校验非 composition 节点。 |
| **轨道级处理、标记与参数共享** | 无 Track-level Process/增益/透明度；`<parameter-record>` 仅限 Component 顶层键；无 Timeline/Item Marker | 只能将相同 Process 逐个复制到每个片段，或强行包复合片段；调色/阴影/动效预设无法跨片段共享引用；TSX 脚本的语音/节奏锚点物化后丢失。 |
| **统一关键帧与空间模型** | `layout`/`crop` 仅静态；关键帧为各包私有 JSON；`rgbTransfer` 与 `controls` 互斥；无自定义锚点、空间父子绑定（Parenting/Null）、共享 3D 空间与相机 | 无法在时间线/画布上统一编辑关键帧，调色/LUT 强度无法随时间动画，`split` 产生不可达脏关键帧；无法让标签或遮罩跟随运动片段，无法做跨画幅响应式布局。 |
| **外部资源引用、复合片段参数化与 TSX 往返** | Process/Adjust 无 `<media-input>` 或 `<asset-input>`；Nested Composition 零参数覆写；TSX 仅单向物化且缺少 `<parameter-record>`/`Adjust`/`MediaFrame`/`Process` 原语 | `.cube` LUT 路径埋在 JSON 中脱离 `indexNleProject()` 追踪；可复用且时间线可编辑的模板存在断层；脚本/转写更新后无法向已编辑的 SVML 增量合并。 |

### 4.2 渲染与执行层
- **无自定义 GPU Shader / 多 Pass 像素管线**：WebGL2 上下文写死在四段调色器中，Operator 无法以纹理形式采样 `{{input:signal}}` 或多路输入执行自定义 GLSL/WGSL，导致光学模糊/景深、HDR Bloom、色散、置换扭曲、抠像等效果无法高质量实现。
- **无多帧时间采样**：`HtmlPictureReconstruction` 仅支持 `nearest`，单帧回调模型无法表达运动模糊、残影与光流补帧。
- **8-bit SDR sRGB 硬上限与无视口裁剪**：全链路 8-bit sRGB，无 10-bit/16f 线性工作空间与广色域/HDR；`PictureSpace` 无视口裁剪，放大 4K 素材时易撞上 16384px / 64MP 分配上限。
- **组件执行契约受限**：同步 `new Function` 沙箱不支持异步初始化与 ESM；音频响度/FFT 无法作为视觉组件输入。

### 4.3 Studio 与内置包层
- 多选时右侧面板退化为 `"N selected"`、画布仅显示首个选中项句柄；后端已实现的 `timeline.ripple-trim`、`timeline.slip` 未在时间线暴露；`mirrored` 仅只读；素材预览缺 In/Out 打点与逐帧步进；预览画布无缩放/平移与在画布裁剪/锚点编辑。
- 内置包能力大量闲置：`@hypit/text-fine` 已在参数与渲染层实现的富文本行内样式、4 种排版模式（含路径文字）、逐字/词交错动画 `sequences`、渐变填充均未在 Inspector 暴露；`@hypit/picture-adjustments` 的 LUT 选择仍为手填路径文本框；全站取色器不支持 Alpha。

---

## 5. 硬编码与架构边界回流清单

1. **核心 Surface 特判业务包符号**：[`packages/nle/src/surface/inspector.ts`](../packages/nle/src/surface/inspector.ts) 直接判断 `symbol.package === "@hypit/picture-adjustments" && symbol.symbol === "grade"` 启用多区域表单。
2. **领域专有控件侵入 `@hypit/nle/surface`**：OKLab 色轮、6 轴曲线图、`temperature/tint/saturation/vibrance` 滑条轨道、Studio 图标名，以及 `caption-fine` 的 `timed-text` 特殊协议（通过空字符串文本字段传递重排/追加指令）写死在核心 Surface 协议中。
3. **封闭的 9 种轨道角色与目录分类散落十余处**：轨道创建、库标签页、小类白名单、行高、缩略图渲染条件、属性面板分页、定格前置条件到处硬编码角色名；甚至出现 [`materialize.ts`](../packages/nle/src/materialize.ts) 拒绝向 `sticker` 轨物化 Media，与 SVML 规范和示例工程不一致。
4. **硬编码中文绕过 `locale` 并进入持久化数据**：[`timeline-planning.ts`](../packages/nle-studio/src/timeline-planning.ts) 将 `"画面轨道"`/`"调节轨道"` 直接写入 SVML `track.name`；[`nle/src/surface/inspector.ts`](../packages/nle/src/surface/inspector.ts) 忽略 `locale` 输出硬编码中文标签；Studio 与内置包多处界面文案未接入本地化。
5. **非确定性与散落硬限**：纯规划器 [`managed-parameters.ts`](../packages/nle/src/managed-parameters.ts) 直接调用 `crypto.randomUUID()`；[`html-program/src/visual.ts`](../packages/html-program/src/visual.ts) 仅允许 ASCII 字体名（拒绝中文字体名）；[`picture-runtime.ts`](../packages/html-program/src/picture-runtime.ts) 写死 24fps 单色颗粒；[`surface/canvas.ts`](../packages/nle/src/surface/canvas.ts) 在无量纲画布上写死像素步长 `1`。

---

## 6. 顶层演进建议（分三阶段）

### 阶段一：止血与兑现本轮缓存/Process 优化收益
- 修复 P0 故障：补齐 Chromium `CanvasDrawElement`（或允许无 drawable 场景绕过 HTML-in-Canvas）；`refreshPicture` 同步更新 `geometry.matrix`；修复 `surface.ts` 空命令崩溃、多步草稿一致化、轨锁绕过、慢放后 trim 崩溃及跨 Composition 校验。
- 修复 P1 缓存与泄漏：将 `WeakRef` 谱系锚定到最新基图；Process 缓存键纳入 `item.id`；缓存改为真 LRU 且容量大于窗口上限 + 辅助查询；释放 WebGL2 调色纹理并移除逐帧 `gl.getError()`；缓存 `measurePictures` 结果并让 `@fontsource` 走 `ProjectFiles`；清理废弃的 `NleStudioPreview`。
- 削减预览链路放大：单次 `command` 直走 `/api/command` 不再经 `begin+commit`；`draft` 响应不再发自我回声 SSE；将 `data-hypit-spans` 从 `node.html` 剥离到独立运行时计划表，避免跨窗或缩放时销毁 `<video>` 解码器。

### 阶段二：重构「预览状态机」与「像素合成平面」
- 明确顶层渲染架构决策：**将 HTML/DOM 收敛为排版与动态图形组件的源渲染器，还是继续承担全图合成平面？**
  把 `PictureGraph` 的合成、混合模式、遮罩、调色（含 `detail`）和自定义像素 Shader 统一落到 WebGL2/WebGPU 合成器，可同时消除对实验性 `CanvasDrawElement` 的硬依赖、多层 `requestPaint` 串行屏障、CPU 读回悬崖以及 Shader/Blend Mode 表达瓶颈。
- 统一预览控制面：收敛 draft 与 programme 版本生命周期（避免快拖回收竞态与重载 iframe），让时间线编辑（Trim/Roll/Slip）接入实时候选预览，分离 Picture 与 Audio 的预览缓存与失效域，并消除 `#timeline()` 中的全事务二分搜索。

### 阶段三：SVML vNext 表达能力升级（保持窄腰，只增正交原语）
1. **合成与遮罩原语**：为一等 Picture 贡献加入 `blendMode`，扩展 `Matte` 支持 Alpha/Luma、反选与局部跟随语义。
2. **统一时间化参数与关键帧契约**：在 NLE 层定义轻量的通用动画值/关键帧表示，覆盖 `layout`、`crop`、`rgbTransfer` 与包参数，使时间线与画布能提供一致的关键帧编辑且不破坏包自治。
3. **音频独立与对称**：解耦 Picture 叠放顺序与 Audio 混音/Adjust 拓扑；引入 Audio Transition、多输入 Audio Process（侧链）与 Audio 增量缓存/完整校验。
4. **显式资产引用与跨对象参数共享**：为 Process/Adjust 提供显式外部资产引用（收编 `.cube`/字体/脉冲响应等文件进 `indexNleProject`），并将 `<parameter-record>` 推广到 Operator、Adjust 与 Transition。
5. **可参数化复合片段与 TSX 增量物化**：为 Nested Composition 引入有限的公开参数/媒体槽位覆写，并补齐 TSX 原语与受控增量回流机制。
