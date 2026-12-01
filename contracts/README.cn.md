# Bazaar 本地测试网托管合约

[English](README.md) | [中文](README.cn.md)

Bazaar Web3 测试网托管的本地候选合约实现。**尚未部署到 Sepolia**，不涉及真实资产、生产多签或公开 RPC 验收。合约测试与服务端拒签属于两层独立证据，不可互相替代。

- **后端接入说明**：[backend/README.cn.md](../backend/README.cn.md)

---

## 工具链与依赖

- **运行环境**：Node.js >= 22.12，npm 10.9.8。
- **编译与测试框架**：Foundry/Forge `1.5.0` 与 Anvil `1.5.0`（本目录 npm 锁定安装，不修改全局工具），Solidity `0.8.30`，EVM `Prague`。
- **合约库**：OpenZeppelin Contracts `5.4.0`、Safe Contracts `1.4.1`（版本与完整性锁定在 `package-lock.json`）。
- **受校验 `solc` 引导**：`scripts/bootstrap-solc.mjs` 下载官方 Linux x86_64 编译器并先校验固定 SHA-256，保存于已忽略的 `.tools/`；其他平台须显式提供受校验编译器。
- **Peer 依赖策略**：`.npmrc` 仅在本目录固定 `legacy-peer-deps=true`。本包只消费 Safe `1.4.1` Solidity 源码，不安装未使用的 ethers JS peer 或 solc JS CLI；签名使用 `viem`，编译使用原生 `solc`/Forge。冗余 JS 依赖图已移除，`npm audit` 为零告警（历史依赖审查记录见 `../docs/superpowers/handoffs/2026-11-16-independent-stage-review/historical-evidence/2026-11-09-t08-dependency-review.md`）。

---

## 构建、向量导出与测试

`EscrowVectors.t.sol` 直接消费后端导出的真实 EIP-712 向量，不能以手写凭证替代。运行 Forge 测试前先导出向量：

```bash
cd contracts
npm ci
npm run tools:solc
mkdir -p .tmp
npm run vectors:addresses

cd ../backend
npm run build
node scripts/with-web3-test-db.mjs node ../contracts/scripts/export-t04-vectors.mjs

cd ../contracts
npm test
npm run test:mutations
```

- **向量导出**：使用专用隔离 `55435` 测试 PostgreSQL 与随机业务/安全账本 schema，调用真实 `PaymentIntentService`、收款确认与钱包绑定流程（不读 `.env`，不触碰开发库）。随机测试私钥仅存于进程内，`.tmp/t04-vectors.json` 与 `service-refusals.json` 仅为本地测试产物。
- **变异测试**：`npm run test:mutations` 在独立 `/tmp` 副本中注入 8 个已知回归，确认对应行为测试失败；仅用于验证测试灵敏度，不等价于安全审计。
- **本地 Anvil 夹具**：`backend/tests/helpers/local-escrow.mjs` 启动本机回环 Anvil `1.5.0` 并部署随机 Safe/guard 与托管合约供后端集成测试使用；指向同一 Anvil 的双 RPC 代理不代表独立供应商。

---

## 合约与协议规则

- **`BazaarTestToken`（`BZTEST`）**：6 位精度、构造时一次性铸造的固定总量 ERC-20，无后续铸币、转账税、重基或升级入口。
- **`BazaarEscrow`**：不可升级托管合约，绑定单一测试代币、独立管理地址及不可变裁决地址（管理与裁决地址必须不同）。入金锁定买家、退款地址、卖家、代币、金额、承诺摘要与库存元组；仅指定 EOA 可直接入金或撤销。结算与退款互斥且仅转给固定收款人；ERC-20 授权本身不代表已付款。
- **EIP-712 对齐**：`PaymentPermit` 与 `backend/src/web3/payment-signer.ts` 保持同一 domain（`Bazaar Testnet Escrow` / version `1` / `chainId` / `verifyingContract`）及 `orderTermsHash` ABI 元组。`DeliveryPermit.deliveryVersion` 为 `bytes32` 承诺。
- **库存代次**：稳定 `stockId` 起始为 `generation = 0`、`previousOrderId = 0`。仅从未登记交付的退款允许新订单推进至 `generation + 1`；已登记后退款或正常结算均不可重售，旧订单永不可再次入金或登记。

### 期限规则（EVM 区块时间）

| 动作 | 截止规则 |
|---|---|
| 入金 | 凭证签发起 `1800s`（仅 `now < deadline`） |
| 首次交付登记 | 入金起 `259200s`（3 天，截止时禁止登记） |
| 验收 / 争议 | 首次有效登记起 `604800s`（7 天；争议 `<`，超时结算 `>=`） |
| 多签裁决 / 超时退款 | 链上争议起 `604800s`（7 天；裁决 `<`，超时退款 `>=`） |

暂停仅阻止新入金，不阻断撤销、交付、争议或既有退出；到期不会自动发交易。首次交付登记（`credentialId`、`deliveryVersion`、`manifestCommitment`）永久保留，退款不会抹去登记事实。

---

## 本地多签与守卫

测试夹具使用真实 **Safe 1.4.1** singleton/proxy 部署两套独立的 2-of-3 多签（管理与裁决），支付与交付签名身份均不在成员中，无 setup delegatecall、无 fallback handler、无已启用模块。

- **`LockedSafeGuard`** 拒绝所有 Safe 对自身的调用与 delegatecall，阻止变更成员、阈值、模块、fallback handler 或移除 guard。
- 该配置仅作为本地固定控制身份的最小治理夹具，不代表生产治理或密钥恢复方案已获批：在此 guard 下成员轮换关闭，成员失能时已有争议按 7 天超时退款，新订单需重新部署。公开部署前须确认真实控制人、密钥保管与治理流程。

---

## 验收范围与边界

- **本地已验证**：跨端 `PaymentPermit` 编码、撤销与入金顺序竞争、固定条款、跨链/跨合约防重放、库存代次、严格期限边界、首次登记持久性、签名轮换/撤销、暂停与超时退出、转账失败回滚，以及资金覆盖与单次支出不变量。
- **尚未验收**：公开 Sepolia 部署、生产独立多签治理、代币分发、双源最终性索引、真实网页钱包与完整灾难恢复。
