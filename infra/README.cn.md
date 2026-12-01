# Bazaar 基础设施

[English](README.md) | [中文](README.cn.md)

提供完整 Alpha Compose、独立开发/测试 PostgreSQL、持久化与高可用验证编排、API 部署模板及单实例 Kubernetes PostgreSQL 模板。所有命令均在仓库根目录执行（如本机 Docker daemon 需要提权，在 `docker compose` 前加 `sudo`）。

- **完整项目总览**：[根 README](../README.md)
- **后端配置与角色**：[backend/README.cn.md](../backend/README.cn.md)
- **高可用与容量**：[HA.md](HA.md) · [backend/CAPACITY.md](../backend/CAPACITY.md)

---

## Compose 入口一览

| 编排文件 / 服务 | 用途 | 存储与端口 |
|---|---|---|
| `compose.alpha.yaml` | 完整 Alpha 一体启动（PostgreSQL、角色初始化、迁移、Garage、API、归档任务、前端） | `bazaar-alpha` 项目持久卷 |
| `compose.yaml`（`postgres`） | 宿主机开发 API 与本机 V2 种子 | `bazaar-infra` 项目持久卷，`127.0.0.1:5432` |
| `compose.yaml`（`postgres-test`） | 数据库集成测试与浏览器 E2E | 独立 `1 GiB` tmpfs，`127.0.0.1:55432`（停止即清空） |
| `compose.validation.yaml` | 迁移、重启及备份恢复演练 | `bazaar-validation` 项目持久卷，`127.0.0.1:55433` |
| `compose.ha-validation.yaml` | 主备同步复制与人工提升演练 | 临时项目、持久卷与动态回环端口（结束后清理） |
| `compose.ha-auto.yaml` | 三 PostgreSQL + 三 etcd + Patroni + 两固定写入代理的自动切换验收 | 临时项目、6 个卷与 2 个固定代理端口（结束后清理） |

各 Compose 项目的数据卷彼此隔离；同名 `bazaar_dev` 不共享数据。请勿使用 tmpfs 的 `postgres-test` 验证重启持久性。

---

## 完整 Alpha 启动

```bash
bash infra/scripts/init-secrets.sh
node infra/scripts/bootstrap-garage.mjs
docker compose -f infra/compose.alpha.yaml up -d --build --wait
docker compose -f infra/compose.alpha.yaml ps
```

