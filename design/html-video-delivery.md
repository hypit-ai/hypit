# HTML 视听执行与导出 API

> 状态：当前 NLE 编译、HTML 与视频交付 Action 设计。

## 边界

一次交付固定一个 Project snapshot、已安装的项目包和输出 profile。NLE 交付编译器解析媒体、
组件和处理实现，计算素材的精确读取位置及 effects 的输入和控制值，生成资源闭合的 `HtmlProgram` 和
`AudioProgram`。Delivery Service 组装 `HtmlVideoDeliveryPlan` 并交给注入的 `HtmlVideoExecutor`。

```text
SVML / NLE Project snapshot + Project Media + selected render contributions
  -> NLE delivery compilation
  -> HtmlProgram + AudioProgram
  -> preview / waveform / video delivery
  -> optional Media adoption
```

执行器接收已关闭的程序和显式输出请求，负责浏览器、解码、混音、编码和封装的执行生命周期。
编译器在内部计算画面和音频共用的剪辑时间映射。预览和导出通过 `prepareNleCompilation` 请求所需的终端程序。
本机执行器用同一套 Audio 规划校验试听和交付。Media 源读取支持正速仿射与无环绕的正向曲线，
Audio Process 的控制要求无环绕的仿射时间段。变速与滑移以本机规划验证实际使用的 Audio 信号。
交付在启动浏览器、解码器和输出文件之前校验 Audio 计划。
本机帧缓冲编码将浏览器的 sRGB 像素转换为 BT.709 矩阵的限幅 8 位视频，并写入对应的矩阵、原色和传递函数。

## npm 边界

- `@hypit/html-program` 拥有 Artifact 使用区间、Video Source 采样计划、稳定 Picture DOM、frame ABI 与画布；
- `@hypit/audio-program` 拥有 renderer-facing 连续音频图；
- `@hypit/html-video` 拥有交付计划和 Executor 契约；
- `@hypit/html-render-local` 拥有本机 staging、请求私有 HTTP、精确 Source-frame preparation、worker 调度、
  有界顺序合流和 `HtmlCaptureBackend` 契约；
- `@hypit/html-chromium-local` 提供 Chromium frame-buffer worker；
- `@hypit/html-electron-local` 提供 Electron encoded-stream 和 frame-buffer worker；
- `@hypit/media-local` 执行 `AudioProgram` 并封装最终视频；
- `@hypit/html-video-local` 装配浏览器、Audio 执行和 mux，成为本机 `HtmlVideoExecutor`；
- `@hypit/nle-delivery` 从 snapshot、Media 和 render contributions 编译终端程序，并拥有 Project 范围的
  Action handle、进度、取消与目标路径检查。

Project package 通过 `hypit.nle-render` 提供组件 Picture、Picture effect、Audio effect 或 Picture Reconstruction。
同一包也可提供 Inspector、Timeline 和 catalog。Project lockfile 选择版本。编译准备结果随该请求或接受的预览 revision
一起管理。[组件渲染接口](../packages/nle-delivery/README.md)

文字组件使用同一套有序字体引用。项目参数可以选择项目目录内的字体文件、已安装的 Fontsource 包和系统字体。
编译器按组件声明的字重和字形匹配字体发布的字面。可变字体交付其权重范围，静态字体按 CSS 的匹配顺序选用已发布字重。
声明的字重留在组件参数中。编译关闭选中字面的文件与字符子集，并将它们封装为有使用区间的 HTML Artifacts。HTML Program 为
解析出的字库使用专用 family 名。页面先显示请求范围内的画面，再等待字体加载完成，最后初始化组件并执行取帧。
固有尺寸由 HTML 决定的组件可声明其输出范围需要实测。编译准备阶段将这批组件的静态源画面交给 HTML 执行器，
加载已解析的素材和字体后测量。调用者提供执行能力。测得的范围随本次编译关闭，供预览、源缩略图与交付共用。
范围测量使用组件的局部坐标，随后才进行 NLE 的裁剪与布局适配。交互监视器通过 `openMeasurements()`
显式持有测量会话，跨内容修订保留浏览器与资源，监视器关闭时释放；单次 `measurePictures` 调用拥有自己的短会话。
测量结果仍按完整输入与资源版本缓存，不依据组件名或颜色参数猜测几何是否变化。
文字底框使用浏览器排版的字形范围，并在目标 SVG 的局部坐标里合并边界。预览缩放、布局变换和输出缩放
沿文字与底框共同的画面路径应用。

项目内字体、Media 清单及信号文件、LUT，共用 Project Host 的文件入口。编译记录实际使用的项目文件版本。
颜色查找表保存在本次编译中，媒体文件由执行器按已解析地址读取。

