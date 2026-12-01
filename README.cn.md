# Bazaar Web3

[English](README.md) | **简体中文**

面向**实物二手商品**与**数字内容交易**的精品 C2C 市集，采用 Next.js 14、NestJS/Fastify、Prisma 与 PostgreSQL 构建。

Bazaar Web3 将双语市集体验与**结构化商品承诺**、**下单不可变快照**、**完整履约与争议裁决闭环**结合在一起，并提供默认关闭、可按需开启的 **Web3 测试网订单托管与私有文件交付**独立路径。

---

## 核心特性

- **实物与数字双形态市集**
  提供精品市集浏览、关键词搜索、分类/形态/币种筛选、分页、基于实时汇率快照的多币种参考价排序、卖家主页，以及完整的 `zh-CN` / `en` 双语支持。
- **结构化商品承诺与信任复核机制**
  发布商品时需声明结构化的成色/瑕疵或数字交付/授权承诺；买家下单瞬间即冻结商品事实、承诺条款与图片的不可变快照。支持社区举报、管理员复核暂停受影响交易、复核期间冻结商品内容编辑与重上架，以及违规后对受影响订单的幂等退款/取消。
- **完整交易、履约与争议裁决闭环**
  支持单件购买与 2–5 件跨卖家原子购物车结账、30 分钟待付款超时强校验与库存自动释放、实物/数字交付与待验收态分段补充交付、买家验收、争议发起与卖家还价、管理员直接裁决（退款或放款）、实物退款后库存恢复，以及成交后的真实买家评价。
- **多方式账户体系与安全防护**
  支持密码登录、可配置的 Google Gmail 登录与注册、本地开发邮箱验证码注册与登录、身份显式绑定、会话轮换与撤销、CSRF/Origin 强制校验，以及买家、卖家和管理员角色隔离。
- **Web3 测试网托管与私有数字文件交付 *(实验特性，默认关闭)***
  提供面向单件数字文件交易的 Sepolia 测试网智能合约托管（BZTEST 测试代币）路径，包含独立钱包身份账本与重认证、双源 RPC finalized 状态核验、经 ClamAV 病毒扫描的私有文件隔离上传与短时能力链接下载。
- **面向工程可靠性的底座设计**
  基于 PostgreSQL ACID 事务与幂等订单命令、受限运行数据库角色、追加式迁移、本地 Garage 冷热分层媒体归档，以及覆盖前后端与全栈 Chromium 浏览器的自动化 [CI 验收体系](.github/workflows/ci.yml)。

---

## 功能矩阵

| 领域 | 当前已实现能力 |
|---|---|
| **账户与认证** | 预置账户密码登录、可配置的 Google Gmail 登录与注册、本地开发邮箱验证码注册与登录、身份显式绑定、会话轮换与撤销、CSRF/Origin 防护；买家、卖家与管理员角色 |
| **商品与目录** | 精品市集界面；发布、编辑、下架/重新上架及状态筛选（`已发布` / `已下架` / `全部`）；搜索、筛选、分页与多币种参考价排序；实物/数字结构化承诺、举报与管理员复核队列 |
| **订单与结账** | 单件购买与 2–5 件跨卖家原子购物车结账；不可变订单/承诺/媒体快照；模拟付款与模拟余额；30 分钟付款超时与库存释放；复核暂停交易与受影响订单幂等处理 |
| **履约与争议** | 实物/数字交付、分段补充交付、买家验收、发起争议、申请退款、卖家还价、管理员直接裁决（退款/放款）与实物库存恢复 |
| **评价体系** | 订单完成后由真实买家评价卖家，并聚合展示公开卖家评分 |
| **Web3 测试网 *(默认关闭)*** | Sepolia / BZTEST 测试网订单托管、钱包绑定与独立重认证、双源 finalized 核验、ClamAV 私有文件隔离交付与链上争议指引（详见 [后端](backend/README.cn.md) 与 [合约](contracts/README.cn.md)） |

---

## 当前阶段与边界说明

项目当前处于**内部 Alpha / V2 阶段**，**Web3 测试网订单托管**已合入主干并默认关闭：

