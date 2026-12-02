# Cattt 云端形态开发实现

本目录对应[双人 Personal Agent 与可控互通架构方案](../docs/方案/双人PersonalAgent与可控互通架构-方案-2026-11-30.md)的 Phase 5，复用 `host/` 业务代码，实现控制面、模型网关与推送中继的本机开发验证。

**当前边界**：控制面通过 `startConfiguredHost` 在同一进程内创建宿主实例，以家庭独立目录和 SQLite 文件分开数据；尚未接入真正的容器编排。`Dockerfile` 是单家庭容器镜像定义，不能据此认定已实现或验收线上容器隔离、生产运维与正式订阅服务。

| 档位 | 目标形态 | 当前代码入口 |
|---|---|---|
| `local_free` | 用户 Mac 运行宿主，局域网双人协作，用户自带模型 Key | `host/` + `desktop/macos/`，当前默认形态 |
| `cloud_byok` | 云端单家庭独立容器，用户自带模型 Key | `src/control-plane.ts`、`host/src/entitlements/crypto.ts`，本机实现与验证 |
| `cloud_managed` | 云端宿主及平台模型额度 | `src/managed-gateway.ts`、`host/src/llm/config.ts`，本机实现与验证 |

## 模块

- `src/control-plane.ts`：家庭宿主实例的创建、休眠、唤醒、请求代理及 SQLite 备份导出/回迁；目前不是容器调度器。
- `src/managed-gateway.ts`：OpenAI 兼容模型网关与 Token 计量，额度耗尽返回 `429 quota_exhausted`。
- `src/apns-relay.ts`：APNs 中继接口；真实凭据、设备投递和线上可用性仍需现场验证。
- `Dockerfile`：单家庭 Bun + SQLite 容器镜像定义，线上构建部署与隔离验收待完成。