本机组合层为一次 Executor 实例选择同一组 `ffmpegPath` 与 `ffprobePath`。`@hypit/media-local` 关闭并检查这组
工具；HTML Source preparation、Picture encoding、Audio execution 与 mux 复用该选择。未显式配置时从 Host
`PATH` 解析 `ffmpeg` 与 `ffprobe`。普通执行不安装工具，应用发行版或 embedding 负责提供可执行文件。

## `HtmlProgram` frame ABI

一个 `HtmlProgram` 包含结构化节点文档、有限帧域、Artifact 表与显式 Video Source 采样计划。HTML 是由该值生成的执行载体。静态依赖带有
保守的可观察帧区间；动态媒体只能通过 Picture 输入进入编译器拥有的 display plane。页面暴露：

```ts
interface HypitFrameProgram {
  readonly frameCount: number;
  prepare(): Promise<void>;
  applyFrame(frame: number): Promise<void>;
}
```

任意合法帧都可以独立请求。页面负责组件状态、Operator controls 与 DOM 合成。执行层按照 Video Source 计划
准备媒体帧，capture backend 只捕获完成后的画面。Chromium 与 Electron 共享 Programme、staging 和输出请求，
两个 renderer 使用同一组件逐帧语义。
文档内相同的组件初始化脚本与 Control 采样表只序列化一次。初始化工厂按脚本复用，每个 occurrence
仍独立建立运行实例和 Control 值。复用页面打开时可用空的准备范围；每次取帧在运行组件之前加载当前帧的
图片、可绘制输入与字体，并在组件更新后等待新增图片就绪。

NLE 用直接进入画面合成或混音的 Present 确定节目时长。延伸至节目终点之后的调节和遮罩读窗
在终点裁切，保留作者区间内的源时间和控制时间。
画面 Adjust 有遮罩时，同一帧合成一次下方画面，将它同时用于算子输入与原画分支。画面程序按遮罩 Alpha
混合原画和处理结果，并在 Adjust 的时间窗外直接传递原画。

全片交付选择完整节目范围，frame preview 选择一帧对应的精确范围。编译器按输出帧率确定节目采样点，
并为每个采样点计算素材取帧位置。空间编译先在源画面坐标里应用 Item 的裁剪，再按布局适配到 Item 外框。
`cover` 的越界部分在外框截住，局部 Process 使用适配后的 Item 坐标。组件逐帧只收到选定的精确源时间。组件自身参数与资源决定源画面及其尺寸，再交给 NLE 裁剪和适配。媒体取帧和算子的 controls 也随帧求值。
一个 `HtmlProgram` 执行整个已选画面。Studio 的暂停定位发布当前 Composition 的画面 Programme，
连续定位复用同一个浏览器文档和组件运行实例。浏览器按目标帧加载参与合成的素材，兼容的视频流通过
原生媒体解码器取图，其余按 Programme 已关闭的 Source position、stream、Picture interpretation 和
采样边请求精确源帧。目标帧就绪后，这两条路径都将图像交给同一个 Picture 合成平面。

Studio 连续播放驱动同一页面。兼容的正向映射使用浏览器连续解码、切点预读和漂移纠正，其他映射按
已关闭的样本逐帧求值。音频执行器按 Programme 的样本边界提供短 PCM 缓冲，浏览器通过 Web Audio
连续排程，并用同一音频时钟驱动节目时间。

`applyFrame(frame)` 的完成是截图屏障，不只是一次同步 DOM 写入。HTML Visual 可以监听 `hypit-frame`，并通过
事件 detail 的 `waitUntil(promise)` 把当前帧所需的异步就绪工作加入屏障。这个协议只等待当前输出帧的资源与
状态；它不把前后帧执行顺序写进 Programme。

Programme 用 HTML-in-Canvas 绘制 Picture 输入与最终完成帧。节目背景随完成帧一起合成，不由工作页面的背景样式提前呈现。Alpha 合成以遮罩源的 Alpha 乘上内容的
Alpha。RGB transfer 对已合成的 SDR sRGB 画面执行线性光颜色运算与可选的明度映射、通道曲线、分区偏移与选择性色彩，
再按可选 3D LUT 三线性取样及混合。可选细节阶段读取合成栅格的邻域与位置。处理只修改 RGB，保留栅格 Alpha。
编译准备阶段读取 Operator 指定的项目内 `.cube`，将每份表关闭到 Programme。WebGL 2 路径复用上下文和已上传的表，
逐像素的 CPU 路径执行相同运算，细节阶段使用同一份 Alpha 加权邻域算法。[标准调节参数](nle-picture-adjustment.md)

