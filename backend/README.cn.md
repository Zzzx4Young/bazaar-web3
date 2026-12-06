# Bazaar 后端

[English](README.md) | [中文](README.cn.md)

Bazaar Web3 的独立 NestJS/Fastify + Prisma/PostgreSQL API 服务，负责认证、商品、媒体存储、单件与购物车订单、模拟结算、交付、争议与退款、卖家评价、审计日志，以及默认关闭的 Web3 测试网托管子系统。

- **接口契约**：[openapi/alpha.json](openapi/alpha.json)
- **完整项目启动**：[根 README](../README.md)
- **容量与高可用**：[CAPACITY.md](CAPACITY.md) · [STANDARDIZATION.md](STANDARDIZATION.md) · [infra/HA.md](../infra/HA.md)

---

## 快速启动

需要 **Node.js >= 22.12** 与 **npm 10.9.8**。完整本地开发建议直接运行根目录 `./start.sh` 或使用 `infra/compose.alpha.yaml`。

如需在宿主机单独启动（需先准备好持久 `bazaar_dev` 数据库、迁移凭据 `.tmp/i7-migrate.env` 和最小权限运行凭据 `.env`；切勿将管理员或迁移账号用作运行连接）：

```bash
npm ci
npm run build
env DATABASE_RUNTIME_ROLE=bazaar_runtime node --env-file-if-exists=.tmp/i7-migrate.env scripts/deploy-migrations.mjs
npm start
```

服务默认监听 `127.0.0.1:3001`。容器镜像构建与回滚步骤见本地 `docs/ops/api-deployment-runbook.md`。

---

## 运行配置

### HTTP、安全与健康检查
- **健康检查**：`POST /api/health/live`（进程存活）与 `POST /api/health/ready`（数据库就绪，拒绝备库或只读会话）。
- **请求安全**：浏览器请求须匹配 `APP_ORIGIN`（默认 `http://localhost:3000`）；写请求须携带会话 Cookie 与 CSRF Token；所有响应附带 `X-Request-Id`。
- **限流与代理信任**：按 IP 和规范账号的 1 分钟限流计数由 PostgreSQL 原子维护（多实例共享）；每实例密码哈希并发上限为 2。`TRUSTED_PROXY_CIDRS` 默认关闭；Next.js `/api` rewrite 不会清洗 `X-Forwarded-For`，公网部署不可直接将其作为可信代理。

### 数据库与容错
- **连接方式**：通过 `DATABASE_URL` 或 `DATABASE_URL_FILE`（二选一互斥）配置。URL 中禁止携带 `statement_timeout`、`options`、`connectionTimeoutMillis`、`query_timeout`，超时策略统一由 `src/database/database-policy.ts` 控制。
- **连接池与准入**：
  - `DB_POOL_MAX`（默认 `5`，范围 `1–100`；500 req/s 主备故障矩阵需每实例 `10`，见 [CAPACITY.md](CAPACITY.md)）
  - `DB_CONNECT_TIMEOUT_MS`（`3000`）、`DB_IDLE_TIMEOUT_MS`（`10000`）、`DB_STATEMENT_TIMEOUT_MS`（`3000`）
  - `API_MAX_IN_FLIGHT`（默认 `200`，范围 `1–10000`；超额返回 `503 / OVERLOADED`、`retryable=true`）
- **故障处理**：数据库断连或主库降级只读时返回 `503 / DATABASE_UNAVAILABLE`（`retryable=true`），不泄露 SQL 或连接信息。写入重试须复用原 `Idempotency-Key`，幂等回放会经过同步提交屏障且不重复建单。

### 认证与身份
- **密码登录**：通过 `scripts/provision-accounts.mjs` 预置账户。
- **Google OAuth**：配置 `GOOGLE_CLIENT_ID` 与 `GOOGLE_CLIENT_SECRET_FILE`，并登记回调 `${APP_ORIGIN}/api/auth/google/callback`。身份按 `sub` 绑定，不按邮箱自动合并。
- **邮箱验证码**：6 位数字、5 分钟有效，HMAC-SHA256 存于 PostgreSQL。生产环境尚未接入发信服务（返回 `EMAIL_UNAVAILABLE`）；通过 `./start.sh` 启动的本地开发可使用本地收件箱取码：
  ```bash
  node scripts/read-dev-email-code.mjs --email your.name@gmail.com --purpose register # 可选 login | bind | wallet_reauth
  ```
- **身份一致性检查**：部署前或迁移后执行 `npm run auth:check-claims`，只读核对 `GmailClaim` 漂移（不输出地址或验证码）。

### 商品、媒体与定价
- **结构化商品承诺**：由 `LISTING_COMMITMENT_POLICY` 控制：
  - `compat`（默认）：兼容旧客户端省略 `commitment`，但商品标记为 `purchaseEligible=false`（`missing_commitment`），补全后方可下单。
  - `enforce`：新发布缺少承诺直接返回 `INVALID_INPUT`；回滚只需切回 `compat` 并重启。
  - 下单时将承诺写入不可变的 `OrderSnapshot`。
