# socks5 代理池

[![Cloudflare Pages](https://img.shields.io/badge/Cloudflare-Pages-orange?logo=cloudflare)](https://pages.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

聚合 [proxifly/free-proxy-list](https://github.com/proxifly/free-proxy-list) 的公开代理列表，提供按地区筛选的静态页面与实时存活校验 API，可直接作为 [Socks2VLESS](https://github.com/cmliu/Socks2Vlesssub) 等订阅生成器的上游代理源。

> 仅用于技术学习与研究，请遵守上游数据源的许可与使用条款。

## 特性

- 纯静态站 + Cloudflare Pages Functions，无构建步骤、零第三方依赖
- 按地区 / 协议 / 输出格式（JSON / TXT / CSV）筛选导出，多地区支持均衡 / 按源量分配
- 实时校验并只返回存活代理，TXT 输出带 `#地区` 别名，订阅里可直接看出地区
- **永不阻塞**的 SWR 缓存：命中秒回、未命中也秒回原始列表并后台校验，适配订阅生成器 2 秒超时
- 免费档即可运行：单次最多 50 次校验；订阅场景建议绑定 KV (`PROXY_CACHE`)

## 快速开始

1. 下载 [deploy/pages-dragdrop.zip](deploy/pages-dragdrop.zip)，**只拖这一个 zip** 进 Cloudflare Pages 创建项目
2. 绑定 KV：变量名 `PROXY_CACHE`（命名空间名随意），并添加环境变量 `MAX_CHECKS=50`
3. 浏览器打开 API 预热一次（URL 末尾加 `&wait=1`），再把下面的地址填进 Socks2VLESS：

```
https://<你的项目>.pages.dev/api/proxies?protocol=socks5&format=txt&check=1&limit=50&region=US&region=DE&region=GB&region=HK&region=SG&region=JP&distribute=proportion
```

完整绑定步骤、其他部署方式与故障排查见下方运维手册。

## 致谢

- 代理数据源：[proxifly/free-proxy-list](https://github.com/proxifly/free-proxy-list)（BSD 3-Clause）
- 存活校验服务：[check.socks5.cmliussss.net](https://check.socks5.cmliussss.net)
- 订阅生成器参考：[cmliu/Socks2Vlesssub](https://github.com/cmliu/Socks2Vlesssub)

---

# 部署与运维手册

## 目录

1. [架构与数据流](#1-架构与数据流)
2. [部署方式对比（必读）](#2-部署方式对比必读)
3. [方式 A：Pages 拖拽上传（推荐）](#3-方式-apages-拖拽上传推荐)
4. [方式 B：Pages + Wrangler CLI](#4-方式-bpages--wrangler-cli)
5. [方式 C：Workers 复制粘贴（仅 API）](#5-方式-cworkers-复制粘贴仅-api)
6. [绑定配置：环境变量 / KV / D1 / R2](#6-绑定配置环境变量--kv--d1--r2)
7. [自定义域名](#7-自定义域名)
8. [API 文档](#8-api-文档)
9. [部署后验证清单](#9-部署后验证清单)
10. [更新与回滚](#10-更新与回滚)
11. [额度与成本](#11-额度与成本)
12. [故障排查](#12-故障排查)
13. [本地开发与重新打包](#13-本地开发与重新打包)

---

## 1. 架构与数据流

```
浏览器 / Socks2VLESS
        │
        ├─ 静态页面 ──────────► index.html + assets/*
        │
        └─ /api/proxies ──────► functions/api/proxies.js（或 _worker.js）
                                      │
                                      ├─ ① 拉源数据：jsDelivr → raw.githubusercontent → ghfast.top
                                      │
                                      └─ ② 存活校验：转发给 check.socks5.cmliussss.net
                                                    （支持 socks5/http/https，❌ 不支持 socks4）
```

- 源仓库每 5 分钟重抓一次，但代理「秒级抖动」，所以**每次 API 请求都重新校验**，只返回活代理。
- 静态页面运行时也是从 CDN 拉数据（不读本地 `all.csv`），因此部署包只有约 28KB。

---

## 2. 部署方式对比（必读）

Cloudflare 官方有一条**硬限制**，直接决定你要用哪个包：

> 拖拽部署**不支持编译 `functions/` 目录**；要部署 `functions/` 必须用 Wrangler。
> 但 **`_worker.js` 文件，拖拽和 Wrangler 都支持**。

| 部署方式 | 静态站 | `/api/proxies` | 用哪个产物 | 需要命令行 |
|---|---|---|---|---|
| **Pages 拖拽上传** | ✅ | ✅（靠 `_worker.js`） | `deploy/pages-dragdrop.zip` | ❌ 不需要 |
| **Pages + Wrangler CLI** | ✅ | ✅ | `deploy/pages-wrangler/` | ✅ 需要 |
| **Workers 复制粘贴** | ❌ | ✅ 仅 API | `deploy/worker.js` | ❌ 不需要 |

> ⚠️ 如果你把带 `functions/` 的包拖上去，页面会正常显示，但 `/api/proxies` 会 **404**。
> 这正是本项目把 API 转成 `_worker.js` 的原因。

**bindings（KV / D1 / R2 / 环境变量）不受部署方式限制** —— 它们在控制台配置，拖拽和 Wrangler 都能拿到。

---

## 3. 方式 A：Pages 拖拽上传（推荐）

零命令行，最快上手。

### 步骤

1. 打开 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左侧 **Workers & Pages**
2. **Create application** → **Pages** → **Upload assets**（或 **Get started** → **Drag and drop your files**）
3. 输入项目名，例如 `sock-proxy-pool`
   - 部署后地址：`<项目名>.pages.dev`（名字被占用会自动加随机后缀）
4. 把 **`deploy/pages-dragdrop.zip`** 拖进上传框
   - 也可以解压后，打开 `deploy/pages-dragdrop` 文件夹，**全选里面 5 个文件**一起拖进去
   - ⚠️ 注意：要拖的是文件夹**里面**的内容，不是把 `pages-dragdrop` 这一层也拖进去
   - ⚠️ 包内的 `_worker.js` 是 Pages 的**硬性约定文件名**，不要改名（外层的 zip/文件夹名可以随便改）
5. 点 **Save and Deploy**，等待约 30 秒
6. 看到 **Success** 后，访问 `https://<项目名>.pages.dev` 验收

> 如需开启 KV 缓存，部署完成后按 **第 6.2 节** 的「方式 A」绑定。

### 拖拽的限制

| 项目 | 限制 | 本项目实际 |
|---|---|---|
| 文件数量 | 1,000 | **5 个** |
| 单文件大小 | 25 MiB | 最大约 14KB |

远远够用。

### 上传后确认 Functions 生效

部署完进入项目 → **Deployments** → 点开这次部署，详情里应能看到：
`Functions bundled: 1`（或类似提示）。

---

## 4. 方式 B：Pages + Wrangler CLI

适合后续频繁迭代；也可以用于本地预览。是**唯一支持 `functions/` 目录**的方式。

### 安装与登录

```bash
# 需要 Node.js 18+
npx wrangler login          # 首次：浏览器授权登录
npx wrangler --version      # 确认安装成功
```

### 部署

```bash
# 创建项目（首次）
npx wrangler pages project create sock-proxy-pool

# 部署（用带 functions/ 的包）
npx wrangler pages deploy deploy/pages-wrangler --project-name=sock-proxy-pool

# 部署到预览环境（不影响线上）
npx wrangler pages deploy deploy/pages-wrangler --project-name=sock-proxy-pool --branch=dev
```

### 本地预览（含 API，最贴近线上）

```bash
npx wrangler pages dev deploy/pages-wrangler
# 打开 http://localhost:8788
```

带绑定调试：

```bash
npx wrangler pages dev deploy/pages-wrangler --kv=PROXY_CACHE --binding=MAX_CHECKS=50
```

> Wrangler 只接受**目录**，不接受 zip（与拖拽相反）。
>
> 如需开启 KV 缓存，按 **第 6.2 节** 的「方式 B」绑定。

---

## 5. 方式 C：Workers 复制粘贴（仅 API）

只要 API、不要静态站时用这个。适合把接口单独托管。

### 步骤

1. Dashboard → **Workers & Pages** → **Create** → **Workers** → **Hello World**（或 **Create Worker**）
2. 点 **Edit code / 编辑代码**
3. 打开 `deploy/worker.js`，**全选复制**，粘贴进编辑器（覆盖原有内容）
4. 点 **Deploy / 部署**
5. 访问验证：

```
https://<worker名>.<子域>.workers.dev/api/proxies?region=HK&protocol=socks5&format=txt&limit=10
```

> 这个版本**不含静态站**，要页面请回到方式 A 或 B。
> 直接访问根路径 `/` 会返回一段**纯文本用法说明**（不会触发校验），方便粘贴后确认 Worker 是否活着。
>
> 如需开启 KV 缓存，按 **第 6.2 节** 的「方式 C」绑定。

---

## 6. 绑定配置：环境变量 / KV / D1 / R2

**通用规则（很重要）**：在控制台新增或修改绑定后，**必须重新部署一次**才会生效。
改完 bindings 不重新部署 = 白改，这是最常见的踩坑点。

控制台路径：项目 → **Settings** → **Bindings**（或 **Variables and Secrets**）→ **Add**

---

### 6.1 环境变量 `MAX_CHECKS`

单次请求最多校验多少个代理，默认 **50**。

**为什么是 50**：Cloudflare 免费档规定**单次调用最多 50 个子请求**。本项目每个代理的校验就是一次子请求，所以 50 是免费档的安全线。

| 场景 | 建议值 |
|---|---|
| 免费档（默认） | `50` |
| 付费档想一次校验更多 | `100` ~ `500`（注意单次子请求上限随之提高） |

**控制台设置**：Settings → **Variables and Secrets** → **Add**
- Variable name：`MAX_CHECKS`
- Value：`50`
- 保存后 **Save and Deploy 重新部署**

> 超过上限时接口不会报错，而是在返回的 `notice` 字段里提示，并只校验前 N 个。

---

### 6.2 KV 命名空间 `PROXY_CACHE`（可选，推荐配）

把校验成功的結果缓存 **15 秒**，避免短时间内重复请求反复校验。

**作用**：15 秒内的相同请求直接复用上次结果，省子请求、响应更快。
**代价**：占用 KV 写入额度（免费档 1,000 次写入/天）。

> **先搞清楚两个名字，后面不会晕：**
>
> | 名称 | 你自己取？ | 作用 | 本项目要求 |
> |---|---|---|---|
> | **KV Namespace 名称** | ✅ 可以自定义 | 在 Cloudflare 控制台里显示，方便你识别 | 建议叫 `sock-proxy-pool-cache` |
> | **Variable name（绑定名）** | ❌ 必须固定 | 代码里通过 `env.PROXY_CACHE` 读取 | **必须叫 `PROXY_CACHE`** |
>
> 也就是说：命名空间可以随便取名，但绑定时填写的 **Variable name 必须是 `PROXY_CACHE`**，否则代码读不到。

#### 6.2.1 创建 KV 命名空间

**方式一：控制台图形化（推荐新手）**

1. 打开 [Cloudflare Dashboard](https://dash.cloudflare.com/) → 左侧 **Workers & Pages**
2. 点击 **KV**（部分版本在左侧菜单或顶部「Storage」下）
3. 点 **Create a namespace**
4. 名称填 **`sock-proxy-pool-cache`**（可以自定义，只是用来识别）
5. 点 **Add**

**方式二：Wrangler 命令行**

```bash
npx wrangler kv namespace create sock-proxy-pool-cache
```

返回类似：

```
✨ Success!
Add the following to your configuration file:
[[kv_namespaces]]
binding = "PROXY_CACHE"
id = "a1b2c3d4e5f6..."
```

记下 **`id`**，下绑定会用到。

#### 6.2.2 绑定到项目

**三种部署方式的绑定入口不一样，但 Variable name 都是 `PROXY_CACHE`**。

##### 方式 A：Pages 拖拽上传

部署完成后：

1. 进入 Pages 项目
2. 点 **Settings**
3. 左侧选 **Functions** → **KV namespace bindings**（新版 UI 可能是 **Bindings** → **Add** → **KV namespace**）
4. 点 **Add binding**
5. 填写：
   - **Variable name**：`PROXY_CACHE`（必须固定，不能改）
   - **KV namespace**：选择你刚才创建的 `sock-proxy-pool-cache`
6. 点 **Save** → **重新部署一次**（否则不生效）

##### 方式 B：Pages + Wrangler CLI

有两个办法：

**办法 1：用 wrangler.toml（推荐）**

项目根目录的 `wrangler.toml` 已经预留了模板，把注释取消并填入 id：

```toml
[[kv_namespaces]]
binding = "PROXY_CACHE"
id = "a1b2c3d4e5f6..."   # 改成你创建后拿到的 id
```

然后重新部署：

```bash
python build_deploy.py
npx wrangler pages deploy deploy/pages-wrangler --project-name=sock-proxy-pool
```

**办法 2：部署后在控制台绑定**

如果你嫌改 `wrangler.toml` 麻烦，可以先部署，再按「方式 A」的步骤在控制台绑定，然后重新部署一次。

##### 方式 C：Workers 复制粘贴（仅 API）

1. 进入 Workers 项目
2. 点 **Settings** → **Variables and Secrets** → **KV namespace bindings**
3. 点 **Add binding**
4. 填写：
   - **Variable name**：`PROXY_CACHE`
   - **KV namespace**：选择 `sock-proxy-pool-cache`
5. 点 **Save** → **重新部署一次**

#### 6.2.3 怎么确认 KV 生效

访问一次 API：

```
https://<你的域名>/api/proxies?region=HK&protocol=socks5&format=txt&limit=10
```

连续快速再访问一次，如果 JSON 返回里的 `cached` 字段变成 `true`，说明 KV 命中了。

#### ⚠️ 额度提醒

| 项目 | 免费档额度 |
|---|---|
| KV 读取 | 100,000 次/天 |
| KV 写入 | **1,000 次/天** |
| 存储 | 1 GB |

每次缓存未命中会写一次。**如果调用很频繁（比如订阅生成器每 15 秒拉一次），1,000 次/天的写入额度可能耗尽。**

不过**不影响可用性**：代码里写入失败会被静默捕获，接口退化为「每次重新校验」，照常工作。

> 建议：调用不频繁就配上（省延迟）；高频调用可以先不配。

---

### 6.3 D1 数据库（**当前版本未使用**，可选扩展）

当前代码**不需要 D1**，接口是无状态的。如果你希望**留存校验历史**做统计（比如某地区存活率趋势、哪些 IP 长期稳定），再按下面接入。

#### 创建

```bash
npx wrangler d1 create proxy-pool
```

记下返回的 `database_id`。

#### 建表

新建 `schema.sql`：

```sql
CREATE TABLE IF NOT EXISTS proxy_checks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  region      TEXT    NOT NULL,
  ip          TEXT    NOT NULL,
  port        INTEGER NOT NULL,
  protocol    TEXT    NOT NULL,
  rt          INTEGER,              -- 延迟(ms)，未校验为 NULL
  ok          INTEGER NOT NULL,     -- 1 存活
  checked_at  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_region_time ON proxy_checks(region, checked_at);
```

执行：

```bash
npx wrangler d1 execute proxy-pool --file=schema.sql
```

#### 绑定（控制台）

Settings → **Bindings** → **Add** → **D1 database**
- Variable name：`DB`
- D1 database：`proxy-pool`
- 保存 → **重新部署**

或用 wrangler.toml：

```toml
[[d1_databases]]
binding = "DB"
database_name = "proxy-pool"
database_id = "你的_database_id"
```

#### 代码改造

> ⚠️ 改的是 `functions/api/proxies.js`（**不是** `deploy/` 里的生成物），改完重跑 `python build_deploy.py` 重新生成部署包。

在 `proxies.js` 里加一个写入函数：

```js
// 记录本次校验结果到 D1（env.DB 未绑定时自动跳过）
async function logChecks(db, region, rows) {
  if (!db || !rows.length) return;
  try {
    const stmt = db.prepare(
      'INSERT INTO proxy_checks (region, ip, port, protocol, rt, ok, checked_at) VALUES (?,?,?,?,?,?,?)'
    );
    const now = new Date().toISOString();
    const batch = rows.map(r =>
      stmt.bind(region, r.ip, r.port, r.protocol, r.rt ?? null, 1, now)
    );
    // 用 ctx.waitUntil 异步写，不阻塞响应
    await db.batch(batch);
  } catch (_) { /* 写库失败不影响主流程 */ }
}
```

在 `onRequest` 里、拿到 `alive` 之后调用：

```js
await logChecks(env.DB, regionKey, alive);
```

查询示例：

```bash
npx wrangler d1 execute proxy-pool --command \
  "SELECT region, COUNT(*) c, AVG(rt) avg_rt FROM proxy_checks GROUP BY region"
```

#### 额度

| 项目 | 免费档额度 |
|---|---|
| 存储 | 5 GB |
| 读取 | 500 万行/天 |
| 写入 | **10 万行/天** |

每次请求写约 50 行 → 每天约 2,000 次请求就会用满写入额度。**建议只在确实需要历史数据时开启**，或定期清理旧数据。

---

### 6.4 R2 对象存储（当前未使用）

如需归档每日快照（比如把源数据 CSV 存一份），可绑 R2：

```bash
npx wrangler r2 bucket create proxy-archive
```

绑定名例如 `BUCKET`，代码里 `await env.BUCKET.put('snapshots/2026-10-03.csv', csvText)`。

免费档：10 GB 存储，Class A 操作 100 万次/月，Class B 1,000 万次/月。

---

## 7. 自定义域名

1. 项目 → **Custom domains** → **Set up a custom domain**
2. 填入你的域名（需已接入 Cloudflare DNS）
3. Cloudflare 自动添加 DNS 记录与证书，等 1–5 分钟生效

之后页面上的「聚合 API URL」会自动变成你的真实域名（本地预览时是 `null/...`，属正常现象）。

---

## 8. API 文档

**端点**：`GET /api/proxies`

| 参数 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `region` | ✅ | — | 地区码。**多地区推荐用重复参数** `region=US&region=JP&region=HK`（无逗号最稳）；也兼容逗号 `US,JP,HK`、分号、空格分隔 |
| `protocol` | | `all` | `all` / `socks5` / `http` / `https` / `socks4` |
| `format` | | `json` | `json` / `txt` |
| `limit` | | `50` | 返回条数（受 `MAX_CHECKS` 限制，最多 50） |
| `check` | | `1` | `1` 实时校验只回活代理；`0` 返回原始未校验列表 |
| `distribute` | | `balance` | 多地区名额分配：`balance` 均摊（每个地区都出现）/ `proportion` 按源数量比例 |

> **取样策略说明**：接口固定取每个地区列表的**前 N 条**（不是随机抽样）。这是实测结论——
> 同一份 US socks5 源，各取 50 条：头部前 50 条存活 **31** 条，随机 50 条仅存活 **4** 条。
> 该源列表靠前的更新鲜、质量更高，所以**不要改成随机取样**。
>
> **地区数建议控制在 3–5 个**。名额是全局平分的，11 个地区每区只能分到 4–5 条，
> 按约 10–20% 的存活率算几乎全灭（实测 11 区仅 6 条，5 区可达 25 条）。

**示例**

```
# 单地区，Socks2VLESS 订阅源
/api/proxies?region=JP&protocol=socks5&format=txt&limit=50

# 多地区聚合（均摊名额）—— 推荐用重复参数，URL 里没有逗号
/api/proxies?region=US&region=JP&region=HK&protocol=socks5&format=txt&limit=50&distribute=balance

# 不校验，直接拿原始列表
/api/proxies?region=US&check=0&limit=50
```

> **为什么多地区推荐重复参数而不是逗号？**
> 逗号在 URL 里会被编码成 `%2C`。如果你把 URL 再交给订阅生成器（如 Socks2VLESS）二次编码一次，
> `%2C` 会变成 `%252C`，服务端解析出的地区码变成一整串乱码，导致源数据 404、接口返回 **502**。
> 用 `?region=US&region=JP&region=HK` 则完全不含逗号，怎么编码都不会坏。
> （服务端同时也做了容错：即使收到被二次编码的逗号，也能还原并正常返回。）

**JSON 返回**（给人看 / 给脚本用，字段最全）

```json
{
  "region": "US,JP",
  "protocol": "socks5",
  "checked": true,
  "cached": false,
  "total_in_source": 251,
  "count": 4,
  "checked_at": "2026-10-03T08:12:27.318Z",
  "proxies": [
    { "ip": "1.2.3.4", "port": 1080, "protocol": "socks5", "country": "US", "rt": 182, "colo": "NRT" }
  ],
  "notice": ""
}
```

**TXT 返回**（给订阅生成器用，**必须选这个**）

```
socks5://1.2.3.4:1080#US
socks5://5.6.7.8:8080#JP
```

`#` 后面是来源地区码，订阅工具（Socks2VLESS、Clash 等）会把它显示成节点别名，这样订阅里也能看出用的是哪个地区。

> **为什么订阅生成器不能用 JSON？**
> Socks2VLESS 的 `socks5api` 参数期望的是「每行一个代理地址」的纯文本，它不解析 JSON——
> 喂 JSON 会拿到空订阅。所以 `format` 一律选 `txt`。
> JSON 适合自己调试：能看到每条的 `rt` 延迟、`colo` 出口节点、地区分布，用来判断哪些地区质量好。

- `rt`：延迟毫秒数（`check=1` 时才有），`colo`：Cloudflare 出口节点，便于挑最快节点
- **`proxies` 已按 `rt` 升序排列**——延迟最低的排在最前面，订阅生成器优先拿到最快的节点
- `country`：该条代理是从哪个地区源取出来的（源数据标注）。⚠️ 它与 IP 真实归属地**可能不一致**（免费代理常见），代理软件里显示的地区以实测 IP 为准
- `cached`：`true` 表示命中 KV 缓存（2 分钟软 TTL），`false` 表示本次实时校验
- `cache_age_ms`：命中的缓存有多陈旧（毫秒）。配合 `notice` 可判断是不是拿到的旧快照
- `pending`：`true` 表示缓存还没就绪，本次返回的是**未校验**的原始取样列表，后台正在校验（见第 8 章）
- `notice`：限额/降级提示（例如 socks4 被排除、校验服务不可用、部分校验超时）
- `X-Proxy-Cache` 响应头：`HIT` / `STALE` / `PENDING` / `MISS`，排查订阅超时先看它

### ⚠️ 给订阅生成器用时：KV 是必需项，不是可选项

Socks2VLESS 这类订阅生成器拉取上游 API 时**只等 2~3 秒**，而实时校验需要 7~16 秒。
实测对比（同一个 API，经订阅服务）：

| 我们的 API 响应耗时 | 订阅服务拿到的结果 |
|---|---|
| 0.3s（命中缓存） | **12 个节点** ✅ |
| 7.6s（实时校验） | **0 个节点** ❌ |

所以接口实现了 **「永不阻塞」三段式**（在 stale-while-revalidate 基础上再补了冷启动兜底）：

| 情况 | 行为 | 响应头 |
|---|---|---|
| ① 缓存命中（新鲜） | 立刻秒回 | `X-Proxy-Cache: HIT` |
| ② 缓存命中（超过 2 分钟） | 立刻秒回旧快照 + `waitUntil` 后台刷新 | `X-Proxy-Cache: STALE` |
| ③ **缓存未命中**（首次 / 刚重新部署） | **立刻秒回未校验的原始取样列表** + 后台真实校验并写 KV | `X-Proxy-Cache: PENDING` |
| ④ 显式 `wait=1` | 才同步阻塞等校验（浏览器手动刷新 / 调试用） | `X-Proxy-Cache: MISS` |

第 ③ 条是这次的关键修复：旧版本在缓存为空时会让请求干等 9 秒的实时校验，
订阅服务 2.5 秒超时直接拿到 0 节点。现在**任何一次请求都在毫秒级返回内容**，
第一次拿到的可能是未校验列表，约 10 秒后自动就是已校验的存活列表。

> 缓存新鲜窗口 2 分钟，硬上限 24 小时。实际新鲜度 ≈ 客户端的轮询间隔。

**结论**：只做手动导出/查看 → KV 可选；要给订阅生成器用 → **必须绑定 KV**（6.2 节）。
未绑定 KV 时无处写缓存，接口会退回同步校验（约 9 秒），订阅服务超时风险仍在。

**首次使用建议**（做一次即可，之后永远秒回）：

1. 部署并绑定 KV 后，浏览器打开一次 API URL 并**加上 `&wait=1`**（例如
   `...&region=US&distribute=proportion&wait=1`）——这次会等几秒，等它转完
2. 再让代理软件更新订阅 → 第一次就是已校验的存活节点

> 如果懒得预热也没关系：现在第一次拉取会秒回未校验列表（`pending: true`），
> 不会再超时，等 10 秒后重新更新订阅就是校验过的了。

> **订阅专用的 URL 不要加 `wait=1`**。前端生成的聚合 URL 默认就不带，直接用即可。

> **socks4 说明**：第三方校验服务不支持 socks4。`check=1` 时会自动排除并在 `notice` 提示；需要 socks4 请用 `check=0`。

---

## 9. 部署后验证清单

按顺序确认，5 分钟内可完成：

```bash
# ① 静态站
https://<你的域名>/                    → 页面正常、地区卡片有数据

# ② API（关键！）
https://<你的域名>/api/proxies?region=HK&protocol=socks5&format=txt&limit=10
                                       → 返回 10 行 socks5://ip:port

# ③ 多地区均衡
https://<你的域名>/api/proxies?region=US,JP&format=json&limit=10&check=0
                                       → region 显示 "US,JP"，两个地区都有条目

# ④ 页面内聚合 URL
选几个地区 → 面板「聚合 API URL」→ 域名应为真实域名（不再是 null）
```

第 ② 步能返回数据，就说明 `_worker.js` 和 ASSETS 绑定都正常工作。

### ⑤ 确认部署的是「永不阻塞」新版（订阅能否拉到节点的决定性一步）

```bash
curl -sD- -o /dev/null \
  "https://<你的域名>/api/proxies?region=US&protocol=socks5&format=txt&check=1&limit=50" \
  | grep -i x-proxy-cache
```

- 返回 `X-Proxy-Cache: HIT` / `STALE` / `PENDING` → **新版已生效**，订阅不会超时 ✅
- 什么都没有 → 还是旧包，重新上传 `pages-dragdrop.zip`（旧版缓存 TTL 只有约 15 秒，
  隔一会儿就失效，订阅服务每次都会撞上 9 秒冷启动而超时）

再连着请求两次，看第二次是否降到 1 秒以内且内容不变——是则 KV 缓存正常。

---

## 10. 更新与回滚

### 更新代码

改了源码后：

```bash
python build_deploy.py    # 重新生成 deploy/ 下所有产物
```

然后按原方式重新上传（拖拽或 Wrangler）。

### 回滚

Pages 保留**每一次部署记录**，无需 Git：

项目 → **Deployments** → 找到上一个正常版本 → **⋯** → **Rollback to this deployment**

> 注意：Direct Upload 项目**无法事后切换回 Git 集成**。如果将来想要 Git 自动部署，需要新建一个 Pages 项目。

---

## 11. 额度与成本

免费档参考（具体以 [官方定价页](https://developers.cloudflare.com/workers/platform/pricing/) 为准）：

| 资源 | 免费档额度 | 本项目消耗 |
|---|---|---|
| Functions 请求 | 10 万/天 | 每次 API 调用算 1 次 |
| 单次调用子请求 | **50 次** | 校验 N 个代理 = N 次子请求（故 `MAX_CHECKS=50`） |
| KV 写入 | 1,000/天 | 配了缓存才消耗 |
| KV 读取 | 10 万/天 | 同上 |
| D1 写入 | 10 万行/天 | 未启用 D1 则不消耗 |

**典型场景**：10 个地区各校验 50 个 = 10 次调用（占日额度的 0.01%）+ 500 次子请求。**免费档完全够用，无需付费。**

---

## 12. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 页面正常但 `/api/proxies` 404 | 拖拽了带 `functions/` 的包 | 改用 `pages-dragdrop.zip`（`_worker.js` 版） |
| 页面空白/资源 404 | 拖拽时把外层文件夹也拖进去了 | 拖文件夹**里面**的内容，或直接拖 zip |
| 页面提示「已回退本地快照（未校验）」 | 本地 `file://` 打开，或 API 不可用 | 部署到线上后消失；本地请用 `wrangler pages dev` |
| 聚合 URL 显示 `null/api/proxies` | 本地打开，无真实域名 | 部署后自动变成真实域名 |
| 全部代理都不存活 | 校验服务临时不可用 | 接口会降级返回未校验列表，稍后重试 |
| socks4 一条都没有 | 校验服务不支持 socks4 | 正常，用 `check=0` 取原始 socks4 |
| 接口返回 502 `source fetch failed` | region 被二次编码（逗号变 `%252C`）或含非法地区码 | 改用重复参数 `region=US&region=JP`；服务端会自动过滤非法码 |
| 代理软件/生成器拉取很慢甚至超时 | 未绑定 KV 时会同步等实时校验（7~16 秒） | 绑定 KV（见 6.2）后走「永不阻塞」默认秒回；临时方案用 `check=0` |
| 订阅里混入 `https://` 导致解析失败 | 用了 `protocol=all` | 给订阅生成器一律用 `protocol=socks5` |
| 国内加载慢/拉不到数据 | jsDelivr 被干扰 | 页面「自定义源」填国内镜像，如 `https://ghfast.top/https://raw.githubusercontent.com/proxifly/free-proxy-list/main` |
| 选了 10+ 个地区却只返回个位数 | 50 个校验名额被均摊到每个地区（每区仅 4–5 条），免费代理存活率约 10–20%，分太薄就几乎全灭 | **地区数控制在 3–5 个**；或改用 `distribute=proportion` 让源多的大地区多占名额 |
| 订阅生成器返回「0 个节点 / 空订阅」 | 生成器拉取上游 API 通常只等 **2~3 秒**，而实时校验要 7~16 秒，超时就返回空 | ① **必须绑定 KV**（见 6.2）启用「永不阻塞」；② 部署/改配置后先在浏览器打开 API URL **加 `&wait=1`** 预热一次；③ 仍不行就临时用 `check=0`；④ 用 `curl -D-` 看响应头 `X-Proxy-Cache` 确认是 HIT 而不是每次都 PENDING |
| 订阅能拉到节点但很多不能用 | 拉到的是冷启动的**未校验**列表（`X-Proxy-Cache: PENDING`） | 等 10 秒后重新更新订阅，第二次起就是已校验的存活节点 |
| 每次请求都是 `PENDING`，永远拿不到校验结果 | KV 没绑定成功（变量名不是 `PROXY_CACHE`）或绑定后没重新部署 | 检查 Settings → Functions → KV namespace bindings 的变量名是 **`PROXY_CACHE`**，改完**必须重新部署**才生效 |
| 代理软件日志 `net_http_ssl_connection_failed` / `net_io_eof` | 订阅内容为空或节点全不可用，导致建连失败 | 按上一条处理；确认 API URL 直连能返回代理行 |
| 选了 LU 之后输出质量骤降 | LU 源有 **32,800 条** socks5，占全部源的九成 | `proportion` 模式下 LU 会吃掉 48/50 名额；且解析 3 万行 CSV 有触发 CPU 上限的风险，**建议不要选 LU** |
| 返回 `Error 1102` / 页面报「超出资源限制」 | 免费档 CPU 上限 10ms/请求，地区源太大（如 LU）时解析超时 | 去掉 LU 等超大地区；或升级付费档（CPU 上限可调至 30s+） |

---

## 13. 本地开发与重新打包

### 本地起静态服务（仅页面，API 走回退）

```bash
python -m http.server 8848
# http://localhost:8848
```

### 本地跑完整环境（页面 + API）

```bash
npx wrangler pages dev deploy/pages-wrangler
```

### 测试

```bash
node test_smoke.js        # 前端 46 项
node test_smoke_api.mjs   # API 33 项
```

### 重新生成部署包

```bash
python build_deploy.py
```

产物：

```
deploy/
├── README.md                             部署说明（不打进 zip）
│
├── pages-dragdrop/                       ① Pages 拖拽上传  ★推荐
│   │                                        （内含 _worker.js，文件名不可改）
│   ├── _worker.js
│   ├── index.html
│   └── assets/{app.js, i18n.js, style.css}
├── pages-dragdrop.zip                    ① 的压缩包，拖这个
│
├── pages-wrangler/                       ② Pages + Wrangler CLI
│   │                                        （内含 functions/api/proxies.js）
│   ├── index.html
│   ├── assets/{app.js, i18n.js, style.css}
│   └── functions/api/proxies.js
├── pages-wrangler.zip                    ② 的压缩包（Wrangler 只吃目录，zip 仅留存）
│
└── worker.js                             ③ Workers 复制粘贴（仅 API，无静态站）
```

**命名规则**：文件名即部署方式 —— `pages-*` 走 Pages，`worker.js` 走 Workers。

> `deploy/` 是生成物，**不要手改里面的文件**。要改逻辑请改 `functions/api/proxies.js`，然后重跑构建脚本。

---

## 附：源码结构

```
index.html                 页面
assets/app.js              前端主逻辑（选地区/筛选/导出/聚合 URL）
assets/i18n.js             149 地区中文名 + 城市映射
assets/style.css           样式
functions/api/proxies.js   ★ API 源码（改这里）
build_deploy.py            部署包构建脚本
all.csv                    本地数据快照（仅测试用，不部署）
test_smoke.js              前端测试
test_smoke_api.mjs         API 测试
wrangler.toml              Wrangler 配置
.assetsignore              上传排除清单
```
