# Cattt Cloud Control Plane & Single-Tenant Household Pods

本目录实现 [双人 Personal Agent 与可控互通架构方案](../docs/方案/双人PersonalAgent与可控互通架构-方案-2026-11-30.md) 中的 **Phase 5 云端托管与三档形态周边服务**，与 `host/` 核心业务保持严格解耦、100% 复用同一份 `host/` 代码：

| 档位 | 运行形态 | 对应组件 |
|---|---|---|
| `local_free` | 免费本地版：用户 Mac 运行 `CatttBunHost`，双 Mac 局域网 mTLS + BYOK | `host/` + `desktop/macos/`（默认） |
| `cloud_byok` | 云端托管 BYOK 版：每家庭独立容器 + 持久 SQLite 卷，用户自带加密 API Key | `cloud/src/control-plane.ts` + `host/src/entitlements/crypto.ts` |
| `cloud_managed` | 全打包订阅版：每家庭独立容器 + 平台统一路由模型网关与配额计量 | `cloud/src/managed-gateway.ts` + `host/src/llm/config.ts (MODEL_PROVIDER=managed)` |

## 模块说明

- `cloud/src/control-plane.ts`：单家庭独立 Pod 生命周期管理（创建、按需休眠、请求触发自动唤醒、`/h/:householdId/v2/*` 代理）与一键 SQLite 备份导出/回迁。
- `cloud/src/managed-gateway.ts`：档位 3 的 OpenAI 兼容模型路由与 Token 计量网关，额度耗尽返回 HTTP `429 quota_exhausted`。
- `cloud/src/apns-relay.ts`：无 Mac 在线时的统一 APNs 推送中继。
- `cloud/Dockerfile`：单家庭 Bun + SQLite 持久卷容器镜像定义。
