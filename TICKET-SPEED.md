# TICKET-SPEED — 电影票用例 390 秒耗时分析与提速（v54-ticketspeed）

- 分析对象：v4.8 复测成功的澳门漫威电影票任务（spa-tester，自动批准），session `session-01612b32-4315-4cef-b17a-9ec17a91bdfe`（`conv-ticket-run2`）。
- 会话文件：`dsh-standalone/.dsh-home/sessions/--home-aoi-bishe-dockerdemo-.agent-workspaces-spa-tester-conv-ticket-run2--/session-01612b32-4315-4cef-b17a-9ec17a91bdfe/session.v4.jsonl.zstd`
  - Node 24 `zlib.zstdDecompressSync` 解压：压缩 173,682 字节 → 457,521 字节 / 321 条 JSONL；`zstd` 命令未安装。
  - 事件：`step/start` 55、`assistant/message` 55、`tool/call` 55、`tool/result` 55、`step/end` 55、`llm/retry` 7、`llm/retry-started` 7、`turn/start` 1、`turn/end` 1、`web/deepseek-search-llm-request` 4。
- 模型：`deepseek-v4.1-flash`，`reasoningEffort=high`（取自 `request/header`）。
- 时间基准：`turn/start` 为 0s；`turn/end` 在 385.78s（任务层 390s 包含启动/收尾开销）。

## 结论摘要

1. **时间几乎全部花在串行 LLM 往返**：55 个 step 的 step/start→assistant/message 共 **364.1s（94.3%）**，平均 **6.62s/步**；真正执行工具只占 **19.8s（5.1%）**；审批等待 **0s**（自动批准，`browser_session_open` 仅 0.9s）。
2. **第二个大头是"冗余探索步数"**：55 次工具调用里 31 次是只读探查（extract 10 / find 11 / locate 5 / screenshot 3 / get_links 1 / scroll 1）。步骤 33（t≈200.6s）的 `browser_extract_page` 已返回银河官网场次 + 票价 + URL；之后又花了 **185s（48%）** 做第二次截图、第二制式、英皇官网。
3. **失败/重试开销不大但可省**：7 次 `llm/retry`（全为 TRANSPORT）额外约 **12.6s（3.3%）**；5 次工具错误中，google 搜索被 DNS 拦截（1 次）、内置 `web_search` 401（1 次）、`STALE_REF`（2 次）、Cookie 遮挡（1 次）。
4. **与 Muse 3 分钟差距的主因不是浏览器慢，而是"每调一个工具就多一轮约 6.6s 的模型往返"**：Muse 的浏览器卡片在一轮里连续操作、约 3 分钟返回；本链路 55 步 × 6.6s ≈ 364s。要逼近 3 分钟，必须先把步数从 55 压到 ~30（提示词已改），再配合模型推理档位/更早收尾提醒（建议，未在本次改动范围内）。

## 一、总览

| 指标 | 数值 |
|---|---|
| turn 墙钟 | 385.8s |
| LLM 往返合计 | 364.1s（94.3%），55 步，均值 6.62s，最慢 19.4s（step 5）/ 15.4s（step 37）/ 14.8s（step 32） |
| 工具执行合计 | 19.8s（5.1%），55 次调用，单次中位 0.2s，最慢 3.0s（首家 bing 搜索） |
| 审批等待 | 0s（自动批准；v48 同一用例曾等 186.6s） |
| LLM 重试 | 7 次（全部 TRANSPORT），失败尝试 + 退避约 12.6s |
| 工具错误 | 5 次 / 55（9.1%） |
| 最终回答生成 | 9.0s（step 55；计入上面的 LLM 合计） |

## 二、完整时间线（55 步 / 55 次工具调用）

时间列 = 该步 `tool/call` 发生时刻（s，相对 `turn/start`）；LLM 列 = 该步 `step/start`→`assistant/message` 耗时，↻ 表示该步发生 1 次 TRANSPORT 重试；工具列 = `tool/call`→`tool/result` 耗时。`browser_` 工具名省略了 `mcp__mcp-browser__` 前缀。