Programme 等待当前帧的视频、图片及组件状态就绪，再先合成内部像素操作，最后合成引用它们的外层操作。
随机定位、播放和导出都只显示当前帧生效的画面层，并在该帧合成完成后交付画面。HTML Visual 首次进入可见帧时初始化。
Electron 场景窗口显式启用 HTML-in-Canvas。Studio 在浏览器
缺少合成能力或画面合成失败时，让本机画面执行器运行同一个 Programme，把完成合成的帧交回预览页。
沙盒 Programme 将输入组件声明的图片资源绑定到自己的文档来源。组件引用媒体时沿用同一套资源声明。

转场以相邻片段的公共切点和有理时长计算画面窗口。切点两侧各有一路画面需要延长读取，编译器沿片段边缘的
源时间运动读取可用素材，到达源边界后保持精确一侧的画面。片段的 Picture controls 保持在各自的剪辑边界，
音频沿片段原有窗口求值。预览与交付消费同一套采样计划。

Video Source 为每个输出帧保存精确的 Source position、`before`／`after` 边、selected stream 与 Media owner
关闭的 Picture interpretation。本地执行在请求私有目录中建立 selected stream 时间戳索引，以 FFmpeg 按解码
序号准备准确 PNG，再通过同源私有 HTTP slot 交给页面。离线捕获使用显式流和解码帧。交互浏览器等待
原生媒体解码完成和合成绘制。第 0 帧、随机帧、稀疏帧和连续离线交付服从同一精确采样规则。
映射读取显式选择 nearest-picture reconstruction 时，本地准备器以精确有理距离选择最近的已解码帧；其他未实现
的 reconstruction 在 terminal closing 时被准确拒绝，不能退化为默认 sided sampling。

Chromium/Electron 只负责页面合成与捕获。解码帧拥有有界字节容量、请求生命周期和完成后的清理；这些属于
`@hypit/html-render-local`，不进入 `HtmlProgram` 或 Project。普通浏览器播放可以使用 native video 路径；离线
执行器通过显式的 prepared-source-frame ABI 选择精确 bitmap 路径。

本机取帧先索引所选流的呈现时间戳及关键帧，确定精确的 Source ordinal。有合适的入口时，FFmpeg 从较早的关键帧
开始解码，用所需帧的绝对呈现时间戳筛选。整组输出的时间戳与索引逐帧核对后才发布。无法核对时，从流起点按序号
解码。首个缺失 ordinal 启动最多 16 帧的解码窗口。当前截图所需帧持有 lease，邻近帧可预取，缓存按字节上限
驱逐。FFmpeg 对所选帧做 Picture conversion 和 PNG 编码。相同资源、stream 与 Picture interpretation 的多个
HTML Source 共享 probe、解码需求和驻留像素。

`HtmlProgram` 携带所选流的 presentation start。执行层把 Source-local 精确位置换算成容器时间戳，
与素材缩略图和 storyboard 共用 Media 的帧索引及 sided 选帧逻辑。

Chromium 自动并发以 Host CPU/内存导出的 browser ceiling 为上限，先用较小 live count 开始。worker 只领取约
一秒的连续输出批次；稳定批次的真实生产吞吐决定是否增加 worker，吞吐退化时在批次边界退休 worker。短片不
创建无法摊销启动成本的 browser；调用者指定数值 `workers` 时保持固定并发。调节只属于本次 Action，不改变
终端程序或输出帧顺序。

## Picture Process 的空间执行

NLE 编译器为处理节点提供显式参考画框与输入连接，终端保留独立的内容范围关系。
参考画框用于百分比中心点、暗角等稳定坐标；内容范围表示当前帧可能出现的像素。
二者均不同于栅格缓冲区的尺寸。源组件不接收处理上下文，也不读取 occurrence 的时空。

HTML Visual 的 `spatial` 可声明常量空间操作，或选择 `"render"`，由当前帧回调返回空间状态。
状态可包含平面投影矩阵、参考画框贡献、裁剪与外扩。执行器使用同一矩阵设置视觉变换并计算内容范围；
包不能再另写一份 CSS 运动来代替已声明的变换。未声明空间变化的效果保留输入范围。
普通 JavaScript 包拥有曲线和插值，框架不根据包名、组件名或参数名推断几何。

范围沿输入连接惰性求值并在当前帧内复用。RGB、Alpha 与共享快照使用一致的局部原点，
栅格窗口可以包含负坐标；缓冲区扩大不改变内部参考画框。栅格上方的投影为采样密度提供保守放大界。
暗角、颗粒等位置相关处理使用参考坐标，不以临时缓冲区重新定义中心或尺度。
动态图形的计算结果只存在于终端实例中，保存仍只保存 Process 参数与控制时间。

