# Hypit design authority

[Architecture walkthrough](package-architecture.md) explains how npm installation, package activation, component
contributions, TSX source, SVML editing and delivery fit together.

## Reading map

Read the current system from authority toward implementation.

### 1. Constitution

- [System constitution](system-constitution.md) — Hypit's definition, authorities, seams, Host hierarchy and
  distribution rules.

### 2. Cross-owner composition and execution

- [Project owners and application hosts](project-owners-and-hosts.md) — the long-lived ApplicationHost, author facts,
  Services, Executors, local filesystem layout, caller adapters and product operation forms.
- [Project Boundary and Project Host](project-host.md) — project files, package activation, shared Media, open
  document Services and Product Sessions.
- [Host backend API](host-backend-api.md) — the shared ApplicationHost backend, ProjectHost, Product Providers, Product
  Sessions, Action lifetimes and their transport projections.
- [Hypit CLI and shared Host operations](cli.md) — the executable, Host client, account diagnostics, quotation and
  terminal access to NLE operations.
- [Explicit programs and execution](explicit-programs-and-execution.md) — action coordination, Invocation recovery,
  Publication and TypeScript project programs.

### 3. Domain and owner designs

- [Media](media.md) — accepted media, signal interpretation, representations, adoption, the open Project Media
  Service and local media execution.
- [Component authoring](authoring.md) — TSX author programs, NLE materialization, component expansion and the boundary
  between author source and the durable edit.
- [Script and speech timing](script.md) — authored dialogue, caption correspondences, named source time and the
  explicit binding to a prepared transcript.
- [Canvas 后端和项目文件](canvas.md) — Canvas 的项目文档、npm 边界、生成操作和 Studio。
- [Canvas 生成后端](canvas-generation.md) — 模型装配、受控配方、报价、生成结果回填和文件历史。
- [Canvas 操作与终端接口](canvas-api.md) — 修订事务、报价、提交恢复、卡片历史和采用。
- [HTML 视听执行与导出 API](html-video-delivery.md) — NLE 编译、HTML/Audio Program、视频
  Delivery Action 与 npm 执行边界。
- [NLE](nle.md) — direct audiovisual composition, the SVML Project document, per-document Service transactions and
  exact composition semantics.
- [NLE 画面调节](nle-picture-adjustment.md) — 标准调节参数、颜色运算顺序、LUT 资源和预设的归属。
- [Feedback](feedback.md) — project-owned review notes, exact time anchors and the Studio interaction.

### 4. Product and Surface designs

- [Application Home](application-home.md) — the application-level browser Surface, product launcher and shared local
  endpoint discovery.
- [Canvas Studio 前端建设与验收](canvas-studio.md) — 输入与素材、节点反馈、画布手势和积分显示的分批补齐清单及验收状态。
- [NLE Editing Surface](nle-surface.md) — guarded Project edits and caller-supplied editing context,
  finite observations and projection invalidation.
- [NLE Studio](nle-studio.md) — NLE Product Provider, browser-session boundary, persistence and Media/preview ports.
- [NLE Studio 属性面板设计](nle-studio-inspector.md) — 选中对象清单、SVML 键值树、时间线详情和面板验收。
- [NLE Studio 后端 API](nle-studio-api.md) — 现有接口总览，从左上角素材区开始逐项联调。
- [NLE 后端能力审计](nle-backend-capability-audit.md) — 把产品验收能力映射到当前 Owner 事实、Product Operation、
  Executor Action 与实现缺口。
- [NLE 与 SVML 架构全量审计](nle-architecture-review.md) — 对缓存优化、增量编译、`PictureSpace` 空间执行、
  预览管线、SVML 表达能力与边界硬编码的顶层问题清单与演进建议。

### 5. Distribution and implementation growth

- [Package architecture](package-architecture.md) — release boundaries for authoring, NLE compilation and Executors.
- [Distribution](distribution.md) — how component packages, project templates and published media reach a Project:
  the Distribution Index, on-demand installation, template creation and repository layout.

## NLE design map

| Question | Authority |
| --- | --- |
| What survives reopening? | [NLE Project](nle.md#project-session-and-projections) and the [SVML schema](../packages/nle/SVML.md) define the document. |
| How do timeline and canvas edits commit? | [Editing Surface](nle-surface.md#commands-and-observations) defines the revisioned boundary. [Studio](nle-studio.md#pointer-gestures) defines the gestures and their session state. |
| How does a package reach the editor? | [Project package environment](project-host.md#package-environment) defines activation and offering selection. [Studio catalog](nle-studio.md#catalog-and-property-panel) defines cards and their placement. [Distribution](distribution.md#acquiring-an-offering) defines how an offering outside the Project is browsed and installed. |
| What can the right panel edit? | [Inspector design](nle-studio-inspector.md) maps selected objects to fields. [Editing Surface](nle-surface.md#presentation-and-authoring-facets) defines the package contract and writeback. |
| How do preview and export evaluate the edit? | [NLE compilation](nle.md#delivery-compilation) and [HTML delivery](html-video-delivery.md) define the evaluation and execution boundaries. |
| What works today and what still needs a decision? | [Studio API](nle-studio-api.md), the [capability audit](nle-backend-capability-audit.md) and the [architecture review](nle-architecture-review.md) record current entry points, structural issues and gaps. [Jensen](../examples/ranking-jensen/README.md#studio-observation-project) supplies an integrated walkthrough. |

The constitution precedes package layout. The other pages project it into engineering decisions. Exact
schemas, operations and adapters live beside their owner code.

## Authority order

Architectural decisions follow this order:

1. the system constitution;
2. the current owner design;
3. the owner's public types and implementation README;
4. current implementation and working production paths;
5. public product documentation;
6. historical material in the previous repository.

## Growing the design

An owner design records:

- the author or execution facts under that owner;
- the commands and Actions it accepts;
- the references and Published Surfaces it provides or consumes;
- the state that survives process or project reopen;
- the compatibility promise carried by each external interface or package.

Git records the evolution of these decisions. The current design tree stays focused on active authorities,
current reasons and executable production behavior.