- `bootstrap-garage.mjs` 先启动独立的 `hot`/`cold` Garage 容器，初始化 bucket、访问密钥与 `hot` PUT CORS，并将密钥写入已忽略的 `infra/.secrets/garage-app/`。
- 启动顺序：Garage 引导 → PostgreSQL → 角色初始化 → 迁移 → API 与归档任务 → 前端（`http://localhost:3000/zh-CN`）。
- 可通过 `POSTGRES_PORT`、`API_PORT`、`FRONTEND_PORT` 覆盖宿主机端口（调整前端地址时须同步设置精确的 `APP_ORIGIN`）。
- 首次启动不预置账户或商品。需要登录时，按[后端账户格式](../backend/README.cn.md#本机账户与-v2-数据)准备 `0600` 权限 JSON，并通过标准输入写入一次性迁移容器：

```bash
docker compose -f infra/compose.alpha.yaml run --rm --no-deps -T \
  -e SEED_ACCOUNTS_FILE=/tmp/alpha-accounts.json migrate \
  sh -ec 'umask 077; cat > "$SEED_ACCOUNTS_FILE"; export DATABASE_URL="$(cat /run/config/migration_database_url)"; exec node scripts/provision-accounts.mjs' \
  < backend/.tmp/alpha-accounts.json
```

停止服务（默认保留命名卷，保留数据时切勿附加 `-v`）：
```bash
docker compose -f infra/compose.alpha.yaml down
```

### 商品图片隔离恢复演练
启动 `postgres-test` 后在 `backend/` 执行 `npm run test:media:restore`。脚本创建独立 `hot`/`cold` Garage 源与恢复容器，完成测试 schema 与两套 Garage `meta`/`data` 卷的备份恢复及读取验证，并在结束时清理 `bazaar-media-recovery` 资源，不触碰开发库与 `bazaar-alpha` 卷。

---

## 开发库与测试库

```bash
bash infra/scripts/init-secrets.sh                                    # 在 infra/.secrets/ 生成随机密码（幂等）
docker compose -f infra/compose.yaml up -d --wait postgres            # 持久开发库（127.0.0.1:5432）
docker compose -f infra/compose.yaml --profile test up -d --wait postgres-test  # 临时测试库（127.0.0.1:55432）
```

停止服务：
```bash
docker compose -f infra/compose.yaml --profile test stop postgres-test
docker compose -f infra/compose.yaml down
```

数据库健康检查仅说明服务可连通；应用连接就绪以 API 的 `POST /api/health/ready` 为准。

---

## 持久化与备份恢复

### 自动化持久化与恢复演练
```bash
docker compose -f infra/compose.validation.yaml up -d --wait postgres-validation
cd backend && npm run build && node scripts/with-persistence-db.mjs && npm run test:backup-restore
```
结束后运行 `docker compose -f infra/compose.validation.yaml stop postgres-validation`。生产环境仍须另行落实备份保留、异地副本、RPO/RTO 目标与 WAL/PITR 策略。

### 开发库手动导出
```bash
mkdir -p infra/backups
(umask 077; set -o noclobber; docker compose -f infra/compose.yaml exec -T postgres \
  pg_dump -U bazaar_admin -d bazaar_dev -Fc > "infra/backups/bazaar-dev-$(date -u +%Y%m%dT%H%M%SZ).dump")
```
导出包含私有业务数据；务必检查退出码并在独立空库演练恢复后再视为有效备份。

---

## 主备高可用与切换演练

在 `backend/` 下执行（需要免交互 `sudo -n docker compose`，均使用独立临时项目并在结束后清理，不触碰 `bazaar_dev`）：

- `npm run test:postgres-ha` — 主备同步复制与人工提升演练（报告写入 `backend/.tmp/postgres-ha-report.json`）。
- `npm run test:postgres-ha:auto` — Patroni 自动故障切换、仲裁失多数与旧主降级演练（首次须按 [HA.md](HA.md) 构建 Patroni 验证镜像）。
- `npm run test:capacity:ha` — 同步主备混合负载与故障注入演练（连接池规格、实测结果与未验收生产边界见 [backend/CAPACITY.md](../backend/CAPACITY.md)）。

---

## 部署模板

### API-Only Compose（`compose.api.yaml`）
编排一次性迁移、受限 API 与订单图片归档任务，不自带 PostgreSQL 或 Garage。部署前需独立准备 `hot`/`cold` Garage S3 端点与 bucket（`bazaar-hot`、`bazaar-cold`），配置 `GARAGE_HOT_ENDPOINT`、`GARAGE_HOT_PUBLIC_ENDPOINT`（需允许前端来源执行带 `Content-Type` 的签名 PUT）、`GARAGE_COLD_ENDPOINT` 及四个 `*_FILE` 凭据路径。镜像构建与回滚见本地 `docs/ops/api-deployment-runbook.md`。

### Kubernetes 单实例 PostgreSQL（`k8s/postgres/`）
需已有可用集群、`kubectl` 与默认 `StorageClass`：

```bash
bash infra/scripts/init-secrets.sh
kubectl apply -f infra/k8s/postgres/namespace.yaml
kubectl -n bazaar-dev create secret generic postgres-credentials \
  --from-file=password=infra/.secrets/postgres_password
kubectl apply --dry-run=server -k infra/k8s/postgres
kubectl apply -k infra/k8s/postgres
kubectl -n bazaar-dev rollout status statefulset/postgres --timeout=300s
```

Secret 仅需创建一次；暂停服务可运行 `kubectl -n bazaar-dev scale statefulset/postgres --replicas=0`（保留 PVC 与 Secret）。该模板仅为单副本，不含复制或自动故障切换。

---

## Web3 安全见证存储前置条件

开启可选的 Web3 API 或链上索引器前，须准备独立持久的 `WEB3_SECURITY_WITNESS_DIR`，且不得归属任何业务/安全库的备份恢复目标：

- 预先以 `0700` 权限创建、归属运行用户、不使用符号链接；共用同一账本的多进程须共享具备一致 POSIX 锁/`rename`/`fsync` 语义的目录。
- 首次初始化仅允许针对空安全账本执行（详见 [backend/README.cn.md](../backend/README.cn.md)）。恢复数据库后若见证缺失或落后，禁止自动重新初始化。
- 默认 Compose 未开启 Web3，也不挂载见证卷；本机 `/tmp` 目录仅限隔离测试，不构成独立故障域。