当前空间操作针对有限平面。完全位于观察者背后的投影为空；跨越投影近面的输入范围会明确失败，
不申请无界缓冲区。局部执行器拒绝超出当前单缓冲区容量的请求。跨帧运动模糊、通用区域反向请求和
多个 NLE Item 共享三维深度不属于此契约。预览与导出共用空间求值和完成帧发布。

## Project Service 与 Action

每个打开的 Project Boundary 可以建立一个 `NleDeliveryService`。调用者传入 Project 内的 NLE 文档路径、目标
路径和显式 delivery profile，可在请求上指定 `renderer`。Executor 在 Service 打开 snapshot 并编译之前选定
本次执行使用的运行时，同一运行时负责组件尺寸测量和取帧。测量缓存按运行时区分。Service 解析 Project Media 与
package contributions 后，将关闭的终端 program 交给已经选定的执行路径。

Action 状态为 `queued -> running -> complete`，也可进入 `failed` 或 `cancelled`。完成状态携带
`MediaResource` 与实际使用的运行时、取帧方式和视频编码器。目标像素、帧率、背景、质量、采样率与声道数通过
本次 profile 传入。输出文件在完成前属于 Executor；完成结果只有经过显式 Media adoption 才成为 Project Media。
运行状态的 `progress` 记录当前阶段。Service 报告 `prepare`；Executor 报告 `visual`，携带本轮渲染的已完成和总帧数，
回退重试从零重新计数。音频与画面并行，只有画面完成后仍在等待混音时才报告 `audio`。两者就绪后报告 `mux`，
最终文件发布成功后进入 `complete`。
本机 Executor 先在目标目录内完成编码和封装，再以独占写入方式发布最终文件。目标路径已有文件时，交付失败并保留原文件。

画质档位控制 H.264 压缩。Chromium 与 Electron 的帧缓冲导出共用 `libx264`，固定 `medium` 编码预设，
草稿、标准、高分别用 CRF 28、23、18。Electron 共享纹理路径使用 WebCodecs，在 1080p、30 fps 下的
目标视频码率分别为 6、12、24 Mbps，并按输出像素数和帧率缩放。共享纹理或编码不可用，或共享纹理路径的
场景进程崩溃时，Electron 使用同一运行时的帧缓冲路径重试一次，并在结果中报告原因。同一请求保留原画质档位。
共享纹理路径按输出帧验证编码顺序。封装以有理帧率写入每个视频包的时间和时长，包括最后一帧。
尺寸、帧率、取样与混音继续由各自的输出设置决定。

HTTP、CLI、Agent 与 NLE Studio 都是该 Service 的调用者或 Adapter，不各自实现 lowering、浏览器捕获或编码。
本机 Chromium、Electron 和 FFmpeg 是由所选 Executor 管理的普通操作系统工具链。
Executor 在 Host 内复用可用性探测结果。Node Host 可通过 `HYPIT_CHROME_PATH` 和 `HYPIT_ELECTRON_PATH`
配置两种运行时。默认用可用的 Chromium，其次用 Electron。显式指定的运行时不可用时，交付 Action 失败并返回诊断。

默认 Node Application distribution 创建一个本机 `HtmlVideoExecutor`，把它作为普通构造依赖注入 NLE Studio
Product Provider；每个 Product Session 用该依赖打开 Project 范围的 `NleDeliveryService`。Service 的 Action API
由 Product adapter 直接投影，注入的 Executor 管理 FFmpeg 与 browser 进程。进行中的导出会保留断开连接的浏览器
Session，直到导出完成、失败或显式取消。Application 关闭时会结束其交付服务。

Studio 对当前接受的内存修订和项目文件版本复用同一次编译准备。已读取的项目文件变化时，Studio 准备新的
Programme。布局查询按 Programme generation 使用该版本已经读取的布局。Frame preview 选择一帧精确范围，通过
`HtmlFrameExecutor` 请求 PNG。Playback preview 选择一个精确范围，通过同一视频 Executor 生成有声 MP4。
Picture lowering 将完整的 Composition 等比居中适配输出画布。组件仍在各自的局部坐标中求值。
嵌套画面在父层输出帧位置沿各层 source-time 顺序取样，只将命中的帧位置传入下一层。每一级保留自己的画布、叠放和控制时间。
音频执行器在每个子 Composition 的局部 PCM 时钟下求其混音。同一次调用内，同一子音频 programme
只生成一份临时 PCM。Studio 在同一个已编译的预览版本内复用子混音，执行器管理有大小上限的临时目录，关闭版本时释放。
超过上限的子混音使用当次请求的临时空间。父层按自己的读窗消费这份 PCM，再应用自身的音频处理。普通 Media 的正向分段恒速读取
使用 FFmpeg 保音调处理。含曲线的正向读取通过波形相似度对齐和交叠保持局部音调。
逐段预览、连续导出和原位分割使用同一个采样格和对齐起点。
Control 求值多级分段线性映射，并在间隙沿用最近经过的边界值。
混音在完整节目时钟执行，裁切后的段保留节目落点。播放、交付和 Programme 波形从这同一张图按样本裁切，
Picture 使用同一范围内的帧采样。
本机 Executor 在视频文件保持一致时复用有限数量的源帧时间戳索引。取帧继续使用本次 Action 的精确采样计划。
Studio 持有临时结果并发布会话资源 URL。

