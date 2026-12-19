# 静态资源性能优化（v73-assets）

范围：`mirror-gateway/server.js` 的静态服务、`web/index.html`、`scripts/bundle-web.mjs`、生成的 `web/css/all.css` 与 `web/css/all.manifest.json`。未修改 `web/js/**`、`web/css/**` 源文件内容、`tests/**` 及其他 `mirror-gateway/**`。

## 1. 现状与问题

- `web/index.html` 原来有 51 个同源 `<link rel="stylesheet">`，零构建、无压缩。
- `serveStatic` 已有 `ETag`/`304` 与 `Cache-Control: no-cache`，但 `Accept-Encoding: gzip` 仍返回明文。
- 主要明文资产：`web/js/app.js` 206,078 B、`web/js/components/chat-stream.js` 约 100 KB、51 个 CSS 共 356,964 B。
- 本机 `:8790` 的基线响应（改动前实测）：`GET /js/app.js` 带 `Accept-Encoding: gzip` 仍为 `Content-Length: 206078`、无 `Content-Encoding`。

## 2. 测量方法

- 字节数：`fs.readFileSync` 原始字节；gzip 用 `zlib.gzipSync(..., { level: 6 })`（与线上一致）；每个文件单独压一次，以及整包压一次。
- HTTP 行为：在**隔离端口**启动当前 `mirror-gateway/server.js`（临时 `MIRROR_DATA_DIR`、假 DSH、临时 `WEB_ROOT`），用 `node:http` 原始请求（不自动解压）检查 `Content-Encoding`、`Vary`、`ETag`、`Content-Length`、304、HEAD。
- 请求数与耗时（浏览器）：Chrome 159 headless（`--headless=new`，独立临时 profile，`Network.setCacheDisabled: true`），访问隔离网关的 `/?user=alice`，等应用 online 后读取 `performance.getEntriesByType('resource')` / `navigation` / `first-contentful-paint`。对比：
  - 基线：`git archive HEAD` 解出的原始 `mirror-gateway/` + `web/`（51 个 CSS link、无 gzip）；
  - 当前：本工作区（1 个 CSS bundle + gzip）。
  - 每边 5 次，取中位数；另记第 1 次冷启动。
- 请求数/耗时（HTTP）：当前网关，`http.Agent({ keepAlive: true, maxSockets: 6 })`，51 个 CSS 身份请求 vs 1 个 `all.css` gzip 请求，5 次取中位数；gzip 缓存已预热。
- 说明：测量期间其他子代理仍在修改 `web/js/**`，所以整页数字包含那些改动；CSS 字节/请求数与压缩行为是本次改动直接造成的。

## 3. 已落地

### 3.1 `serveStatic` gzip

文件：`mirror-gateway/server.js`。

- 按 `Accept-Encoding` 协商：支持 `gzip` / `x-gzip`、q 值（`gzip;q=0` 拒绝、`gzip;q=0.5` 接受）、`*` 通配；仅 `br` 时回退 identity。
- 响应头：`Content-Encoding: gzip`、`Vary: Accept-Encoding`（仅对可压缩且 ≥1 KB 的资产）、压缩后的 `Content-Length`；`Cache-Control: no-cache`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 保持不变。
- ETag 区分表示：identity 为 `W/"<size>-<mtime>"`，gzip 为 `W/"<size>-<mtime>-gzip"`；304 只在对应表示的 ETag 匹配时返回，避免 gzip/明文互相误判 304。304 同样带 `Vary`。
- 压缩缓存：`Map` 按（真实路径 + size + mtime）缓存 gzip body，LRU 上限 256 条 / 32 MB；文件改动后 key 变化，自动重压。
- 小文件（<1 KB）不压；压缩后不比原文小则不压。
- `HEAD` 返回与 GET 一致的压缩头与压缩后的 `Content-Length`，无 body；identity 路径仍走原来的流式读取。
- 压缩级别 6；首次压缩成本（实测）：`all.css` 约 9.8 ms、`app.js` 约 7.6 ms、`chat-stream.js` 约 4.1 ms，之后命中缓存不再压缩。
- 可压缩扩展名：html/htm/css/js/mjs/json/map/svg/txt/xml/wasm。