- **数据权威源**：账户、商品、订单、结算与评价均以 PostgreSQL 为准；收藏 ID 保存在浏览器并经后端校验公开状态；购物车按账户保存在当前浏览器会话。
- **付款与余额**：Alpha 市集交易采用**模拟付款与模拟余额**，尚未接入真实资金支付通道。
- **图片与归档**：商品图片使用本地双实例 Garage 对象存储；已完成订单的图片快照按完成时间归档至冷存储。
- **认证与消息边界**：Google 注册与登录需在目标环境配置 OAuth 凭据；邮箱验证码目前使用本地开发收件箱（生产发信服务尚未接入，生产环境默认返回不可用）；站内通知与实时聊天尚未开放。
- **商品承诺策略**：缺少结构化承诺的历史商品可浏览但不可购买；发布校验默认处于 `compat`，切换 `enforce` 的条件见 [后端 README](backend/README.md)。
- **Web3 边界**：测试网托管与私有文件交付路径**默认关闭**，仅限 Sepolia 测试网资产（`BZTEST`），与 Alpha 模拟订单路径隔离，**不代表真实资金或公开生产准入**。

---

## 快速启动

**环境要求**：Node.js `>=22.12`、npm `10.9.8`、Docker Engine/Compose（当前用户可直接访问或已配置免密 `sudo docker`）。

### 方式一：宿主机开发启动（复用持久开发库）

当宿主机开发环境（`backend/.env`、`backend/.tmp/i7-migrate.env` 与前后端依赖）已准备好时：

```bash
./start.sh
```

脚本会初始化缺失的本地凭据、启动 PostgreSQL 与冷热两套 Garage 容器、构建后端并部署迁移，随后在后台启动归档任务、API 与前端并校验健康接口、探索页和商品搜索；运行日志写入 `.tmp/start.log`。

- `./stop.sh`：停止 `./start.sh` 启动的前端、后端和归档任务（保留 PostgreSQL 与 Garage 容器）。
- `./down.sh`：先执行 `stop.sh`，再停止开发 PostgreSQL 与 Garage 容器；保留命名数据卷和凭据，不触碰 `postgres-test`。

### 方式二：独立完整容器栈

如需使用独立数据卷启动完整容器环境：

```bash
bash infra/scripts/init-secrets.sh
node infra/scripts/bootstrap-garage.mjs
docker compose -f infra/compose.alpha.yaml up -d --build --wait
```

启动后访问 `http://localhost:3000/zh-CN` 或 `http://localhost:3000/en`。
账户预置与 V2 测试数据生成方式见 [基础设施 README](infra/README.md) 与 [后端 README](backend/README.md)。停止服务可运行 `docker compose -f infra/compose.alpha.yaml down`（默认保留数据卷）。

---

## 验证与 CI

[CI 工作流](.github/workflows/ci.yml)涵盖前端检查（`verify`）、后端构建/Lint/业务单测与运维脚本单测（`backend`）、分组 PostgreSQL 集成测试（`database-a` / `database-b`）、独立生产构建 Chromium 验收（`alpha`），以及 Web3 与私有文件套件（`web3`、`private-files`）。

本地常用验证命令：

```bash
# 前端：类型检查、Lint、Vitest 单测与生产构建
cd frontend
npm ci
npm run check:frontend

# 后端：Prisma 生成、构建、类型检查、Lint、业务单测与运维脚本单测
cd ../backend
npm ci
npm run check:backend
npm run test:ops

# 全栈 V2 Chromium 端到端验收（需要 Docker 与 Chromium）
cd ../frontend
npm run test:e2e:v2
```

---

## 项目目录与文档导航

- [前端 README](frontend/README.cn.md) — Next.js 14 页面、多语言词条、浏览器状态与前端脚本。
- [后端 README](backend/README.cn.md) — NestJS/Fastify API、数据库角色、种子数据与集成测试。
- [基础设施 README](infra/README.cn.md) — Docker Compose、Kubernetes 模板、备份恢复与高可用说明。
- [合约 README](contracts/README.cn.md) — 本地测试网托管合约、Safe 多签守卫与 Forge/变异测试。
- [接口契约](backend/openapi/alpha.json) — OpenAPI 请求与响应字段定义。
- [贡献指南](CONTRIBUTING.md) — 工程范围、编码规范与验收命令。

> 注：`docs/` 为 Git 忽略的本地工作文档目录，用于存放开发计划与阶段验收证据。