| 步 | t(s) | LLM(s) | 工具 | 工具(s) | 结果摘要 |
|---|---|---|---|---|---|
| 1 | 5.0 | 4.9 | todo_write | 0.0 | Updated todo list: 3 pending, 1 in progress, 0 completed. |
| 2 | 9.6 | 4.5 | browser_session_open | 0.9 | { "ok": true, "sessionId": "1a5ea771b7885cc8f9ab4e59", "wsPath": "/ws/mirror/1a5ea771b7885cc8f9ab4e59", "statu |
| 3 | 13.7 | 3.2 | browser_search | 0.1 | Error: 网关错误 INVALID_URL：域名解析结果指向回环、私网、链路本地或云元数据地址，已拦截 |
| 4 | 17.8 | 4.0 | browser_search | 3.0 | 以下为 bing 搜索结果页的真实页面文本（查询：澳门 影院 官网 电影 场次 购票，URL：https://www.bing.com/search?q=%E6%BE%B3%E9%97%A8%20%E5%BD%B1%E9 |
| 5 | 40.2 | 19.4 | bash | 0.3 | 2026-12-18 Friday +08 23:15 |
| 5 | 40.5 | 19.4 | web_search | 0.2 | Error: DeepSeek API error (HTTP 401): Authentication Fails, Your api key: ****5Di4 is invalid (request_id: 83b |
| 6 | 44.2 | 3.5 | browser_search | 2.3 | 以下为 bing 搜索结果页的真实页面文本（查询：site:galaxymacau.com 影院 復仇者聯盟5 澳門 2026 12 18，URL：https://www.bing.com/search?q=site%3 |
| 7 | 51.0 | 4.4 | browser_search | 2.3 | 以下为 bing 搜索结果页的真实页面文本（查询：Galaxy Macau cinema official showtimes tickets Macau 银河影院 官方 购票，URL：https://www.bing. |
| 8 | 57.4 | 4.0 | browser_navigate | 1.0 | 导航成功。 会话：1a5ea771b7885cc8f9ab4e59 URL：https://www.galaxymacau.com/zh-hant |
| 9 | 61.9 | 3.5 | browser_extract_page | 0.0 | 銀河娛樂集團旗下成員 星際酒店 澳門百老匯 銀河國際會議中心 銀河賞 交通指南 登錄 \| 加入 Language 最新優惠 酒店住宿 餐飲 購物 精彩體驗 門票及表演 會議及活動 工銀澳門銀河信用卡 了解更多 了解更多  |
| 10 | 67.5 | 5.6 | browser_get_links | 0.0 | 当前页面没有匹配的可访问链接。 这通常是 SPA（服务端只返回 HTML 壳、内容由 JS 渲染）或元素尚未渲染完成，属于正常结果。 不要用 bash/curl 下载或分析 main.js，也不要猜 JS 路由；请改用浏 |
| 11 | 71.9 | 4.3 | browser_locate | 0.1 | 当前页面：銀河度假：世界級的亞洲度假勝地 URL：https://www.galaxymacau.com/zh-hant/ revision=1（页面没变时可直接复用候选的 ref；若返回 STALE_REF 请重新 b |
| 12 | 76.3 | 4.3 | browser_click | 0.1 | Error: STALE_REF：元素引用 ref=e13 已失效（元素不存在或页面已变化），本次未执行任何点击；请重新 browser_locate 获取最新候选与 ref。 |
| 13 | 81.6 | 5.1 | browser_find | 0.1 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：銀河度假：世界級的亞洲度假勝地 URL：https://www.galaxymacau.com/zh-hant/ revision=2（页面没变时可用返回的 ref  |
| 14 | 85.6 | 3.9 | browser_click | 0.3 | 已点击元素：ref=e13 <a> 門票及表演（selector=div:nth-of-type(2) > div:nth-of-type(1) > div:nth-of-type(1) > div:nth-of-typ |
| 15 | 89.9 | 4.1 | browser_extract_page | 0.0 | 銀河娛樂集團旗下成員 星際酒店 澳門百老匯 銀河國際會議中心 銀河賞 交通指南 登錄 \| 加入 Language 最新優惠 酒店住宿 餐飲 購物 精彩體驗 門票及表演 銀河綜藝館 G Box 「銀河影院」 百老匯舞台 娛 |
| 16 | 100.7 | 10.7 | browser_find | 0.0 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：頂級娛樂魅力匯銀河 \| 澳門銀河，世界級的亞洲度假勝地 URL：https://www.galaxymacau.com/zh-hant/ticketing/ revi |
| 17 | 104.6 | 3.8 | browser_click | 0.2 | 已点击元素：ref=e173 <a> 「銀河影院」（selector=div:nth-of-type(2) > div:nth-of-type(1) > div:nth-of-type(3) > div:nth-of-t |
| 18 | 108.6 | 3.8 | browser_extract_page | 0.0 | 銀河娛樂集團旗下成員 星際酒店 澳門百老匯 銀河國際會議中心 銀河賞 交通指南 登錄 \| 加入 Language 最新優惠 酒店住宿 餐飲 購物 精彩體驗 門票及表演 會議及活動 工銀澳門銀河信用卡 立即預訂 關閉 獨家 |
| 19 | 112.2 | 3.6 | browser_find | 0.0 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：「銀河影院」 \| 澳門銀河，世界級的亞洲度假勝地 URL：https://www.galaxymacau.com/zh-hant/cinema/ revision=4 |
| 20 | 117.0 | 4.7 | browser_locate | 0.0 | 当前页面：「銀河影院」 \| 澳門銀河，世界級的亞洲度假勝地 URL：https://www.galaxymacau.com/zh-hant/cinema/ revision=5（页面没变时可直接复用候选的 ref；若返回 |
| 21 | 121.3 | 4.2 | browser_scroll | 0.0 | 已滚动页面：deltaY=1200 |
| 22 | 125.0 | 3.6 | browser_locate | 0.0 | 当前页面：「銀河影院」 \| 澳門銀河，世界級的亞洲度假勝地 URL：https://www.galaxymacau.com/zh-hant/cinema/ revision=6（页面没变时可直接复用候选的 ref；若返回 |
| 23 | 130.5 | 5.5 ↻ | browser_extract_page | 0.0 | 最新優惠 酒店住宿 餐飲 購物 精彩體驗 門票及表演 會議及活動 工銀澳門銀河信用卡 立即預訂 關閉 獨家豪華貴賓影院 「銀河影院」 獨家豪華貴賓影院 「銀河影院」 營業時間 星期一至星期五： 上午10時30分至凌晨12 |
| 24 | 135.1 | 4.5 | browser_find | 0.1 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：「銀河影院」 \| 澳門銀河，世界級的亞洲度假勝地 URL：https://www.galaxymacau.com/zh-hant/cinema/ revision=7 |
| 25 | 139.9 | 4.7 | todo_write | 0.0 | Updated todo list: 1 pending, 1 in progress, 2 completed. |
| 26 | 146.1 | 6.2 ↻ | browser_navigate | 1.2 | 导航成功。 会话：1a5ea771b7885cc8f9ab4e59 URL：https://cinematicketing.galaxymacau.com/showtimes?wapid=GALAXY_WEB_PROD_ |
| 27 | 152.6 | 5.2 ↻ | browser_extract_page | 0.0 | !(function () {var a = window.__ICE_APP_CONTEXT__ \|\| {};var b = {"appData":null,"loaderData":{"/index/layout": |
| 28 | 157.8 | 5.2 ↻ | browser_screenshot | 0.3 | { "ok": true, "mimeType": "image/jpeg", "bytes": 5797, "approxBase64Chars": 7732, "maxBytes": 1000000, "viewpo |
| 29 | 165.2 | 7.0 | browser_locate | 0.0 | 当前页面：(无标题) URL：https://cinematicketing.galaxymacau.com/showtimes?wapid=GALAXY_WEB_PROD_S_MPS&cinemaId=53001&fi |
| 30 | 172.8 | 7.6 | browser_click | 0.0 | Error: STALE_REF：元素引用 ref=e1 已失效（元素不存在或页面已变化），本次未执行任何点击；请重新 browser_locate 获取最新候选与 ref。 |
| 31 | 178.6 | 5.8 | browser_find | 0.0 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：「銀河影院」 \| 澳門銀河，世界級的亞洲度假勝地 URL：https://cinematicketing.galaxymacau.com/showtimes?wapi |
| 32 | 193.5 | 14.8 | browser_click | 0.1 | 已点击元素：<button> 同意（selector=#icirena-accept-btn-1797607061248） URL：https://cinematicketing.galaxymacau.com/show |
| 33 | 200.6 | 6.9 | browser_extract_page | 0.0 | 首頁 影片 活動&會員卡 我的 返回 繁體中文 【Infinity Vision】復仇者聯盟5：末日降臨 B 151分鐘\|超級英雄 上映日期: 2026-12-16 導演: 安東尼羅素、喬羅素 主演: 羅拔唐尼、基斯伊雲 |
| 34 | 213.3 | 12.7 ↻ | browser_screenshot | 0.2 | { "ok": true, "mimeType": "image/jpeg", "bytes": 74003, "approxBase64Chars": 98672, "maxBytes": 1000000, "view |
| 35 | 225.2 | 11.7 ↻ | browser_navigate | 0.4 | 导航成功。 会话：1a5ea771b7885cc8f9ab4e59 URL：https://cinematicketing.galaxymacau.com/showtimes?wapid=GALAXY_WEB_PROD_ |
| 36 | 231.3 | 5.7 | browser_extract_page | 0.0 | 首頁 影片 活動&會員卡 我的 返回 繁體中文 復仇者聯盟5：末日降臨 B 150分鐘\|動作\|冒險\|超級英雄 上映日期: 2026-12-16 導演: 安東尼羅素、喬羅素 主演: 羅拔唐尼、基斯伊雲斯、基斯咸士禾夫、佩德 |
| 37 | 246.8 | 15.4 | browser_screenshot | 0.2 | { "ok": true, "mimeType": "image/jpeg", "bytes": 70267, "approxBase64Chars": 93692, "maxBytes": 1000000, "view |
| 38 | 255.8 | 8.8 | browser_navigate | 2.2 | 导航成功。 会话：1a5ea771b7885cc8f9ab4e59 URL：https://www.emperorcinemas.com/ |
| 39 | 264.4 | 6.4 | browser_extract_page | 0.0 | 會員｜Facebook｜Apple ID登入購票即享免手續費 會員｜Facebook｜Apple ID登入購票即享免手續費 電影 戲院 會員計劃 最新推廣 包場活動 廣告查詢 交易紀錄 禮品換領 VIP CINEMER  |
| 40 | 271.0 | 6.5 | browser_find | 0.2 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：英皇戲院 URL：https://www.emperorcinemas.com/?wapid=ECML_WEB_PROD_S_MPS revision=10（页面没变 |
| 41 | 277.5 | 6.3 | browser_click | 0.4 | 已点击元素：ref=e32 <div> 戲院（selector=#mantine-83jxbqstj-target） URL：https://www.emperorcinemas.com/?wapid=ECML_WEB_ |
| 42 | 288.2 | 10.2 | browser_extract_page | 0.0 | 會員｜Facebook｜Apple ID登入購票即享免手續費 會員｜Facebook｜Apple ID登入購票即享免手續費 電影 戲院 會員計劃 最新推廣 包場活動 廣告查詢 交易紀錄 禮品換領 VIP CINEMER  |
| 43 | 296.0 | 7.8 | browser_find | 0.2 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：英皇戲院 URL：https://www.emperorcinemas.com/?wapid=ECML_WEB_PROD_S_MPS revision=11（页面没变 |
| 44 | 304.3 | 8.1 | browser_find | 0.2 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：英皇戲院 URL：https://www.emperorcinemas.com/?wapid=ECML_WEB_PROD_S_MPS revision=11（页面没变 |
| 45 | 312.0 | 7.5 | browser_click | 0.4 | Error: 目标元素被遮挡，未执行操作。遮挡元素：#0 \| <p> \| role=generic \| text="我們使用 Cookie 啓用並改進網站的使用。請參閲我們的 Cookie 政策獲取更多信息。" \| se |
| 46 | 318.3 | 5.9 | browser_find | 0.2 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：英皇戲院 URL：https://www.emperorcinemas.com/?wapid=ECML_WEB_PROD_S_MPS revision=11（页面没变 |
| 47 | 324.4 | 5.9 | browser_click | 0.4 | 已点击元素：<button> 接受所有（selector=div:nth-of-type(2) > div:nth-of-type(1) > button:nth-of-type(1)） URL：https://www. |
| 48 | 332.5 | 7.7 | browser_find | 0.2 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：英皇戲院 URL：https://www.emperorcinemas.com/?wapid=ECML_WEB_PROD_S_MPS revision=12（页面没变 |
| 49 | 339.4 | 6.7 ↻ | browser_click | 0.4 | 已点击元素：ref=e32 <div> 戲院（selector=#mantine-83jxbqstj-target） URL：https://www.emperorcinemas.com/?wapid=ECML_WEB_ |
| 50 | 345.1 | 5.3 | browser_find | 0.2 | 查找结果（只查询，未执行任何点击/填写）。 当前页面：英皇戲院 URL：https://www.emperorcinemas.com/?wapid=ECML_WEB_PROD_S_MPS revision=13（页面没变 |
| 51 | 350.6 | 5.3 | browser_click | 0.4 | 已点击元素：ref=e395 <div> 澳門葡京人（selector=div:nth-of-type(6) > div:nth-of-type(1) > div:nth-of-type(1) > div:nth-of- |
| 52 | 357.8 | 6.7 | browser_extract_page | 0.0 | 會員｜Facebook｜Apple ID登入購票即享免手續費 會員｜Facebook｜Apple ID登入購票即享免手續費 電影 戲院 會員計劃 最新推廣 包場活動 廣告查詢 交易紀錄 禮品換領 VIP CINEMER  |
| 53 | 364.4 | 6.6 | browser_locate | 0.6 | 当前页面：英皇戲院 URL：https://www.emperorcinemas.com/cinema/detail?wapid=ECML_WEB_PROD_S_MPS&cinemaId=57011 revision=1 |
| 54 | 376.7 | 11.7 | todo_write | 0.0 | Updated todo list: 0 pending, 0 in progress, 4 completed. |
| 55 | 376.8 | 9.0 | （最终回答，无工具） | 0.0 | 输出结论 + 4 个来源 URL |

> 注：step 5 一条 assistant 消息并行发了 `bash` + `web_search` 两个调用（唯一一次并行）；step 55 只输出最终文本。

## 三、分阶段耗时

| 步 | 阶段 | 步数 | LLM(s) | 工具(s) | 墙钟(s) |
|---|---|---|---|---|---|
| 1–7 | 检索 / 建会话 / 时间确认 | 7 | 44.0 | 9.1 | 53.3 |
| 8–25 | 银河官网 → 「門票及表演」→「銀河影院」 | 18 | 83.9 | 2.0 | 86.5 |
| 26–37 | 银河场次页：Cookie、读页、截图、第二制式 | 12 | 104.1 | 2.6 | 107.0 |
| 38–53 | 英皇澳门官网 → 葡京人影院页 | 16 | 111.5 | 6.1 | 118.0 |
| 54–55 | todo 收尾 + 最终回答 | 2 | 20.6 | 0.0 | 20.7 |

- 阶段 2（银河官网逐级点击）18 步 / 83.9s：其中 get_links、locate、find、scroll、extract 大量重复；`browser_click` 失败 1 次（step 12 STALE_REF）。
- 阶段 3（银河场次页）12 步 / 104.1s：cookie 弹窗花了 3 步（step 30 STALE_REF 点击 → step 31 find → step 32 click(by=text)），截图 2 次（都在 extract 已读到文本之后），还读了第二制式。
- 阶段 4（英皇）16 步 / 111.5s：find 6 次 + locate 1 次；cookie 遮挡失败 1 次（step 45），"戲院"和"澳門葡京人"各 find 两次。**t≈200.6s（step 33）已拿到完整银河场次/票价后，step 34–55 又花了 185s**（阶段 3 尾巴 55s + 英皇阶段 118s + 收尾 12s）。
- 关键时点：**t≈200.6s**（step 33）`browser_extract_page` 返回"復仇者聯盟5：末日降臨 / 明天 12-19 / MOP 90 / 银河大影院"及 URL——此时已可给出一家官网的完整结论；最终 `turn/end` 在 385.8s，多花 185s。

## 四、工具分布、错误与重复

| 工具 | 次数 |
|---|---|
| browser_find | 11 |
| browser_extract_page | 10 |
| browser_click | 10 |
| browser_locate | 5 |
| browser_search | 4 |
| browser_navigate | 4 |
| todo_write | 3 |
| browser_screenshot | 3 |
| browser_session_open | 1 |
| bash | 1 |
| web_search | 1 |
| browser_get_links | 1 |
| browser_scroll | 1 |

- 动作类：`browser_click` 10（成功 7 / 失败 3）、`browser_navigate` 4、`browser_search` 4（成功 3 / google 失败 1）、`browser_session_open` 1。
- 只读探查类 31 次（56%）：`browser_extract_page` 10、`browser_find` 11、`browser_locate` 5、`browser_screenshot` 3、`browser_get_links` 1、`browser_scroll` 1。
- 重复/无效：
  - **STALE_REF ×2**（step 12、30）：locate/find 之后页面变化，仍复用旧 ref；两次都白掉一步。
  - **Cookie 遮挡 1 次**（step 45）：随后才 find→by:text 点"接受所有"，经典 3 步可压成 1 步。
  - **重复 find/click**：英皇"戲院" find 2 次（step 40、48）、click e32 2 次（41、49）；"澳門葡京人" find 2 次（44、50）。
  - **重复 extract**：银河影院页在 step 18 与 step 23 各读一次（同一 URL，滚动后重读）；step 33 已读到场次后 step 34/37 仍截图确认。
  - **重复搜索**：4 次 browser_search（前 3 次都是"澳门影院官网/购票"同一意图，换引擎/换措辞）+ 1 次 `web_search`（401 失败）。同一 Google 查询还失败一次（step 3，INVALID_URL）。
  - **截图 3 张**：step 28（SPA 空壳时合理）；step 34、37 在 extract 已返回实质文本后属多余，且放大后续上下文。
- 5 次工具错误明细：
  1. step 3 `browser_search(engine=google)` → `INVALID_URL：域名解析结果指向回环、私网…已拦截`；
  2. step 5 `web_search` → `HTTP 401 Authentication Fails`（内置搜索端点 key 无效，configuration 问题，非浏览器链路）；
  3. step 12 `browser_click ref=e13 revision=1` → STALE_REF；
  4. step 30 `browser_click ref=e1 revision=8` → STALE_REF；
  5. step 45 `browser_click ref=e375` → 被 Cookie 文字遮挡。
- 审批：`approval/policy=ask` 但测试走 spa-tester 自动批准，0 次等待、0s。v48 的 186.6s 审批等待在本轮已消失。

## 五、瓶颈判定

| 排名 | 瓶颈 | 量化 | 证据 |
|---|---|---|---|
| 1 | **串行 LLM 往返**（reasoning=high，每步约 6.6s） | 364.1s / 94.3% | 55 步 × 6.62s；工具总耗时仅 19.8s |
| 2 | **冗余探索步数**：read-only 工具过多、已拿到官网信息不收尾 | 31/55 次只读探查；t=200.6s 已有完整答案，之后仍花 185s | step 33 的 extract 文本已含片名/场次/票价/URL |
| 3（次要） | 瞬时网络重试与配置错误 | 12.6s 重试 + 2 个被阻断入口 | 7×TRANSPORT；web_search 401；google DNS 拦截 |

### 与 Muse（约 3 分钟）的差距

| 维度 | Muse | 本轮 DSH 链路 |
|---|---|---|
| 用户感知总时长 | ~180s | 385.8s（任务层 390s） |
| 交互粒度 | 浏览器卡片内一次任务连续自主操作，最终一次性返回 | 每个工具调用一次 assistant 往返，55 步串行 |
| 模型往返次数 | 少（具体步数未在产物中记录，无法从本仓库取证） | 55 次，单价 6.62s ≈ 364s |
| 探索控制 | 直接官网→场次→选座页确认 | 逐级点击 + 大量 find/locate/screenshot，拿到关键信息后仍补第二制式/第二影院 |
| 失败成本 | 未见明显重试 | 5 次工具错误、7 次重试、2 次 STALE_REF、2 次多余截图 |
| 结果质量 | 2 家影院 + 票价/制式/有座确认 | 2 家影院 + 票价/制式 + 4 个来源 URL；诚实说明"今晚无票、最早 12-19" |

比例上：**光"55 步的 LLM 时间"就已是 Muse 总时长的 2 倍**。所以差距不在于浏览器慢（工具与页面合计不到 20s），而在于我们的 agent 架构/提示词让它"多走一步确认一下"。

## 六、已实现的提速改动（仅 prompt 层）

改动文件：`mirror-gateway/server.js`（`buildPromptPrefix` 的 `browserHint` / `timeBudgetHint`，以及 `handleContextPreview` 中对应预览文本，保持一致）。**未动** `dsh-standalone/mcp-browser/server.js`、`web/js`、`page-locator.js`。

### 改动 1：交互省步（减少一轮 = 少约 6.6s）

- `browser_search` 优先 `engine:"bing"`（本轮 google 在沙盒内被 DNS 拦截），一次搜索合并关键词，不反复换引擎/措辞（本轮 4 次搜索同一意图）。
- `browser_extract_page` 是主读页工具；**已经读到的文字不再 find/locate/get_links 查一遍**。
- **点击优先直接 `browser_click {by:"text", text:"…"}`**，不再 find/locate→ref→click；仅在多匹配或文字定位不了时用 locate 取 ref；重申 STALE_REF 必须重新 locate、点击/导航后旧 ref 失效。
- **`extract_page` 已有实质文本时不截图**，每页最多 1 张；点击被 Cookie 遮挡时直接 by:text 点接受/同意类按钮。
- 保留原有 SPA 说明、按 material fill/point 规则、同一策略失败 2 次换策略硬规则。

### 改动 2：信息查询收尾预算

- 信息查询类任务（查票/场次/票价/资料）目标 **15–20 步、约 2–3 分钟**；原有"15 步/连续 3 次失败视为截止"保留，新增 **40 步硬上限**。
- 新增 `[信息查询收尾]`：`browser_extract_page` 返回官方页面且含关键事实（片名/场次/票价）和 URL 即视为关键信息到手，**1–2 步内收尾**；要补第二个官方来源时只做必要导航与 extract，不穷尽所有影院/制式，不再截图确认已读文字。

### 预期效果

| 来源 | 可省步数 | 约省时间 |
|---|---|---|
| find/locate→ref→click 改为直接 by:text（本轮 11 find + 5 locate 中约 8–12 次被 click 跟随或属重复查询） | 8–12 | 53–79s |
| Cookie 遮挡 3 步→1 步 | 2 | ~13s |
| 去掉 2 张多余截图（步骤 + 缩小上下文） | 2–3 | ~13–20s |
| google 失败搜索 + 重复搜索收敛 | 1–3 | ~7–20s |
| 关键信息到手即收尾（本轮 step 33 之后仍 185s，保守压掉第二来源的一半探索） | 8–15 | 50–100s |
| **合计（估计）** | **~20–30** | **~2–3 分钟** |

预期 390s → **约 250–290s（4–5 分钟）**；若模型推理档位/收尾提醒也调整，可接近 3–3.5 分钟。prompt 只影响决策，实际收益需重跑同一用例验证（未在本子代理内重跑，避免与 v53-trust 的 mcp-browser 改动/运行环境冲突）。

### 验证

- `node --check mirror-gateway/server.js` → 通过。
- `tests/v49-budget-test.mjs` → 31/31 PASS（含 8 分钟总预算、6 分钟停止、8.5 分钟收尾、[时间预算] 在 prompt 中）。
- `tests/v49-prompt-injection-test.mjs` → 14/14 PASS（新 prompt 前缀 2161 字符 < 6000 上限，注入隔离正常）。

## 七、未改路径与后续建议

未改（范围/协作限制）：
- `dsh-standalone/mcp-browser/server.js`：v53-trust 正在改；且真正的"extract_page 返回可点 ref"需要在 MCP 侧实现。
- `web/js/**`、`web/css/**`：未动。
- `mirror-gateway/page-locator.js`：该文件只被 gateway 自己的 locate/find/click/fill 路由使用，本轮 MCP 工具链不经过它，改了无收益，故不动。
- `mirror-gateway/agent-core/agent-runner.js` / `mirror-gateway/server.js` 的 runAgentTask 调用参数：未改（超出"prompt 层"授权）。

建议（按价值排序）：
1. **把收尾提醒提前**：`server.js` 调用 `core.runAgentTask` 时未传 `softDeadlineMs`，默认 85%×600s=510s 才通过 stdin 发"时间快到了"。建议对 600s 任务传 `softDeadlineMs: 330000`（5.5 分钟），或在 20 步/90s 级给一次硬提醒——这比 prompt 里"步数估算"更可靠。
2. **修复内置 `web_search` 的 401**（搜索端点 key 配置）：本轮唯一一次 `web_search`（4 个查询，对应 4 条 `web/deepseek-search-llm-request`）在 step 5 因 401 全失败；修复后可用真实搜索结果直达场次页，替代 3 次 browser_search + 逐级点击。
3. **把推理档位从 high 降到 medium**（或对信息查询任务降档）：每步 6.6s 里很大一部分是 reasoning（本轮 54/55 步有 reasoning，约 1.5 万字）；这是把 55 步×6.6s 压到 3 分钟的唯一非步数杠杆，但需评估答案质量回退。
4. **MCP 侧（v53-trust 之后）**：`browser_extract_page` 结果附带页面上可交互元素的 text/ref 摘要，可再省掉 find/locate 两类调用（本轮 16 次，约 105s 的往返）。
5. 修复沙盒内 Google 解析（或默认搜索引擎改为 bing），避免 `browser_search engine:"google"` 的 INVALID_URL。
