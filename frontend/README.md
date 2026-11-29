# Bazaar 前端

Next.js 14 + React 18 + TypeScript。页面通过同源 `/api` 代理访问独立后端；
商品、账户、订单和评价来自 PostgreSQL。单独运行前端时，业务请求仍需后端服务。
完整项目启动见 [根 README](../README.md)。

## 页面与浏览器状态

| 路由（前面加 `/zh-CN` 或 `/en`） | 能力 |
|---|---|
| `/`、`/explore`、`/listing/[id]` | 精品市集浏览、关键词与分类筛选、跨币种排序、分页、商品承诺展示、购买前确认与投诉 |
| `/login`、`/register`、`/publish`、`/me` | 登录与注册、结构化商品承诺发布、卖家商品管理、个人订单及管理员商品复核队列 |
| `/cart`、`/me/checkouts/[id]` | 2–5 件跨卖家购物车与逐件订单状态 |
| `/me/orders/[id]` | 付款、交付、验收、争议、退款和完成后评价 |
| `/seller/[id]`、`/admin/disputes` | 卖家信誉及管理员争议处理 |
| `/favorites`、`/notifications` | 当前公开商品的本地收藏；通知为明确的未开放状态 |

收藏 ID 保存在浏览器本地存储，导航数量和收藏页都经
`POST /api/listings/favorites/resolve` 确认；失效或下架商品不计入数量。
同一组 ID 共享进行中的请求，每批最多 100 个 ID、每次解析最多并发两批；
最后一个订阅页面离开时取消未完成请求，不缓存已完成的旧结果。
批次上限在 `src/lib/favorites-policy.ts`，后端契约测试核对 API 与 OpenAPI 一致。
购物车按账户保存在 `sessionStorage`，提交后由后端原子创建订单。
数量限制集中在 `src/lib/cart-policy.ts`；后端契约测试校验其与 API 校验及 OpenAPI 一致。
商品卡片优先显示传入的媒体，缺图或图片加载失败时显示类目占位图；不存在强制隐藏媒体的演示开关。
聊天尚未接入后端，页面入口保持未开放；已移除本地伪造欢迎消息和卖家自动回复的组件。
接口失败时页面显示错误，不回退到演示商品或订单。浏览器 GET 页面与静态资源是正常请求；
业务 API 使用 POST-only 契约。
卖家主页按 18 件分页读取公开商品，展示数量以服务端 `total` 为准。
新商品的承诺在商品详情及购买确认中展示，并在下单时写入订单快照；
缺少承诺的历史商品仍可浏览，但购买入口按后端资格字段禁用。
订单详情仅在已登录且页面可见时按 `src/lib/refresh-policy.ts` 的间隔轮询真实状态。
慢读取期间跳过轮询和聚焦刷新；交易后的主动刷新合并为一次后续读取，保持状态更新。
切换请求参数、会话或离开页面时取消旧读取，并忽略迟到响应。

## 开发与验收

需要 Node.js >=22.12、npm 10.9.8。在本目录执行：

```bash
npm ci
npm run dev
```

默认打开 http://localhost:3000/zh-CN；后端默认位于 `http://127.0.0.1:3001`，
可用 `BACKEND_ORIGIN` 覆盖。后端的 `APP_ORIGIN` 必须与浏览器访问的前端 origin 一致。
登录页与页头登录弹窗均不预填账号或密码，测试账号需手动输入。
生产构建使用 `npm run build` 后 `npm run start`；构建前先停止开发服务，避免共用 `.next` 输出。

```bash
npm run check:frontend
npm run test:e2e:alpha
npm run test:e2e:v2
npm run test:e2e:return-to
```

Alpha/V2 浏览器验收会启动并停止专用 `postgres-test`，需要 Docker、Chromium 和仓库测试密码文件。
`test:e2e:return-to` 使用模拟登录响应核对密码和导航栏邮箱登录后的站内跳转，不需要数据库。
邮箱验证码由后端发送器启用后，注册页和登录页分别提交注册、登录意图；默认环境仍显示未开放。
要验证完整的网页注册流程，先启动 `postgres-test`，再运行 `npm run test:e2e:email`。
该测试使用隔离数据库和内存邮件发送器：验证码从发送器取得，数据库只用于核对
HMAC 摘要、有效期、消费状态、身份关联和会话恢复；不会发送真实邮件或保留测试账户。
V2 在隔离数据库生成 200 件商品、60 笔多状态订单，覆盖移动/桌面布局、筛选排序、
购物车、争议裁决及 observer 数据核对；截图、视频和 trace 写入 `e2e-results-v2/`。
历史 Demo 用例由 `npm run test:e2e:demo` 单独运行，不作为 Alpha 验收。

