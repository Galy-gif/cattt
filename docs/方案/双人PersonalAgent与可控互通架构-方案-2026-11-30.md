# 双人 Personal Agent 与可控互通架构 · 方案 · 2026-11-30

状态：**已批准（见 [决策记录](../决策/2026-11-30-双人PersonalAgent与可控互通.md)）；Phase 1–5 全部五个阶段（可见性隔离地基、自主三路桥接路由、系统日历与结构化邮箱连接器、Notion/飞书/MCP 扩展连接器、云端托管与三档计费架构）已完成代码实现并通过本机全栈自动化验证。真实大模型实评、实体双 Mac + 双真机现场联调、线上容器部署与后置的「主动兴趣内容发现专项」待后续推进。**

本文承接 2026-11-30 产品定位与架构讨论，基于当前仓库中已经落地的 Bun + SQLite + API v2 共享版底座（`host/`、`ios/`、`desktop/macos/`、`web/`），给出一套**可直接分阶段实施的技术与产品落地计划**。

> **关于主动内容发现（后置专项）**：用户明确提出“Personal Agent 主动发消息、发可能感兴趣的内容”仍是产品核心，但其具体内容源、推荐触发策略与质量门禁本轮**后置另议**。本方案会在架构上完整保留并打通 `ReportRouter`、注意力预算与推送链路，不削弱、不砍掉主动发消息底座，为后续接入预留清晰接口。

---

## 一、产品定位与核心边界（对齐稿）

### 1.1 一句话定位

**Cattt 首先是一个有温度、能陪你处理工作与生活的 Personal Agent（团子），其次是能在可控边界内连接现实伴侣的双人共享 Agent。**

- **区别于 ChatGPT / Grok Bot**：通用聊天机器人把人留在“一人一 AI”的冷冰冰孤岛里——AI 越懂你，你与现实中的伴侣反而越割裂。Cattt 在保留个人高频工作/学习/深层倾诉与主动触达能力的同时，允许你用极轻的「可见 / 不可见」边界，把一部分状态、兴趣、想法与共同事项自然桥接给现实里的伴侣。
- **区别于娱乐化双人陪伴 App**：不做打麻将、狼人杀、多人社交或打卡养成，核心留存来自“这只猫本来就是我日常离不开的 Personal Agent，同时还柔和地连着另一个人”。
- **目标群体**：**共居/高频联结的职场情侣与伴侣**，且**至少一方是高频使用 AI 处理工作的重度用户**（允许“一重一轻”不对称使用：重度一方按需配置模型与连接器，另一方零门槛通过手机与 3D 团子自然互动）。
- **连接器原则**：日历、邮箱、Notion、飞书等外部工具**完全由用户自选**——可以全连、单选某个空间连，也可以**一个都不连**；0 连接状态下，Personal Agent 与双人互通核心体验完整成立。

### 1.2 三档商业与部署形态（同一套 `host/` 代码支撑）

| 档位 | 运行形态 | 模型来源 | 核心适用人群与定位 |
|---|---|---|---|
| **1. 免费本地版** | 用户自己的 Mac 运行 `CatttBunHost`，iPhone 局域网连接，两台 Mac 局域网 mTLS 同步 | 用户自带 API Key（DeepSeek / OpenAI 兼容）或本机 Ollama | 零边际成本，筛选极客/AI 重度种子用户，完整开放全部功能 |
| **2. 云端托管版（BYOK）** | 平台提供专属常驻云端宿主与跨网中继，解决白天上班不同局域网、Mac 休眠与 7×24 监听问题 | 用户继续自带喜欢的模型 API Key（加密托管） | 解决工作与生活跨网实时互通、后台监听与远程推送的刚需付费层 |
| **3. 全打包订阅版** | 云端托管宿主 + 平台统一路由的模型 Token 额度打包，开箱即用 | 平台统一提供并按槽位计量 | 面向愿意为省心付费、不想管 Key 与账单的职场伴侣 |

---

## 二、对现有决策的修订清单（批准后写入 `docs/决策/`）

