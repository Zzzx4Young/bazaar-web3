# Bazaar 前端

[English](README.md) | [中文](README.cn.md)

Bazaar Web3 的 Next.js 14 + React 18 + TypeScript 前端应用。页面通过同源 `/api` 代理访问独立后端（业务接口采用 POST-only 契约），商品、账户、订单和评价均来自 PostgreSQL；接口失败时直接展示错误，不回退到演示数据。

- **完整项目启动**：[根 README](../README.md)
- **接口契约**：[backend/openapi/alpha.json](../backend/openapi/alpha.json)

---

## 页面与能力

所有路由均带语言前缀 `/zh-CN` 或 `/en`：

| 路由 | 能力 |
|---|---|
| `/`、`/explore`、`/listing/[id]` | 精品市集浏览、关键词与分类筛选、跨币种排序、分页、结构化商品承诺展示、购买前确认与投诉 |
| `/login`、`/register`、`/publish`、`/me` | 密码 / Google OAuth / 邮箱验证码认证、SIWE 钱包登录、商品发布与管理、个人订单及管理员商品复核队列 |
| `/cart`、`/me/checkouts/[id]` | 2–5 件跨卖家购物车与逐件结账状态 |
| `/me/orders/[id]` | 付款、交付、验收、争议、退款、评价，以及按 `settlementMode` 区分的 Web3 托管面板 |
| `/seller/[id]`、`/admin/disputes` | 卖家主页（每页 18 件，数量以服务端 `total` 为准）与信誉、管理员争议裁决 |
| `/wallet/reauth` | Web3 钱包重新认证专用完成页 |
| `/favorites`、`/notifications` | 经后端核验的本地收藏；通知页明确标示未开放 |

---

## 客户端状态与策略

- **收藏**：ID 保存在 `localStorage`，经 `POST /api/listings/favorites/resolve` 核验（下架或失效商品不计入数量）。同组 ID 共享进行中请求，单批上限 100、并发上限 2 批（`src/lib/favorites-policy.ts`），页面离开时自动取消。
- **购物车**：按账户保存在 `sessionStorage`，数量上限集中于 `src/lib/cart-policy.ts`（与后端 OpenAPI 契约测试核对），提交后由后端原子建单。
- **订单轮询与幂等**：仅在已登录且页面可见时按 `src/lib/refresh-policy.ts` 轮询真实状态，慢读取期间跳过重叠轮询，切换路由或会话时取消旧请求并忽略迟到响应。客户端错误保留服务端错误码、HTTP 状态与 `requestId`，写命令按发起账户在 `sessionStorage` 复用 `Idempotency-Key`，避免跨账户串扰。
- **媒体与商品承诺**：商品卡片优先展示上传媒体，缺图或加载失败时显示类目占位图（无强制隐藏开关）。缺少结构化承诺的历史商品可浏览但禁用购买入口。聊天未接入后端，保持明确未开放状态。

---

## Web3 测试网页面（默认关闭）

当后端 `/api/web3/config` 返回 `enabled=true` 时启用：

- **商品定价**：`/publish` 仅对一次性数字文件展示可选 `BZTEST` 价格（正小数，最多 6 位小数；中英文明确标注测试资产、无真实资金且不做汇率换算）。
- **钱包身份与收款确认**：`/me` 支持 EOA 连接、独立密码/邮箱/Google 重新认证（通过 `/wallet/reauth` 完成）、钱包绑定/解绑与卖家收款确认。连接钱包不等同于认证；历史订单始终沿用原固定钱包。
- **托管订单面板**：`/me/orders/[id]` 按服务端 `settlementMode` 分离模拟结算与测试网托管。面板区分授权提交、授权上链、入金提交、交易上链与服务端最终核验，不凭拒签或超时推断付款失败，未知结果先核对再决定是否重试。下载、已签署补交版本与争议证据均通过服务端授权接口读取。

> **阶段边界**：本地全链路浏览器验收（真实 API/PG/Garage/Docker 检查器/Anvil）已覆盖主要路径；真实浏览器钱包扩展、生产 Google 凭据与公开 Sepolia 验收仍待完成。`viem` 版本与 `backend/` 保持一致。

---

## 本地开发

需要 **Node.js >= 22.12** 与 **npm 10.9.8**：

```bash
npm ci
npm run dev
```

- 默认访问 `http://localhost:3000/zh-CN`。
- `/api` 默认代理到 `BACKEND_ORIGIN`（默认 `http://127.0.0.1:3001`），后端的 `APP_ORIGIN` 须与浏览器访问的 origin 一致。每次 HTTP 尝试生成独立 `X-Request-Id` UUID，显式重试复用 `Idempotency-Key` 而不复用 HTTP ID；代理拒绝非法 `Connection` token（客户端返回 `400 INVALID_INPUT`，上游返回 `502 UNAVAILABLE`），正常应用错误继续透传。
- 登录表单不预填测试账号或密码。
- 生产构建：`npm run build && npm run start`。**构建或执行 Alpha/V2 浏览器验收前请先停止 `npm run dev`**，避免共用 `.next` 目录。
- 代码格式化：`npm run format`。

---

## 测试与浏览器验收

```bash
npm run check:frontend       # 类型检查、ESLint、Vitest 单测与生产构建
npm run test:e2e:alpha       # 隔离 PostgreSQL + Chromium Alpha 流程
npm run test:e2e:v2          # 隔离 200 商品 / 60 订单 V2 流程（产物写入 e2e-results-v2/）
npm run test:e2e:email       # 邮箱验证码注册与登录流程（需先启动 postgres-test）
npm run test:e2e:return-to   # 登录后站内跳转校验（模拟认证响应，无需数据库）
```

### Web3 浏览器 E2E
使用独立构建目录（`.next-t09` / `.next-t09-full`），不与 `.next` 冲突：

```bash
npm run test:e2e:web3              # API 与 EIP-1193 替身
npm run test:e2e:web3:local-chain  # 本地 Anvil 真实签名 + API 替身
npm run test:e2e:web3:full         # 本地全栈（真实 API、PG、Garage、Docker 检查器与 Anvil）
```

可通过环境变量指定证据输出目录：`T09_BROWSER_EVIDENCE_DIR`（`web3` / `web3:local-chain`）与 `T09_FULL_EVIDENCE_DIR`（`web3:full`）。
