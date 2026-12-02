# Cattt · 猫猫

Cattt 是支持双人协作的 Personal Agent，以 3D 猫咪“团子”承接个人工作与日常事务，并在用户授权范围内协助两人沟通与共同安排。支持 iOS 和 macOS。

当前开发主线是 `host/` 的 Bun + SQLite 宿主、SwiftUI 客户端与 Three.js 小院；本地版由用户自己的 Mac 运行宿主。`server/` 的 Node.js / PostgreSQL 为旧版实现。云端控制面与模型网关已纳入 `cloud/`，目前属于本机开发实现，尚未完成线上部署。

截至 2026-12-02，个人可见性隔离、三路桥接、可选连接器及云端形态已完成代码实现与相应本机验证。最新定位与隐私规则以 [11 月 30 日决策](docs/决策/2026-11-30-双人PersonalAgent与可控互通.md) 为准；实体双 Mac / 双 iPhone 联调、正式签名与公证、新增桥接与连接器的真实模型评测、线上容器部署与 APNs 现场验收仍待完成。这里是开发仓库，不是已发布的正式安装包。

## 主要能力

- **个人 Agent**：流式聊天、长期记忆与异步托付；Router 统一回应，Worker 处理具体事项。受阻事项可补充后继续，记忆可查看、更正和撤回。
- **双人协作**：新版单聊界面默认“仅自己”，可主动切换“可互通”。私密内容在同步与模型上下文两层隔离；已共享内容可撤回。
- **主动沟通**：获准互通的内容再由桥接路由分为群聊协商、脱敏私聊或静默沉淀，受规则复核、口头禁令与频控约束。
- **可选连接器**：日历、结构化邮箱及 Notion / 飞书 / MCP 接入框架，全部默认关闭；私密原文、脱敏状态与共享事实分层处理。外部服务实连与效果边界见[实施方案](docs/方案/双人PersonalAgent与可控互通架构-方案-2026-11-30.md)。
- **3D 小院与日常陪伴**：团子有自己的活动、作息和情绪；院子、聊天、日记与约定共同承接日常互动，不设置打卡、等级或喂养任务。

## 技术栈与架构

| 部分 | 技术 |
| --- | --- |
| iOS 客户端 | Swift、SwiftUI、WKWebView，最低 iOS 17 |
| macOS 电脑端 | SwiftPM、SwiftUI 菜单栏宿主与小院/聊天窗口、WKWebView，最低 macOS 14，Apple Silicon |
| 3D 世界与展示页 | TypeScript、Three.js、Vite |
| 共享版宿主 | Bun、TypeScript、Hono、自研模型客户端与 Agent 循环 |
| 数据与后台执行 | SQLite WAL、Drizzle ORM、持久作业队列 |
| 设备与宿主通信 | API v2、SSE、两台 Mac 间的 mTLS 复制与行为投递 |
| 模型与资源 | 本机 OpenAI 兼容模型（Ollama 等）/ 自带 key 的 DeepSeek / mock、Blender 3D 资源 |

SwiftUI 承载原生页面，WKWebView 渲染小院，首页与聊天共享同一个世界。共享版每台 Mac 运行一个 Bun 宿主；手机访问所配对宿主，两台宿主分别持久化数据，仅授权共享的内容进入跨机复制，私密内容保留在所属宿主。组件职责、复制与行为通道见[共享版架构地图](docs/参考/共享版架构地图.md)。