### 3.2 CSS 请求数：51 → 1

文件：`scripts/bundle-web.mjs`、`web/index.html`、生成的 `web/css/all.css`、`web/css/all.manifest.json`。

- 保留全部 51 个源 CSS 文件不删；`web/index.html` 只引一个 `./css/all.css`。
- `all.manifest.json` 的 `order` 数组是级联顺序的唯一来源；`sources` 记录每个源文件的 `size`/`mtimeMs`/`sha256`。源文件顺序与原 `index.html` 的 link 顺序完全一致。
- 构建命令：
  - `node scripts/bundle-web.mjs`（生成/更新 `all.css` + manifest）
  - `node scripts/bundle-web.mjs --check`（缺失或过期时 exit 1，适合 CI）
  - `node scripts/bundle-web.mjs --watch`（开发时监听 `web/css` 自动重建）
  - `node scripts/bundle-web.mjs --from-index`（从 `index.html` 的逐文件 link 重新播种顺序）
- 防“改了源 CSS 忘记重建”的坑：网关在每次请求 `css/all.css` 时读取 manifest，对比 `order` 与每个源的 `size`/`floor(mtimeMs)`。任一源更新、增删或 `order` 被改，就不发送旧的 `all.css`，而是按 `order` 现场拼接源文件并返回（ETag 为 `W/"dyn-..."`，并打节流 warning）；`all.css` 只作为“确认新鲜”时的快路径。源文件改完刷新页面即生效，不需要先跑构建。
- 因此：开发时忘记重建不会上线旧样式；CI 可用 `--check` 防呆；`all.css` 与 manifest 随仓库提交，生产静态服务直接读文件。
- 已确认 51 个源 CSS 中没有 `url(...)`、`@import`、`@charset`，合并后相对路径语义不变。

## 4. 数字

### 4.1 单文件字节（identity → gzip）

| 资产 | 原始 | gzip | 降幅 |
|---|---:|---:|---:|
| `web/index.html`（改造后，1 个 link） | 2,846 B | 1,211 B | 57.4% |
| `web/js/app.js` | 206,078 B | 55,574 B | 73.0% |
| `web/js/components/chat-stream.js`（测试时工作区值；HEAD 为 103,986 B） | 107,151 B | 28,391 B | 73.5% |
| `web/css/all.css`（51 源合并） | 357,074 B | 57,657 B | 83.9% |

- 51 个 CSS 原始合计 356,964 B；逐个 gzip 合计 80,322 B；合并后单个 gzip 57,657 B，比逐文件 gzip 之和再小约 28.2%（少 50 套响应头/压缩流开销）。
- 改造前 `index.html` 原始 6,000 B（含 51 个 link），改造后 2,846 B。

### 4.2 请求数 / 整页传输（Chrome 159，localhost，cache disabled，5 次中位数）

| 指标 | 基线（HEAD，51 link，无 gzip） | 当前（1 bundle + gzip） |
|---|---:|---:|
| CSS 请求数 | 51 | 1 |
| CSS transfer | 372,264 B | 57,957 B |
| 整页资源请求数 | 104 | 55 |
| 整页 transfer | 1,315,335 B | 342,691 B（-73.9%） |
| First Contentful Paint | 176 ms | 128 ms |
| DOMContentLoaded | 177 ms | 123 ms |
| load | 182.5 ms | 142.6 ms |
| 第 1 次冷启动 load | 317.1 ms | 301.5 ms |

- 当前树的 `chat-stream.js` 在测量时比 HEAD 大（107,151 vs 103,986 B，其他代理并发改动），整页数字仍包含该差异；CSS 侧是纯收益。
- 冷启动第 1 次会多付首次 gzip 压缩（`all.css` 约 10 ms），之后走缓存。

### 4.3 HTTP 资产集耗时（当前网关，localhost，keep-alive，maxSockets=6，warm gzip cache）

| 场景 | 中位数 | 字节 |
|---|---:|---:|
| 51 个 CSS，identity | 30.7 ms | 356,964 B |
| 1 个 `all.css`，gzip | 1.58 ms | 57,657 B |
| `app.js` identity → gzip | 3.22 ms → 1.21 ms | 206,078 → 55,574 B |
| `chat-stream.js` identity → gzip | 2.26 ms → 1.26 ms | 107,151 → 28,391 B |