- **媒体存储（双 Garage）**：卖家上传至 `hot` 实例（服务端按实际字节校验）；已完成订单图片在 `ORDER_IMAGE_ARCHIVE_AFTER_DAYS`（默认 `90` 天，`ORDER_IMAGE_ARCHIVE_SCAN_SECONDS=60`）后经 `archive-worker` 或 `npm run archive:media`（`-- --loop`）归档至 `cold` 实例。本地双容器不代表跨故障域高可用。
- **定价与订单过期**：多币种排序使用真实 Coinbase 汇率快照（1 小时有效；需代理时在 Node >= 22.21 设置 `NODE_USE_ENV_PROXY=1`），单币种排序直接比较原始金额。超时 30 分钟的待付款 Alpha 订单每分钟自动扫描过期（每批 100 笔）并释放库存。

---

## 本机账户与 V2 数据

账户预置与种子写入均需迁移连接（`.tmp/i7-migrate.env`），且仅允许 loopback PostgreSQL：

```bash
# 预置账户（0600 权限 JSON：[{"loginName","displayName","password"}]，密码 15–128 字符）
SEED_ACCOUNTS_FILE=.tmp/accounts.json node --env-file-if-exists=.tmp/i7-migrate.env scripts/provision-accounts.mjs

# 重置密码并撤销旧会话（{"loginName","password"}）
SEED_ACCOUNTS_FILE=.tmp/reset.json node --env-file-if-exists=.tmp/i7-migrate.env scripts/provision-accounts.mjs --reset-password

# 写入 V2 测试数据（14 账户、200 商品、60 订单、3 组跨卖家购物车与评价）
V2_SEED_PASSWORD=<private-password> npm run seed:v2
```

旧版 V2 数据修复工具（默认预览，附加 `--apply` 执行）：
- `node --env-file-if-exists=.tmp/i7-migrate.env scripts/repair-v2-categories.mjs`
- `node --env-file-if-exists=.tmp/i7-migrate.env scripts/repair-v2-unreserved-orders.mjs`

---

## 数据库观察与测试

### 只读观察角色（`bazaar_observer`）
```bash
npm run db:observer:setup   # 本机首次初始化
npm run db:observer:grant   # 迁移后刷新 19 个脱敏视图
npm run db:psql             # 默认只读观察角色（可传 -- runtime 或 -- migrate）
```

### 基础验证
先在仓库根目录启动隔离测试库（`127.0.0.1:55432/bazaar_test`）：
```bash
sudo docker compose -f infra/compose.yaml --profile test up -d --wait postgres-test
```

在 `backend/` 下执行：
```bash
npm run check:backend                         # 构建、类型检查、Lint 与单元测试
node scripts/with-test-db.mjs npm run test:db # PostgreSQL 集成测试（随机隔离 schema）
```

### 容量与高可用验证
- `npm run test:capacity` / `npm run test:capacity:ha` — 负载与同步主备切换测试（见 [CAPACITY.md](CAPACITY.md)）。
- `npm run test:postgres-ha:auto` / `npm run test:postgres-ha:gateway` / `npm run test:watchdog:required` — Patroni 自动切换、双数据库代理故障与 watchdog 校验（见 [infra/HA.md](../infra/HA.md)）。

---

## Web3 测试网托管（默认关闭）

需显式配置后启用：`WEB3_ENABLED=1`、`WEB3_CHAIN_ID=11155111`（仅测试环境允许 `WEB3_PROFILE=local` / `31337`，拒绝主网）、`WEB3_TOKEN_ADDRESS`、`WEB3_ESCROW_ADDRESS`、两路独立 RPC（`WEB3_RPC_PRIMARY` / `WEB3_RPC_SECONDARY`）、`WEB3_SECURITY_LEDGER_ID`、`WEB3_SECURITY_LEDGER_URL_FILE`、`WEB3_PAYMENT_SIGNER_FILE`（`0600`）与 `WEB3_CHAIN_DEPLOYMENT_FILE`。