下方旧版开发流程仍使用 `server/` 的 Node.js API/worker 两进程、PostgreSQL、pg-boss 与 LISTEN/NOTIFY。Agent 的事项与执行分离设计参考了 [DeepSeek Super-agent](https://github.com/deepseek-ai/dsh-superagent-prototype)，实现按 Cattt 的个人事务与双人协作场景组织。

## 快速开始

以下命令从仓库根目录执行，标有 `cd server` 的代码块除外。

### 环境要求

- Bun 版本以 `host/.bun-version` 为准（当前 1.4.5）；Node.js 22.12+、pnpm 11 用于网页与旧版服务。
- 构建 iOS：macOS、Xcode、Python 3。
- 当前宿主使用 SQLite，无需 PostgreSQL；仅旧版 `server/` 开发需要 PostgreSQL。
- 修改 3D 源资源时需要 Blender，运行现有资源不需要。

### 构建当前 macOS 宿主

在 Apple Silicon Mac 上安装上述工具后：

```bash
pnpm --dir web install --frozen-lockfile
bash desktop/macos/scripts/build-bun-app.sh
open desktop/macos/build/CatttBunHost.app
```

构建脚本安装宿主依赖并打包网页与 Bun 程序。生成的是临时签名的开发应用；共享设置以八位 Mac 匹配码完成局域网配对。配置模型、独立试用、备份恢复与待验项见 [macOS 说明](desktop/macos/README.md#bun-成品与共享小院)。

### 运行 iOS App

安装依赖后打开 Xcode 工程；每次构建会自动打包内嵌小院：

```bash
open ios/Maomao.xcodeproj
```

在 Xcode 中选择 `Maomao` scheme 和 iPhone 模拟器运行。真机运行需配置自己的签名团队。新机器若缺少 Metal 工具链，执行 `xcodebuild -downloadComponent MetalToolchain`。

App 默认使用本地模拟，可先体验小院和界面。连接当前宿主时使用 API v2 配对流程，详见 [iOS 接入说明](ios/README.md#api-v2-聊天r8-首段)；下方开发 token 流程仅适用于旧版后端。

### 运行旧版本机后端

旧版 macOS 应用曾随附 Node 22 与 PostgreSQL 17，服务端不需要 Redis。共享版试用、构建与备份恢复见 [macOS 客户端与宿主说明](desktop/macos/README.md)。

以下为不使用宿主的源码开发流程，保留的 `server/docker-compose.yml` 只用于开发数据库：

启动 Docker；macOS 使用 Colima 时先执行 `colima start`。首次配置：

```bash
cd server
pnpm install --frozen-lockfile
cp .env.example .env
docker compose up -d --wait
pnpm db:migrate
MODEL_PROVIDER=mock pnpm create-dev-user dev
MODEL_PROVIDER=mock pnpm dev
```

已有 `.env` 时保留原文件。`create-dev-user` 会创建开发账号并输出一次 token，`pnpm dev` 同时启动 API 和 worker；API 默认地址为 `http://localhost:8787`。iOS 模拟器可直接连接此地址。

上面的命令使用固定回复的 mock 模型，无需模型密钥。连接真实模型时，默认用本机的 OpenAI 兼容服务，例如 Ollama（`ollama pull qwen3:8b`），在 `server/.env` 中设置：

```dotenv
MODEL_PROVIDER=openai-compatible
OPENAI_COMPAT_BASE_URL=http://127.0.0.1:11434/v1
OPENAI_COMPAT_MODEL=qwen3:8b
MODEL_LOCAL_CONCURRENCY=1
MODEL_CLOUD_CONCURRENCY=0
MODEL_MOCK_CONCURRENCY=0
```

API 与 worker 通过 PostgreSQL 共用模型并发准入。同一 `OPENAI_COMPAT_BASE_URL` 的槽位共用 `MODEL_LOCAL_CONCURRENCY`（默认 1）；DeepSeek 与 mock 分别用 `MODEL_CLOUD_CONCURRENCY`、`MODEL_MOCK_CONCURRENCY`（默认 0，关闭准入且不访问准入表）。空位优先给聊天、同步记忆检索和本轮明确记忆保存；不抢占正在生成的后台调用。

也可以改用自带 key 的 DeepSeek（`MODEL_PROVIDER=deepseek`、`MAOMAO_DEEPSEEK_API_KEY=你的密钥`），或只给某个槽位换来源（如 `WORKER_PROVIDER=deepseek`）。`pnpm check:model` 检查连通，然后用 `pnpm dev` 启动。模型、数据库、身份与推送配置见 [server/.env.example](server/.env.example)，更多后端说明见 [server/README.md](server/README.md)。

#### 聊天走 DeepSeek、记忆走本机模型

在上面的本机配置基础上，设置 `CHAT_PROVIDER=deepseek`、`ROUTER_PROVIDER=deepseek`、`WORKER_PROVIDER=deepseek` 和 `MAOMAO_DEEPSEEK_API_KEY`，保留 `MODEL_PROVIDER=openai-compatible` 与 `OPENAI_COMPAT_MODEL`，不设置 `EXTRACT_PROVIDER`。聊天、路由和托付执行使用 DeepSeek；记忆提取、边界概括、召回扩词、日记读取与猫日记生成使用本机模型。每日猫日记的事件筛选仍属于 router 槽位。完整注释预设见 [server/.env.example](server/.env.example)。

`pnpm --dir server check:model` 会检查所有槽位用到的来源、模型与思考模式（相同组合只检查一次）。`model:setup` 更新本机模型时保留各槽位的 `*_PROVIDER` 与 `*_MODEL` 覆盖；已有覆盖请自行核对。此配置不代表记忆或日记绝不出本机：经许可选入聊天或托付上下文的内容仍可能发往 DeepSeek。

### 运行网页展示页

```bash
pnpm --dir web dev
```

打开 `http://localhost:5173` 查看小院，`/tuanzi.html` 为团子调试页。网页用于 3D 展示，不提供完整 App 的聊天和日记功能。

## 测试与构建

在 macOS 开发环境运行仓库检查：

```bash
sh tools/check_all.sh
```

包括仓库规范、跨端规则、iOS 逻辑测试、网页测试和前后端类型检查。后端集成测试另需一套已迁移的独立测试数据库，配置 `DATABASE_URL` 后执行：

```bash
MODEL_PROVIDER=mock pnpm --dir server test --maxWorkers=1
```

常用的单项命令：

```bash
pnpm --dir web typecheck
pnpm --dir web test:app
pnpm --dir web build
pnpm --dir server typecheck
(cd host && bun run typecheck && bun test)
# 自有评测（Bun 宿主，离线套件）
(cd host && bun run eval run --suite all --mode scripted)
```

`bun run eval` 也支持真实模型、可选语义裁判和运行对比，见 [评测说明](host/eval/README.md)。

iOS 增删源文件后，在 `ios/` 目录运行 `python3 generate_project.py` 更新工程；小院网页由 Xcode 构建阶段自动打包。版本号、跳过网页构建与归档命令见 [iOS 构建说明](ios/README.md#release-与-testflight-归档准备)。

## 目录结构

```text
.
├── ios/          SwiftUI App 与 Xcode 工程生成脚本
├── web/          3D 小院、团子运行时与网页展示页
├── host/         当前 Bun + SQLite 宿主、Agent、隐私隔离与自有评测
├── cloud/        云端控制面、模型网关与推送中继的开发实现
├── server/       旧版 Node.js / PostgreSQL 后端与迁移
├── desktop/macos/ macOS 菜单栏宿主、应用打包与备份恢复
├── assets/       3D 模型、美术源文件与资源工具
├── docs/         产品文档、架构决策与开发约定
├── outputs/      资源交付与验收记录
├── tools/        仓库检查与验证脚本
└── .githooks/    提交前检查
```

## 文档与开发约定

- [文档索引](docs/README.md)：当前决策、实施记录和验收证据。
- [产品文档](docs/产品/)：产品需求、页面清单和猫的个性设计。
- [iOS 开发说明](ios/README.md)、[当前宿主](host/README.md)、[旧版后端](server/README.md)、[macOS 宿主说明](desktop/macos/README.md)。
- [小院资源](assets/yard-3d/README.md)、[团子资源](assets/tuanzi-3d/README.md)：模型与资源的生成方式。
- [工作约定](docs/工作约定.md)、[AGENTS.md](AGENTS.md)：开发、资源验收和提交规则。

仓库是项目事实的唯一来源，历史交付与性能数据保留在对应文档中。开发使用独立 worktree，保持 main 干净；世界层以 3D 为准，旧 Swift 2D 层与逐帧素材已冻结。