时间线画面条通过 `HtmlFrameExecutor.openCapture` 对同一份 HTML Program 多次读取帧。Executor 在打开时准备
页面和资源地址，图片与视频源帧按读取位置加载和解码。

交互式监视器通过 `HtmlFrameExecutor.openPreview` 打开独立的异步执行会话。`update` 接受完整、不可变且修订号递增的
Picture 内容；`render` 显式携带内容修订号、递增请求序号和目标帧。接受内容不预取整片；画面需求才触发 staging 和绘制。
会话最多执行一个请求、保留一个可替换的待执行请求。被替换或取消的请求立即以 AbortError 结束，旧结果不能发布为新画面。
请求取消不销毁渲染器；取消信号传入页面源帧 fetch、图片就绪等待和 drawable 绘制，结束该帧后让出执行权。
同步组件 render 在返回前不可抢占；渲染操作有执行期限，异常 worker 关闭后可由后续需求重新建立。
内容修订时 Chromium / Electron worker 在现有页面安装带基准版本的结构化更新，保留未变的 DOM 和组件实例；会话关闭才释放全部资源。

会话保留有字节上限的已完成源帧缓存。键包含本机文件版本、流、Picture interpretation、重建方式、presentation start
和精确 Source sample，排除 Programme occurrence id 和编辑修订号。实际物化画面变化才清空成片缓存，相同资源的源帧保留。
会话保持稳定资源来源；源帧计划与资源版本未变时继续使用同一解码窗口，源计划或资源变化才替换映射并关闭旧窗口。编译根据关闭输入、实现身份和资源版本复用贡献结果。
复用预览页通过明确的 URL 资源表按需读取本机文件，不在每次编辑后复制整段节目素材。它与 Studio 的源帧
读取使用相同的实时文件引用语义，由调用者在输入文件变化时替换 Programme。单次捕获及正式视频交付仍复制
选中范围内的资源。资源 HTTP 连接断开时取消未完成的源帧需求；在断开后才返回的帧也必须释放其占用。

Programme 波形使用相同的 Audio lowering、混音图和输出采样区间，将已裁切的混音转换为峰值 PNG。该 Action
不需要启动浏览器。它与画面预览分别保留各自最新结果，两者都随接受的编辑 revision 或 Media Catalog 变化失效。

## 增量预览协议

当前路径使用关闭输入、会话编译缓存、结构化 Program 和持久页面更新。作者候选、程序安装和帧呈现分别具有版本与确认。

### 输入、参数与依赖归属

组件和 Operator 包拥有参数语义、校验与编辑操作；Inspector 将这些能力投影为控件。右侧面板、Agent 和其他
调用者通过同一 Editing Surface 修改参数。控件的显示范围、分组与选择状态不成为渲染依赖，渲染实现也不消费
Inspector 场景。有效参数来自后端接受的候选或已提交 snapshot，保存继续沿独立的异步持久化路径执行。

组件统一通过 `prepare(input)` 接收 `NleComponentPreparation`。输入对象包含身份、有效 `parameters` 和
`resources`。资源组提供具名 Media 与受控字体解析入口，编译会话记录解析使用的文件版本。
逐帧执行使用 `render(sourceTime)`，参数是只读的精确源时间值。组件源尺寸、内部事件和动画帧率由自身参数声明。
Item 起止、Layout、源时间映射及输出采样归 NLE；改动这些使用事实只改变外层取样与合成。
运行期组件 context 仅提供资源解析、生命周期信号与资源释放注册。组件内部可测量自身内容来排版。
参数定义归组件包，输入来源与失效判断归编译器。静态平移通过独立 transform 表更新，缩放更新外层适配或
栅格密度，组件准备缓存仍按参数与资源复用。

组件贡献不直接获得
整个 Project、Composition、Track 或编辑器状态。确实需要其他作者对象的值时，由 owner 的显式关系选定来源，
编译器解析为具体输入并记录来源；这不授权组件自行扫描其他 owner 文档。参数含义与输入类型由包定义，
来源关系属于 NLE，输入与文件读取记录属于 `@hypit/nle-delivery` 的编译会话。