localhost 下绝对耗时很小（30 ms 级），但请求数、首屏渲染阻塞和字节数在远程/容器/移动网络下会放大；CSS 合并 + gzip 是低风险且可回退的改动。

## 5. 验证

- `node .lead-chrome-test/v73-assets-test.mjs`：**37/37 通过**。覆盖 gzip 协商（q=0/q=0.5/`*`/仅 br）、gzip/identity ETag 区分、304 正反向、HEAD、<1 KB 不压、字节对比、`all.css` 与源拼接一致、stale 回退、真实 headless Chrome 页面加载（1 个 CSS 请求、gzip、2068 条 CSS 规则、composer 圆角 22px、应用 online、无 console error/异常）。
- `node tests/run-all.mjs`：**21/21**（见最终运行输出）。
- `node --check`：`mirror-gateway/server.js`、`scripts/bundle-web.mjs`、`.lead-chrome-test/v73-assets-test.mjs` 均通过。
- 未重启 `:8790`；新代码在隔离端口验证，接入时需重启网关生效。

## 6. 建议（未做项与理由）

1. **Brotli（`br`）**：已实测 q5 相对 gzip 还能省：`app.js` 50,228 vs 55,574 B（-9.6%）、`all.css` 52,401 vs 57,657 B（-9.1%）、`chat-stream.js` 26,994 vs 28,391 B（-4.9%）、`index.html` 1,015 vs 1,211 B（-16.2%）。本次任务只要求 gzip；若加，需要像 gzip 一样按编码维护缓存与 `-br` ETag，并把 `Vary` 保持为 `Accept-Encoding`。风险低，建议下一步做。
2. **预压缩文件**：构建时生成 `.gz`/`.br` 并让 `serveStatic` 直接读，可省掉首次请求的 4–10 ms 压缩 CPU。当前懒压缩 + 缓存已足够，且不增加构建产物；暂不做。
3. **带 hash 的长期缓存**：当前仍是 `Cache-Control: no-cache` + ETag/304。要做到 `max-age=31536000, immutable`，需要给 `all.css`/JS 文件名加内容 hash 并重写模块 import，改动面大，超出本次范围。
4. **JS 请求数**：整页仍有约 40 个 ES module 请求（共 55 个资源）。JS 打包/压缩模块导入或上 HTTP/2 多路复用是剩余最大杠杆；`web/js/**` 归其他代理，本次不动。HTTP/2 需要 TLS/反向代理，也不在本机演示范围内。
5. **CSS 去重/清理旧层**：51 个版本层叠加，源 CSS 357 KB；删旧规则可进一步减小，但视觉回归风险高，建议单独做视觉回归后处理。
6. **构建流程接入**：仓库没有根 `package.json`；建议在 CI/启动脚本里加 `node scripts/bundle-web.mjs --check`，开发时用 `--watch`。本次已提供脚本与文档，未改根配置。

## 7. 兼容性注意

- 旧的一次性校验脚本（`.lead-chrome-test/v53-ui-audit.mjs`、`v59-ui-smoke.mjs`、`v64-retry-test.mjs`）断言 `index.html` 中存在逐文件 `<link>`（例如 `v64-retry.css` 恰好一次、`v53-polish.css` 是最后一个 stylesheet）。改为单 bundle 后这些断言不再适用，需要按新结构更新；`tests/run-all.mjs` 的正式回归套件不受影响。本次未改这些旧脚本（不在可写范围）。实测 `v64-retry-test.mjs` 为 **12 passed / 1 failed**，唯一失败是 “index.html loads v64-retry.css exactly once”（现在该规则在 `all.css` 中，源文件未删）；其余 12 项通过。`v53-ui-audit` / `v59-ui-smoke` 的浏览器断言同样假设逐文件 stylesheet，尚未重跑。
- `web/css/all.css` 是生成文件，请勿手改；改源 CSS 后运行构建或保持 `--watch`。即使忘记构建，网关也会走 stale 动态拼接，不会返回旧样式。