### 核心子系统
| 子系统 | 关键入口 | 核心规则与边界 |
|---|---|---|
| **钱包身份与收款确认** | `/api/auth/wallet/*`、`/api/web3/payout/confirm`、`/api/web3/payout/reconcile`、`/api/web3/listings/:id/price` | 双 RPC 校验 EOA；绑定/解绑与收款确认须独立重新认证（`password`/`google_oidc`/`email_code`）与专用 EIP-712 签名；SIWE 仅用于登录。 |
| **支付意图与链上索引** | `/api/web3/orders`、`/api/web3/payment-intents/*`、`scripts/run-chain-indexer.mjs` | 仅单件数字文件，支持独立 `BZTEST` 价格（uint256 最小单位，最多 6 位小数）。原子预留库存 + 不可变 `TestnetOrderSnapshot` + EIP-712 `PaymentPermit`；核对须基于共同 finalized 区块，不信任客户端自报链上状态。 |
| **私有文件与隔离检查** | `/api/web3/private-files/*`、`scripts/run-private-upload-gateway.mjs`、`scripts/run-file-check-worker.mjs`、`file-checker/` | 独立上传网关（Bearer token，拒绝 Cookie）。允许 PDF/PNG/JPEG（`20 MB`）与 ZIP（`500 MB`）；结构与 ClamAV 扫描在无网只读容器执行（`4 GB` 无 swap、`2.2 GB` tmpfs、`1` CPU、`32` PID、`120s` 超时，`checkConcurrency` 限制 1–2）。 |
| **独立安全账本、见证与恢复** | `security-ledger/`、`publication-outbox/`、`scripts/provision-wallet-ledger.mjs`、`scripts/provision-private-ledger.mjs`、`scripts/initialize-ledger-witness.mjs`、`scripts/run-checkpoint-publisher.mjs`、`scripts/backup-web3-state.mjs`、`scripts/restore-web3-state.mjs` | 钱包与私有文件生命周期账本独立于业务迁移和备份，由持久见证目录（`WEB3_SECURITY_WITNESS_DIR`）与 Ed25519 签名检查点防回退。支持 90/180 天保留、AES-256-GCM 加密备份（14 天到期）、隔离恢复与签名开放声明。注意：`run-checkpoint-publisher.mjs` 为独立托管守护进程，只要配置 `WEB3_PUBLICATION_CUSTODY_CONFIG_FILE` 且 `WEB3_ENABLED` 未设置或为 `'1'` 即会启动；如需在共享环境显式禁用，须设置 `WEB3_ENABLED=0`（任意非 `'1'` 值均以 `PUBLICATION_DAEMON_DISABLED` 拒绝启动）。 |

### 本地 Web3 验证
使用专用可销毁测试库（`bazaar-web3-web3-local`，端口 `55435`），不触碰 `5432` 开发库：

```bash
# 构建文件检查镜像（私有文件与全链路 E2E 必需）
sudo docker build -t bazaar-web3-private-check:t05 file-checker

# Web3 基础与支付意图集成测试
node scripts/with-web3-test-db.mjs node --test tests/web3-foundation.integration.mjs
node scripts/with-web3-test-db.mjs node --test --test-concurrency=1 tests/payment-intent.integration.mjs

# 本地全链路浏览器 E2E（真实 API、PG、Garage、Docker 检查器与本地 Anvil）
npm run test:e2e:web3:full

# 恢复发布与服务组合回归
npm run test:recovery:publication
npm run test:recovery:services
```

### 受保护恢复与请求追踪说明
- **两阶段受保护恢复**：配置签名钱包检查点时，旧 `--confirm-isolated-restore` 入口拒绝执行。须先执行 `--prepare-authorized-restore BACKUP_UUID PLAN_FILE UNSIGNED_FILE` 完成耗时恢复，再由保管身份审核并对原计划签发最长 300 秒、一次性、专用于 epoch 过渡的授权，最后执行 `--complete-authorized-restore RUN_UUID PLAN_FILE GRANT_FILE`。`WEB3_EPOCH_RESTORE_CONFIG_FILE` 仅包含恢复身份可读的绑定配置（不含保管私钥）；消费证明通过可信监督进程预连接的继承 `fd 3` 从不同 UID 的保管进程单次获取。
- **请求追踪与命令幂等拆分**：后端每次独立生成 UUID v4 作为 `X-Application-Request-Id` / `X-Request-Id`，不受客户端同名头覆盖且与 `Idempotency-Key` 独立。Next.js `/api` route handler 将 `X-Forwarded-For` 固定为 `127.0.0.1` 并附带 proxy UUID；`./start.sh` 与浏览器 fixture 显式配置 `TRUSTED_PROXY_CIDRS=127.0.0.1/32`，其余启动方式默认不信任（记录 `proxyRequestId: null`）。

> **阶段边界**：当前 Web3 托管仅完成本地隔离验证。公开 Sepolia 部署、真实外部 RPC/钱包扩展、独立异机保管与完整 RPO/RTO（`targetsMet=false`）仍待验收。历史本地验收证据保存在本地 `docs/superpowers/handoffs/`（例如 `docs/superpowers/handoffs/2026-11-16-independent-stage-review/historical-evidence/`）。

---

## 目录结构

- `src/` — NestJS 模块、控制器、领域服务、策略常量与 Web3 实现
- `prisma/migrations/` — 追加式业务数据库迁移（已执行迁移不改写）
- `security-ledger/`、`publication-outbox/` — 独立安全账本增量与初始化 SQL
- `file-checker/` — 隔离扫描容器与控制夹具（[file-checker/control/README.md](file-checker/control/README.md)）
- `openapi/` — 受版本追踪的 OpenAPI 契约（`alpha.json`）
- `scripts/` — 迁移、种子、观察、备份恢复、容量与 HA 执行脚本
- `tests/` — 单元测试（`*.test.mjs`）与 PostgreSQL 集成测试（`*.integration.mjs`）