包不另写一份与输入重复的手工失效清单。编译器首次准备时记录 Item、共享参数记录、布局来源及嵌套 Composition
的反向依赖。后续同源 snapshot 使用 owner 事务变更地址选择受影响的 lowering 单元，重新求值这些单元并比较输出。
输出未变时停止传播；改变的图节点沿其绑定及嵌套引用传播到 HTML 元素，不再序列化整张编译图建立缓存签名。
参数修改、位移及局部 Process 通过同一个 Item 单元求值，不按组件包、symbol 或参数名称选择实现。任意 JavaScript 对文件、网络、全局状态的读取不能自动推导
成完整依赖；可复用贡献必须通过显式输入和受控资源入口取得影响结果的数据。新增执行需求必须进入契约。

固有尺寸测量、空间布局、时间采样、画面参数和音频分别保留输入记录。复用依据完整的实际输入与实现版本，
不按组件名称或某个参数名猜测影响。组件重新生成画面描述后，测量输入未变仍可命中尺寸缓存；没有显式测量
契约证明颜色与布局无关时，不承诺任意自定义 CSS 的颜色改动都能绕过测量。

Adjust 保持 NLE 的时间线处理语义，复用与片段 Process 相同的 Operator。编译器依据轨道顺序连接累计的
`signal`，关闭有效区间、精确 Control 时间和遮罩关系；Operator 只描述对输入的处理，不查询时间线。
实际像素或音频样本由执行器在求值该输入时提供。需要邻域或相邻时间样本的处理必须显式表达读取需求，
依赖范围包含这些读取。遮罩混合继续共享原画与处理分支的同一上游结果。

### 增量求值的当前边界

事务变更集只描述来源，NLE 编译器仍负责依赖含义。首次打开建立完整索引；普通局部更新不重新枚举贡献或降低整张图。
Item 单元包含源读取、裁剪、适配和局部处理；Adjust 单元绑定明确的上游输入。共享参数记录关联所有实际使用者，
子 Composition 的节点变更沿已登记的引用传播到父层。单元结果保持原有对象身份时，下游时间计划与资源计划继续复用。

HTML 记录编译器接收改变的元素集合，只编译元素自己的 shell、样式、运行数据或颜色传递值；子节点以已有地址引用。
字体和 Artifact 使用范围按实际使用者更新。资源物化在同一来源内保留未变记录，不重复扫描未变的帧采样表。
颜色表使用有上限的附加驻留数量，超过预算时重新建立紧凑表；普通位移不触发定期全量重建。

当前连接变化（例如轨道顺序、启停、片段时间边界及转场连接）、未知来源 snapshot 和资源环境变化仍重新准备连接图。
尺寸、裁剪或时间采样变化沿节点反向依赖使采样子树失效；未变子树在相同精确时钟、覆盖区间、栅格密度和布局上下文下复用。
空间域检查和 HTML 记录闭合仍可能枚举当前窗口的图，不能宣称整个采样更新已经是 O(受影响节点)。
共享样式只准备所请求窗口中的使用者；其他使用者在其窗口被请求时读取当前 snapshot。
Owner 事务的完整校验、快照隔离以及渲染器的实际逐帧合成也仍存在，不能把编译的局部更新等同于整条链路恒定耗时。

### 有限 Picture 需求与采样窗口

`prepareNleCompilation` 的 `pictureDemand` 在组件准备之前声明输出帧率和递增的节目帧号，仅用于 Picture-only 请求。
编译器按精确时间区间查询 Item，并关闭转场链、遮罩和嵌套源时钟的依赖。重复引用的子 Composition 合并需求。
嵌套 Composition 的转场 handles 目前保守保留完整子依赖，避免遗漏落在作者放置区间外的读取；这部分仍可进一步细分。
查询索引是编译会话派生数据；首次准备及连接结构变化可以重建，组件包不维护索引或失效清单。

紧凑采样数组使用窗口局部下标，`outputFrames` 显式映射节目帧号，`outputFrameCount` 保留逻辑节目总帧数。
组件源时间、Item 时间、Control、噪点时钟与执行上下文总时长不能由窗口长度推断。有限准备只能编译与需求一致的
Picture 输出；Video delivery 需要独立完整准备。窗口不能冒充完整 Programme。

Studio 当前按两秒的编辑网格窗口请求，窗口和至多一个前瞻由监视器调度，后端最多保留四个窗口。这个大小是产品
预览策略，不是组件输入协议。安装由页面串行执行，使用页面实际持有的 generation、窗口及安装 revision 请求差量；
客户端内容版本变化与同版本窗口切换共用同一安装路径。跨窗口只改变采样计划时保留代码和数据未变的运行实例。
源帧地址含窗口身份，防止把不同窗口的局部第 0 帧混为同一个资源。转场余量
观察请求相关切点的依赖，不先准备整个节目的所有组件。