客户端错误保留服务端错误码、HTTP 状态和 `requestId`，方便内测定位；
每次 HTTP 尝试生成独立 UUID，显式重试复用幂等键而不复用 HTTP ID。
代理拒绝非法 `Connection` token：客户端输入为 `400 INVALID_INPUT`（不可重试），
上游输入为 `502 UNAVAILABLE`；正常应用错误继续透传。
订单命令在结果未知时复用原请求和幂等键，按发起账户保存在 `sessionStorage`。
切换账户或退出登录后，前一账户的命令和迟到响应不会串入当前账户；切回时仍可同键核对。
缓存格式错误会被丢弃，浏览器存储不可用不会把已确认成功改为失败。
旧会话的迟到认证错误不会重定向新会话。接口字段见[后端 OpenAPI](../backend/openapi/alpha.json)。

### 独立 BZTEST 测试价（T03）

发布表单在数字文件、仅售一次且`/api/web3/config`启用时显示可选BZTEST价格，单独于普通
报价输入。中英文均标注测试资产、无真实资金及不进行报价换算。客户端拒绝零、负数、
指数形式和超过6位小数的价格；服务端再次校验并按最小单位整数保存。
切换为实物、重复销售或访问服务时清空该字段，避免隐藏值误提交。

T03当时仅完成定价与快照；网页钱包交互现由下述T09提供。
T03本地表单测试与生产构建通过，不等于已完成钱包浏览器或真实RPC验收。

## T09 测试网页面（本地实现及定向验收完成）

`/me` 提供 EOA 连接、独立密码/邮箱/Google重新认证、绑定/解绑及专用收款确认。设置 BZTEST 价格的商品另有测试托管入口；`/me/orders/:id` 按服务端 settlementMode 区分模拟订单和托管订单。连接不等于认证；旧订单始终使用原固定钱包。

托管面板区分授权提交、授权上链、入金提交、交易上链和业务最终核验。拒签和超时不推断付款失败；未知结果先核对，不直接重复入金。下载和证据走现有服务端授权接口，首次版本与已签署发布的补交版本分别展示。原链上截止时间不因等待、补交或下载故障重置；独立操作包可在文件服务故障时保存。

```bash
npm run test:e2e:web3
npm run test:e2e:web3:local-chain
npm run test:e2e:web3:full
```

第一个脚本使用 API 与 EIP-1193 替身；第二个脚本使用独立 Anvil 和仅进程内测试签名桥执行真实授权/入金，但 API 响应仍是替身。它们使用 `.next-t09`、临时生成的 `tsconfig.t09.json`，不与普通开发输出共用目录。可用 `T09_BROWSER_EVIDENCE_DIR` 指定截图与结果目录。

`test:e2e:web3:full` 使用真实本地API、PostgreSQL业务/安全schema、独立Garage、Docker文件检查和本地链索引，不拦截应用API；Google提供方为替身，钱包为仅进程内Node签名桥。涵盖Google独立证明后专用绑定/收款签名、当前钱包SIWE、换绑后旧会话/旧钱包拒绝、正常与争议退款两个订单、首次/补交精确下载及退款后证据读取。T09_FULL_EVIDENCE_DIR指定证据目录。`.next-t09-full`/`tsconfig.t09-full.json`与开发输出分离。

`/wallet/reauth`是固定的locale完成页，续接记录不保存Cookie、CSRF、签名或私钥；操作仍由服务端原会话/用途/版本/一次性凭证验证。登录页和TopNav支持当前有效绑定钱包的SIWE登录，成功后复用Session与安全returnTo。

本地主要路径已验收；真实Google、真实扩展、Sepolia/独立RPC、T10防回退/恢复及A01–A32整组仍待验收。既有密码、Google、邮箱账户登录保持原流程。viem与后端同版本，ABI一致性有测试。