按 [工作约定](../工作约定.md#真相源)“已定之事要推翻或扩展必须显式指明”的原则，本方案若获批准，将修订以下既有约束：

| 既有文档与条款 | 原约定 | 本方案拟修订为 | 原因 |
|---|---|---|---|
| [2026-11-22 情侣共享](../决策/2026-11-22-情侣共享与整体重构.md) 已定第 2 条 | 两人之间不设隐私隔离；伴侣单聊不在界面展示，但两台 Mac 存全量副本 | 单聊消息、个人记忆、日记与外部数据源引入显式 `visibility`（`private` / `shared`）；**`private` 升级为真实隔离边界**（不进入跨机复制日志，不进入对方及群聊模型上下文） | 支撑“输入框可见/不可见开关”与“一个人的深层倾诉/工作私域绝对隔绝”的用户信任前提 |
| [2026-11-22 情侣共享](../决策/2026-11-22-情侣共享与整体重构.md) 七项默认值第 5 条 | 转告默认发到对方单聊，仅支持显式 `帮我转告：` | 保留显式转告与每日限额；新增**团子自主三路桥接路由**（`group` / `partner_direct` / `silent`），仅作用于 `visibility = shared` 的内容 | 区分“旅游/共同安排进群 @对方协商”与“心情不好/单向体贴私发对方单聊” |
| [2026-11-10 异步 Agent 方案](../方案/团子异步Agent与后端架构-方案-2026-11-10.md) 第 2 节 & [2026-11-22 架构方案](../方案/情侣共享团子目标架构-方案-2026-11-22.md) 第一节 | 不做外部日历、邮箱、文档等工具接入 | 开放**用户自选的可选连接器框架**（默认全部关闭，可 0 连接使用），以 L1 私密原文 / L2 脱敏状态 / L3 共享事实分层处理 | 打通“从一个人工作到双方生活”的真实信息入口，同时避免盲扫污染与企业合规风险 |
| [2026-11-19 本地优先](../决策/2026-11-19-本地优先.md) 第 1 条 & `2026-11-22` 第 9 条 | 仅在用户自己的 Mac 运行，不提供托管服务 | 升级为**本地免费版 + 云端托管 BYOK 版 + 云端 Token 打包版**三档并存；本地免费版继续作为一等公民完整维护 | 支撑三档商业模式及白天跨网、合盖在线的 Personal Agent 刚需 |
| [产品需求-方向草案v0.2.md](../产品/产品需求-方向草案v0.2.md) 11-30 末节 | 偏重爱猫/云养猫情侣切口 | 更新为“先是 Personal Agent，再连接现实伴侣”的双层定位与职场伴侣人群 | 对齐最新产品定位，避免落入娱乐化陪伴赛道 |

> **继续严格保留不变的底线**：3D 小院为准线（2D 冻结）、SuperAgent 风格的 `triggers → decisions → tickets → runs/run_steps → worker_reports → Router 唯一发布出口`、自研 `llm/` 循环与四槽位模型分工、来源追溯与撤回阻断、无打卡/无等级/无连续天数/无负罪感留存。

---

## 三、总体技术架构

在现有 `host/src/` 模块边界之上，增量叠加四块核心能力：**可见性隔离层（Visibility）**、**自主桥接路由层（Bridge Router）**、**可选连接器层（Connectors）** 与 **多形态运行时适配层（Cloud / Managed Gateway）**。

```mermaid
flowchart TD
    subgraph Client["iOS / macOS 原生客户端（3D 小院 + 单聊/群聊 + 连接器设置）"]
        Input["输入框（带「可见 / 不可见」切换）"]
        ConnUI["可选连接器配置（默认全关，用户自选）"]
        Yard["3D 团子小院 & 信箱"]
    end

    subgraph Host["统一 Cattt Host（Bun + Hono + SQLite WAL）"]
        GW["Gateway（API v2 / SSE / Entitlements）"]
        VisGate["Visibility 隔离门（private 不进跨机日志与对方上下文）"]
        Ctx["context/（按受众装配：本人私有 + 共享 L2 脱敏 + 共享 L3 事实）"]
        Turn["TurnRunner & llm/tool-loop（Personal Agent 聊天 + 个人工具）"]
        Bridge["Bridge Router（共享内容三路裁决：group / partner_direct / silent）"]
        Report["ReportRouter（唯一发布出口：新鲜度/撤回/边界/频控/轻确认）"]
        Conn["connectors/（只读/受控写：系统日历 / 邮箱 / Notion / 飞书 / MCP）"]
        Store["store/（SQLite WAL + 本地 L1 私密表 + 可复制共享表）"]
        LLM["llm/（BYOK / 本机 Ollama / Managed Token Gateway）"]
    end

    subgraph Sync["Transport 抽象层"]
        LAN["免费版：局域网 mTLS + Bonjour"]
        Cloud["付费版：云端常驻宿主 + 公网 TLS / APNs"]
    end

    Input --> GW
    ConnUI --> GW
    GW --> VisGate --> Store
    Store --> Ctx --> Turn --> LLM
    Conn -->|"L1 私有入库；仅可见源派生 L2/L3"| Store
    Store -->|"仅 shared 内容触发"| Bridge --> Report
    Report -->|"群聊协商 / 私聊关照 / 主动消息 / 信箱"| GW
    GW --> Yard
    Store <-->|"仅复制 shared 变更"| Sync
```

---

## 四、核心模块详细设计

### 4.1 可见性隔离模型（Visibility：输入框「可见 / 不可见」+ L1 / L2 / L3 分层）

把复杂的权限收敛为用户可一眼理解的二元状态，再在后端用确定性硬门守住三层数据流：

1. **交互语义**
   - **「我们仨」群聊**：消息固定为 `visibility = "shared"`，不显示切换按钮。
   - **「我和团子」单聊**：输入框左侧放置轻量胶囊按钮，在 `仅自己（private）` 与 `可互通（shared）` 之间一键切换（形态对标“深度思考 / Auto”开关）。
   - **单聊默认态**：默认 `private`（确保用户随时倾诉深层隐私零心理负担）；同时在个人设置中允许重度用户改设“单聊默认开启可互通”，开启时界面给清晰常驻标识。
   - **事后改判**：用户可对单条单聊消息、单条记忆或单篇日记随时做 `shared → private` 降级（或 `private → shared` 升级）。降级时自动向伴侣宿主下发同步墓碑（tombstone），复用现有 `knowledgeSourceWithdrawals` 链路立即清除对方副本中的对应投影并阻断后续召回。

2. **Schema 增量（`host/src/store/schema/`）**
   - `conversations.ts` 的 `messages` 表新增：
     - `visibility: text("visibility", { enum: ["private", "shared"] }).notNull().default("private")`（群聊写入时硬校验必为 `"shared"`）。
   - `knowledge.ts` 的 `memories`、`memoryBlocks` 表新增：
     - `visibility: text("visibility", { enum: ["private", "shared"] }).notNull().default("private")`（由 `sourceMessage` 继承；**提取器绝不允许把 `private` 来源自动升级为 `shared`**）。
     - `sharingTier: text("sharing_tier", { enum: ["raw", "redacted", "shared_fact"] }).notNull().default("raw")`（标记属于 L1 原文、L2 脱敏认知还是 L3 共享事实）。
   - `diary.ts` 的 `diaryEntries` 保持 `catAllowed`（是否给团子看），另增 `visibility: "private" | "shared"`（默认 `"private"`；只有 `catAllowed = true && visibility = "shared"` 的日记才允许进入双人共享上下文）。

3. **两道代码硬门（不靠 Prompt 承诺）**
   - **硬门 A（复制隔离，`host/src/store/replication.ts` & `replica-records.ts`）**：
     - 写入 `messages` / `memories` / `diary_entries` / `connector_raw_items` 时，凡 `visibility === "private"` 的行**不写入 `change_log`**，也不出现在 `snapshotRows` 中。
     - 效果：在免费双 Mac 版里，私人单聊与私密记忆**物理上不会复制到另一台 Mac**；在云端托管版里，按 `member_id` 作用域严格隔离查询（并可按成员独立加密字段）。
     - 降级 `shared → private` 时，向 `change_log` 追加一条面向对端的 `visibility_revoked` 墓碑事件，对端接收后逻辑删除/清空本地对应共享投影。
   - **硬门 B（模型上下文装配隔离，`host/src/context/knowledge.ts` & `policy.ts`）**：
     - `recallKnowledge` 显式传入 `audienceMemberIds`：
       - 本人单聊（`audience = [A]`）：可召回 `A 的 private` + `家庭全部 shared`（含 B 开放给共享层的 L2/L3）；**严禁出现 `B 的 private`**。
       - 伴侣单聊（`audience = [B]`）或群聊（`audience = [A, B]`）：过滤条件硬编码 `visibility = 'shared' OR sourceMemberId = currentOnlyAudience`，确保任何一方的 `private` 记忆在排序打分前就被剔除。
     - 配套评测：在 `host/eval/` 增加「私密泄露零容忍套件」（30+ 用例，验证 `private` 消息、情绪、工作机密在伴侣单聊与群聊的 0 泄露率）。

---

### 4.2 自主桥接路由引擎（Bridge Router：私发单聊 vs 群聊 @对方 vs 沉默）

现有 `host/src/relay/` 只支持 `^帮我(紧急)?转告：` 的显式前缀，且目标写死为“对方单聊”。本方案将其升级为 **Bridge Router**，挂入现有 `ReportRouter` 的扫描与发布复核管线，保持“**只有前台团子统一开口**”的既有架构原则。

#### 1. 触发准入（确定性硬门，先于模型）
一条消息或连接器变化进入 Bridge 评估，必须同时满足：
- 来源 `visibility === "shared"` 且未被撤回/删除；
- 未命中 `forbidsRelay(text)`（“别告诉 TA”等口头禁令一票否决）；
- 来源属于单聊或个人连接器（原本就发在「我们仨」群聊的无需再桥接）；
- 家庭已有第二位活跃成员；
- 未超当日自动桥接预算且未在对方安静时段（紧急或明确共享冲突另计冷却）。

#### 2. 三路路由判定规则（Router 模型结构化输出 + 代码复核）

Router 读取固定快照（当前消息/事件 + 最近 6 轮摘要 + 未结束共享事项清单 + 双方当日已触发桥接计数），输出结构化裁决 `BridgeDecision`：

```ts
type BridgeDecision = {
  route: "group" | "partner_direct" | "silent";
  category:
    | "shared_plan"        // 共同出行/约会/周末/大件采购意向
    | "schedule_conflict"  // 日历/行程变动影响共同安排
    | "emotional_care"     // 情绪低落、工作高压、需要现实关怀
    | "interest_spark"     // 共同兴趣交集、礼物/想做的事线索
    | "status_heads_up";   // 单向状态知会（如今晚加班晚归）
  confirmation: "none" | "light_ask";
  target_ticket_id?: string; // 若关联已有共享事项，直接附着
  draft_summary: string;     // 脱敏、克制、署名来源的表达要点（≤120字）
  reason: string;
};
```

**确定性路由复核规则（代码强约束模型输出）：**
- **路由到 `group`（「我们仨」群聊 + `@对方`）**：
  - `category` 为 `shared_plan`、`schedule_conflict` 或关联已有共享 `ticket_id`；
  - 复用 `host/src/group-sends/` 与群聊发布租约写入群聊，附带 `@伴侣姓名` 提及元数据，并可自动创建或附着到对应的共享 `ticket`（支持后续双方继续补条件、改期、取消）。
- **路由到 `partner_direct`（私发给对方单聊）**：
  - `category` 为 `emotional_care`、`interest_spark`、`status_heads_up`；
  - 复用 `host/src/relay/` 的 `relayGrants → peer-behavior → relayPublications` 投递到对方宿主；
  - **强脱敏约束**：如来源含工作细节或私密具体事件，仅传递状态与关照意图（L2），不搬运原文细节；始终署名来源成员。
- **路由到 `silent`（仅留共享记忆，不主动发消息）**：
  - 信息虽为 `shared`，但当下无紧迫动作需求、已有相似桥接在冷却期内、或置信度低于阈值。

#### 3. 轻量确认与防打扰机制（回应“可以轻确认，但别太频繁”）
- **明确口头覆盖优先**：用户说“在群里跟 TA 说”直接走 `group`，“悄悄告诉 TA”直接走 `partner_direct`，均 `confirmation = "none"`。
- **低频默认直发 + 仅模糊高敏偶发轻问**：
  - `shared_plan` / `schedule_conflict`（且已点亮「可见」）：直接走 `group`，不反问；
  - `emotional_care` / `interest_spark`：单独设严格低频配额（例如**每人每天自动情绪/线索桥接上限 1 条**，独立于显式 `帮我转告` 的 3 条/天）；
  - 仅当 `category === "emotional_care"` 且模型判定边界模糊（且过去 72 小时内未向该用户发起过轻确认）时，才设为 `light_ask`：在单聊回复末尾附一句自然询问（写入 `bridge_proposals` 表，状态 `awaiting_confirmation`，附轻量“悄悄提一句 / 先不用”快捷操作；忽略 6 小时自动静默过期，绝不追问）。
- **新增表**：`bridge_proposals`（记录来源、裁决路由、状态 `pending / awaiting_confirmation / dispatched / dropped / expired`、关联 `ticket_id` 或 `relay_grant_id`、幂等键与冷却时间戳）。

---

### 4.3 可选连接器框架（`host/src/connectors/`：用户完全自选，0 连接可用）

#### 1. 核心架构原则
- **零强制依赖**：新用户不连任何应用时，所有聊天、记忆、异步托付、双人桥接与 3D 小院 100% 正常工作。
- **按应用、按空间自选授权**：每个连接器独立开关，且必须绑定到**最小白名单范围**（指定日历组 / 指定邮件分类规则 / 指定 Notion Page 或 Database / 指定飞书文件夹），绝不做整库无脑全量同步。
- **L1 → L2 → L3 分层落盘**：

| 数据层 | 存储表 | 是否跨人复制 | 谁能看 / 怎么用 |
|---|---|---|---|
| **L1 原始项** | `connector_raw_items` | **永不复制**（仅留本人宿主） | 仅本人单聊 Personal Agent 工具按需检索，对方永远看不到原始邮件/文档/工作日程详情 |
| **L2 脱敏状态** | `connector_signals` | 仅当该源设为 `shared` 时复制 | 只存结构化脱敏信号（如 `busy_window: 18:30-20:00`、`travel_window`、`workload: high`），供团子做排期、冲突检查和回答“TA 几点空” |
| **L3 共享事实** | `memories` / `tickets` | 仅当该源设为 `shared` 且归属共同生活时复制 | 机票/酒店/退改截止日/共同账单/共同行程节点，挂进「我们仨」共享记忆或共同 `ticket` |

#### 2. 统一适配器接口（`host/src/connectors/types.ts`）

```ts
export type ConnectorKind =
  | "apple_calendar"
  | "google_calendar"
  | "email_imap"
  | "email_oauth"
  | "notion"
  | "feishu"
  | "mcp_custom";

export interface ConnectorAdapter {
  readonly kind: ConnectorKind;
  /** 同步增量：只产出 L1 原始记录，不直接发消息或写记忆 */
  sync(account: ConnectorAccount, cursor: string | null, signal: AbortSignal): Promise<{
    items: RawConnectorItem[];
    nextCursor: string | null;
  }>;
  /** 可选：作为 Personal Agent 的白名单工具在 tool-loop 中按需查询或受控写入 */
  tools?(account: ConnectorAccount): ToolRegistry;
}
```

#### 3. 推荐接入分批策略（先低摩擦高价值，再扩展重度生态）
- **第一批（最稳、覆盖面最大、零企业审核卡点）**：
  1. **系统日历（macOS / iOS EventKit + CalDAV）**：职场人本来就可以把飞书、钉钉、公司 Exchange、Google 日历订阅到系统日历。先接这一口，立刻打通“个人工作日程 → 双方共同日程冲突检测 + 脱敏忙闲查询”，**无需先啃飞书企业管理员审批**。
  2. **邮箱（IMAP / OAuth 白名单解析器）**：先支持按发件人/主题白名单解析**差旅（机票/高铁/酒店）、账单、预约、快递**等结构化邮件（支持本地 extract 模型抽取，避免把私人邮件发给第三方云模型）。
- **第二批（服务高频用 AI 工作的重度用户）**：
  3. **Notion（白名单 Page / Database 绑定）**：绑定个人工作区指定页（`private`）或两人共享生活页（`shared`），供 Personal Agent 在聊天/托付中检索与追加整理结果。
  4. **飞书（文档/日历开放能力）**：作为可选插件，支持个人空间或已获批企业空间绑定指定文档/日历。
  5. **通用 MCP Client 接入层（`mcp_custom`）**：复用自研 `host/src/llm/tool-loop.ts` 的工具校验与有界修正机制，允许重度用户在设置里挂载外部 MCP Server（读工具默认放行、写工具强制显式确认），把长尾工具需求交给生态，不拖慢主线开发。

#### 4. 新表设计（`host/src/store/schema/connectors.ts`）
- `connector_accounts`（本机/本人私有，不复制）：`id, member_id, kind, display_name, scope_config_json, visibility_mode('private'|'shared_redacted'|'shared_facts'), encrypted_credentials, sync_cursor, status, last_synced_at`
- `connector_raw_items`（L1，不复制）：`id, account_id, member_id, external_id, item_kind, title, body_text, start_at, end_at, metadata_json, content_hash, updated_at`
- `connector_signals`（L2，按 `visibility_mode` 决定是否进入 `change_log`）：`id, household_id, member_id, source_account_id, signal_kind('busy_window'|'travel'|'deadline'|'bill'), starts_at, ends_at, redacted_label, visibility`

---

### 4.4 Personal Agent 核心增强与客户端交互变更

#### 1. `host/` 运行时与工具循环增强
- **个人工具与共享工具分清权限**（`host/src/turns/chat-replier.ts` + `host/src/llm/tool-loop.ts`）：
  - 在本人单聊中，团子除了现有的 `tickets` 工具（`schedule_followup`、`start_errand`、`update_ticket`、`cancel_ticket`）和 `yard` 工具，还可按需调用本人已授权连接器的只读查询工具（如 `query_my_calendar`、`search_my_bound_notes`、`lookup_order_email`）。
  - 在「我们仨」群聊中，团子只暴露双方共享范围内的工具（如 `check_couple_availability` 仅返回脱敏忙闲交集、`lookup_shared_ticket_facts`、`propose_shared_event`）。
- **主动消息底座完整保留**：
  - `host/src/inference/` 与 `host/src/router/index.ts`（`ReportRouter`）新增统一的主动事件源类型 `connector_conflict`（日历/订单变动触发）和预留槽位 `proactive_interest`（个人兴趣/主动发现，**具体策略后置专项补齐**），统一走 `gate() → attention_budget → quiet_hours → publisher` 出口。

#### 2. API v2 增量契约（向后兼容扩展）
- `POST /v2/conversations/:id/messages`：请求体新增可选字段 `visibility?: "private" | "shared"`（单聊未传时取该成员默认配置；群聊强制 `"shared"`）。
- `PATCH /v2/messages/:id/visibility` & `PATCH /v2/memories/:id/visibility`：支持事后在 `private` / `shared` 之间切换（降级时立即撤回共享副本与召回）。
- `GET /v2/bridge/proposals` & `POST /v2/bridge/proposals/:id/respond`：查询与回应团子的偶发轻确认提议（`confirm` / `dismiss`）。
- `GET/POST/PATCH/DELETE /v2/connectors` & `POST /v2/connectors/:id/sync`：管理本人可选连接器、白名单范围、可见性模式与手动触发同步。
- `GET /v2/entitlements`：返回当前家庭部署模式（`local_free` / `cloud_byok` / `cloud_managed`）与额度/同步状态。

#### 3. iOS & macOS 客户端改动（改动前须遵循 `maomao-ui` 技能检查表）
- **聊天输入框**（`ios/Maomao/Features/Chat/ChatView.swift`、`desktop/macos/Sources/HostCore/BunDesktopChatPanel.swift`）：
  - 单聊输入框增加一个极简「仅自己 / 可互通」胶囊切换键（图标+短标签），状态清晰但不抢视觉；群聊不显示。
  - 消息气泡对已设为“可互通”的单聊消息显示极微弱的角标，长按菜单支持“改为仅自己可见 / 撤回共享”。
- **偶发轻确认条**：当 `bridge_proposals` 处于 `awaiting_confirmation` 时，在团子对应回复下方呈现一张紧凑的无压操作卡（“悄悄跟 TA 提一句” / “先不用”），不弹窗打断。
- **连接器设置页**（收进“我的 → 连接与工具” / macOS 宿主设置）：卡片式列出可选应用（系统日历、邮箱、Notion、飞书、自定义 MCP），全部默认未连接，标明“可选，一个不连也能完整使用”，每个卡片内独立选白名单范围与「仅自己 / 脱敏互通 / 共享生活事实」。

---

### 4.5 三档部署与商业化技术架构（一套代码跑三档）

核心原则：**不维护本地版与云端版两套业务代码**。当前 `host/` 是单进程 Bun + SQLite WAL，天然适合 **单家庭单实例（Single-Tenant per Household）** 隔离部署：

```mermaid
flowchart LR
    subgraph T1["档位 1：免费本地版（Local + LAN + BYOK）"]
        M1["成员 A Mac（CatttBunHost）"] <-->|"mTLS + Bonjour"| M2["成员 B Mac（CatttBunHost）"]
    end

    subgraph T2["档位 2：云端托管版（Cloud + BYOK）"]
        Dev2["两部 iPhone / 两台 Mac（纯客户端模式）"] -->|"HTTPS / SSE / APNs"| GW2["Cloud Control Plane（鉴权/计费/路由）"]
        GW2 --> Pod2["专属 Household Pod（同款 Bun Host + 持久卷 SQLite）"]
        Pod2 -->|"成员加密 BYOK Key"| ExtLLM["用户自选模型 API"]
    end

    subgraph T3["档位 3：全打包订阅版（Cloud + Token）"]
        Dev3["两部 iPhone / 两台 Mac"] --> GW3["Cloud Control Plane"]
        GW3 --> Pod3["专属 Household Pod"]
        Pod3 -->|"带家庭/成员配额令牌"| MGW["Managed Model Gateway（多模型路由 + 计量计费）"]
    end
```

1. **为什么选“每家庭一个独立容器 + 专属 SQLite 卷”（而不是重写成大一统多租户 PG）**：
   - 复用 100% 现有 `host/` 代码、Drizzle SQLite schema、备份恢复与评测套件；
   - 天然物理级家庭隔离，极大降低跨家庭数据串库风险；
   - 支持用户随时把云端 SQLite 备份一键导出回本地 Mac（真正做到数据主权可进可退，对重度 AI 用户极具说服力）。
2. **云端需要新增的轻量周边服务（独立于 `host/` 核心业务，放在新目录 `cloud/`）**：
   - **Control Plane（鉴权、订阅、实例调度）**：Apple/邮箱登录、订阅/套餐状态（App Store IAP / Stripe）、家庭实例启停与休眠唤醒（按需冷启动 < 1s，复用 Bun 启动速度优势）。
   - **BYOK 密钥信封加密**：档位 2 中用户的 API Key 用 KMS 派生的独立密钥加密落盘，仅在内存中解密给 `llm/` 调用，不记日志。
   - **Managed Model Gateway（档位 3）**：在 `host/src/llm/config.ts` 新增 `MODEL_PROVIDER = "managed"` 槽位来源，统一代理请求到平台池化的模型供应商，实时扣减家庭月度/日度额度，复用 `model_calls` 账本做对账与成本分析。
   - **APNs 统一推送网关**：解决档位 2/3 在无 Mac 在线时，团子主动发消息、桥接转告与日程冲突提醒直达两部 iPhone。

---

## 五、分阶段实施路线与验收门禁

为避免一口吃成胖子、同时保证每个阶段都能真机试用并验证核心假设，拆为五个可独立交付的阶段：

| 阶段 | 核心交付 | 主要改动范围 | 必须通过的验收门禁 |
|---|---|---|---|
| **Phase 1：可见性隔离地基** | `visibility` 字段与迁移；单聊「仅自己 / 可互通」开关；`private` 不进 `change_log` 与对方上下文；事后降级撤回墓碑 | `host/src/store/`、`host/src/context/`、`host/src/conversations/`、`ios/`、`desktop/macos/`、`host/eval/` | 1. 现有全部单测与 `sh tools/check_all.sh` 通过；<br>2. 新增 `host/eval/` 私密隔离套件 **0 泄露**；<br>3. 双 Mac 同机实测：`private` 消息在对端 SQLite 中不存在，`shared → private` 降级后对端投影清除 |
| **Phase 2：自主三路桥接路由（Bridge Router）** | `bridge_proposals` 与 Router 三路裁决（`group` / `partner_direct` / `silent`）；群聊 `@对方` 附着共享 Ticket；情绪类低频直发 + 偶发轻确认卡；口头指令覆盖 | `host/src/relay/`、`host/src/router/`、`host/src/group-sends/`、`host/src/store/`、`ios/`、`desktop/macos/` | 1. 真实模型评测集覆盖 20+ 场景（旅游意向进群、情绪低落私发、普通碎碎念沉默、口头禁令拦截），路由准确率与零越界达标；<br>2. 同源事件重复触发只发布一次；<br>3. 轻确认 72h 冷却生效、不反复弹窗 |
| **Phase 3：可选连接器框架 + 首批接入（日历 & 结构化邮箱）** | `connectors/` 统一接口；L1/L2/L3 分层表；macOS/iOS 系统日历接入（读忙闲 + 写回确认日程）；IMAP/OAuth 结构化邮件解析；冲突检测触发共同事项重排 | `host/src/connectors/`、`host/src/turns/`、`host/src/router/`、`ios/`、`desktop/macos/` | 1. 0 连接器状态下全流程零回归；<br>2. 日历临时加会 → 仅向本人暴露详情、向伴侣只出脱敏忙闲 → 经确认更新双方日程闭环跑通；<br>3. L1 原始邮件/会议标题经自动化断言 0 流入对端库与伴侣上下文 |
| **Phase 4：重度扩展连接器（Notion / 飞书 / MCP）** | Notion 白名单页绑定、飞书可选插件、通用 `mcp_custom` Client 接入层（读白名单 + 写操作显式确认） | `host/src/connectors/`、`host/src/llm/tool-loop.ts`、`desktop/macos/` 设置页 | 1. 仅检索白名单绑定空间，不产生全库检索与 Token 失控；<br>2. 外部 MCP 写工具未经用户确认不得执行；<br>3. 工具出错走现有有界修正与降级 |
| **Phase 5：云端托管与三档计费上线** | `cloud/` 控制面与单家庭 Bun 容器编排；跨网 HTTPS/SSE 接入；BYOK 信封加密；`managed` 模型网关与配额计量；统一 APNs 推送 | `cloud/`、`host/src/llm/`、`host/src/push/`、`ios/`、`desktop/macos/` 连接切换 | 1. 本地免费版与云端版一键备份/迁移无数据丢失；<br>2. 外网蜂窝网络下双人实时联动、合盖后日程冲突与主动消息经 APNs 正常送达；<br>3. 档位 3 配额耗尽平滑降级与账本核对一致 |

> **主动消息 / 兴趣内容发现（后置专项）**：在 Phase 2 完成后即可随时并行启动专项设计，直接挂入已预留的 `proactive_interest` 事件源与 `ReportRouter` 出口，不阻塞 Phase 1–3。

---

## 六、待评审拍板点（确认后即写入决策并进入 Phase 1 实施）

开始改代码前，请确认以下 5 项默认值（可逐条同意或修改）：

1. **单聊「可见 / 不可见」默认态**：推荐默认 `不可见（private）`，用户点亮按钮或切到“默认自动互通”偏好后才进入共享层。是否同意？
2. **私密隔离强度**：推荐按本方案升级为**真实数据与复制隔离**（`private` 不复制到另一台 Mac，也不进入对方上下文），正式修订 2026-11-22“两人无隐私隔离”的旧决定。是否同意？
3. **自动情绪/线索桥接的每日上限与轻确认冷却**：推荐自动情绪/兴趣私聊桥接默认**每人每天最多 1 条**（与显式 `帮我转告` 的 3 条分开计），模糊边界的轻确认至少间隔 **72 小时**，避免打扰。是否同意？
4. **首批连接器顺序**：推荐 Phase 3 先落 **系统日历（天然覆盖已订阅的飞书/Google/Apple 日程）+ 结构化邮箱解析**，Phase 4 再接 **Notion 白名单页 + 飞书插件 + 通用 MCP**。是否同意？
5. **首批启动范围**：是否批准**先按顺序启动 Phase 1（可见性隔离地基）和 Phase 2（自主三路桥接路由）**，在本机和四设备验证通过后再进入 Phase 3 连接器与 Phase 5 云端托管？