### 会话与结构化程序

保持现有 npm owner 边界，不新增通用依赖图服务或保存文档：

| Owner | 会话内状态 | 释放边界 |
| --- | --- | --- |
| NLE Editing Surface / Service | 候选草稿、已提交作者事实、历史和保存状态 | 各自的 Surface / 文档 lease |
| `@hypit/nle-delivery` | 编译记录、输入来源、反向依赖、结构化程序和待满足的采样需求 | 编译会话关闭或输入环境替换 |
| `@hypit/html-program` | 程序值、节点及资源语义、共享页面运行时契约 | 值由调用者持有；执行实例由 Executor 持有 |
| `@hypit/html-video` 及执行实现 | 异步更新协议；DOM、解码、GPU、测量和资源 lease | 各执行会话关闭；缓存有容量上限 |
| Studio | 内容与帧需求调度、播放位置、呈现确认 | Product Session / 监视器关闭 |

结构化 `HtmlProgram` 使用稳定节点表、根引用、资源表和采样计划。复用现有 `HtmlPictureElement` 的节点语义，
将子节点与共享画面输入表示为引用；NLE 编译内部继续使用已有 CompilationGraph 和精确时间代数。
HTML 文档成为该程序的执行载体，不再与节点表并列为另一份可修改的真相。HTML 层不接收 NLE 草稿、轨道或保存协议。

节点身份来自 occurrence 路径、owner 对象身份和稳定输出角色；不能使用遍历序号、参数值或数组位置作为身份。
组件输出槽位需要稳定标识。重复使用同一组件可以共享不可变定义，运行实例仍按 occurrence 隔离。
程序把定义代码、实例数据、资源和时间计划分别寻址，参数更新不重复发送未变的代码和整片采样表。

组件执行契约区分 setup 创建、逐帧 render 和释放。当前实例数据或代码变化时重建该实例；包围实例的样式改变时释放已初始化的 setup，避免其保留过期布局。
没有受影响的活动 setup 时，样式及颜色传递阶段原位更新。
setup 接收 AbortSignal 与 onDispose；初始化失败也释放资源。更新不依赖修改对象来改变 setup 已捕获的闭包。运行时统一维护节点、Control、drawables、资源和活动区间索引，
不能只更新 DOM 而留下旧的执行索引。浏览器页面、Chromium 和 Electron 使用同一套程序更新语义。

### 异步更新与帧需求

执行会话接收完整安装或带基准版本的节点、资源、计划更新批次。批次使用闭合的类型操作与引用，不能是任意
CSS selector、脚本命令或针对曝光、标题等业务名称的补丁。编译器基于执行器最后确认安装的版本生成更新；
中间候选被合并时不能直接发送基于一个未安装版本的差量。基准不匹配时报告当前版本并重算差量或明确重新安装。

区分作者 revision、目标程序版本、已安装程序版本和已呈现的帧请求序号。安装确认不代表画面已呈现；帧确认必须
携带程序版本、目标帧与需求序号。候选提交后内容和依赖未变可以复用执行状态，但作者 revision 仍按 NLE 规则推进。
元数据与保存状态变化不因 revision 改变而自动重建画面。

更新先校验引用、准备必要资源，再在帧边界激活；一帧不能混用两个程序版本。旧资源在引用它的活动工作释放后
回收，新资源准备失败不得被确认成已安装。任意组件脚本异常无法保证 DOM 的通用事务回滚；运行时保留最后完成的
画面，报告失败，将无法恢复的实例或会话标记为需重建，再从明确的程序状态恢复。

HTML terminal 将工作状态与已呈现帧分开。DOM、组件实例、媒体解码器和滤镜 Canvas 都在工作区；
屏幕只显示独立的完成帧缓冲区。资源、组件和全部合成阶段完成并通过取消检查后，执行器才同步发布整帧；
安装、异步等待、失败与取消均不能修改已呈现像素。预览与导出复用同一完成帧管线。
浏览器缺少所需合成能力时，Studio 使用本机执行器返回的完成帧；它也必须解码完成后才替换显示。

播放采样窗口只是有界执行需求，不是媒体生命周期或呈现事务。窗口的可见区间与所需采样闭包分开：
连续播放速率需要窗口末帧的后继样本，编译需求包含该端点，但不扩大可见区间。
同一内容版本的窗口交接保留解码器播放状态；显式定位、内容替换与实际源时间变化决定重定位。

原始指针事件更新目标候选，调度器在执行边界合并中间状态。继续采用一个活动帧需求和一个可替换的待执行需求，
但不能每次指针移动都取消所有活动工作而导致长期没有完成帧。帧需求由调度器显式发出，完成画面只回应对应的
内容版本和需求；提交、取消、定位与播放有明确优先级，不能以请求返回顺序决定作者状态。

预览优先准备目标帧及有界播放前瞻，按时间区间索引查询活动工作。所需范围必须包含布局、遮罩、转场、嵌套
Composition 和处理读窗的依赖闭包，不能把当前不可见等同于没有依赖。稀疏窗口保留全局节目帧地址与组件逻辑
时长，窗口数组位置不能代替输出帧号；继续复用现有精确取样规则。Audio 依赖与 Picture 分开，单纯画面参数变化
不重建无关音频，音频请求也不等待 Picture 编译才能获得节目时间域。

资源以内容版本和解释方式寻址，不以编辑 revision 寻址。保持源像素缓存、字体与尺寸结果的有界复用，并使执行
实例保留稳定资源入口。测量使用独立执行空间，避免干扰正在呈现的页面。缓存均可丢弃重建，磁盘持久化不是
增量正确性的前提。导出固定 snapshot、资源版本与 profile，复用编译和执行语义，拥有独立的调度与资源 lease。

### 当前实现边界与生产验收

贡献输入及文件版本记录、时间布局模板复用、节点与样式差量、持久 worker、独立测量页面和组件活动区间索引已接入。
Studio 首次打开及跳转只准备目标所在的有限时间窗口；播放接近边界时预取下一窗口，源帧解码仍按需执行。
窗口在 Programme 会话内有数量上限。已安装窗口与正在安装的窗口分别保留，预取不能淘汰它们；
运行页在每次窗口安装后确认具体窗口，再转移 lease。淘汰时关闭源帧 reader 并释放资源 lease。导出继续固定完整输入并编译其输出范围。
普通局部编辑按 owner 变更集选择 lowering 单元，并沿已登记的依赖更新 HTML 记录。整条链路尚非
O(受影响节点)：Owner 事务仍做完整校验和快照隔离，部分索引浅复制与 Program 差量比较仍枚举记录表，
但不重新降低未变单元或递归比较其完整采样数据。RGB 传递按处理阶段发送差量；变化的实例、Control 或源帧
计划表按窗口整张替换，更细的计划表差量仍需要进一步实现及生产证据。
测量结果有容量上限，监视器显式持有测量会话并在关闭时释放；闲置后的文字修改继续使用同一测量页面。
本轮增量缓存、空间执行与预览链路已核实的缺陷及架构演进议题集中记录在
[NLE 与 SVML 架构全量审计](nle-architecture-review.md)。

每一步同步更新当前公开契约，移除被替代的表示和入口。需要完整安装时使用同一结构化 Program 的完整状态，
不通过恢复另一套文档模型兜底。八层滤镜保持原有顺序、Alpha 和颜色语义；不先做无法证明等价的滤镜融合。

验收通过实际工程路径和临时分阶段观测进行，不建立自动化测试套件。预热后的纯滤镜参数更新应没有页面导航、
worker 启动、无关文本测量和整片采样表重建；相同资源版本与精确采样应复用已有源帧。修改第五层会影响其下游
像素，但不应重新准备无关的上游资源。用完整安装与增量更新的同帧输出核对语义，并覆盖快速拖动、取消、提交、
撤销、丢失基准、资源替换、重复组件 occurrence、遮罩及运行时恢复。对时间测量注明冷暖状态、平台和采样范围，
不以一次本机结果推断 Windows 性能或统一帧率承诺。

## 当前生产路径

`examples/ranking-jensen` 是当前端到端 Project。`film.svml` 包含 5 段 A-roll、图片叠层、ranking component、
caption、BGM、SFX、闪屏、Picture processes 与 transitions。路径从 ProjectHost 读取 snapshot，解析 Media 和
已选 Project packages，编译 `HtmlProgram` 与 `AudioProgram`，通过本机 Executor 输出 720×1280、
24 fps、58.208333 秒的 H.264/AAC MP4。

Picture Source、Picture Operator 与 Audio Operator 的实现由选定 package contribution 提供。通用执行层只处理
封闭的 Program 与资源，不按 caption、ranking、filter、transform 或 gain 的 package 名称建立分支。

固有尺寸测量使用独立的 `HtmlVisual` 列表作为执行输入。执行器根据完整标记、样式、数据、声明资源及文件版本复用
已完成尺寸，并仅将未命中的输入组成测量批次。测量不执行 setup/render。组件名字、NLE Item id 和字幕/标题类别不参与
缓存规则；NLE 根据关闭输入与文件依赖复用贡献结果，再提交实际视觉输入。组件不读取整个 Project、Composition 或 Track。
