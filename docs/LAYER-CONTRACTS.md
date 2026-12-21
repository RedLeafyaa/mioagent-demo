# MioAgent 四層架構跨層對接協議（LAYER-CONTRACTS.md）

> 適用架構：**L1 (DeepSeek Harness) ← L2 (Python Agent Kernel) ← L3 (業務後端外殼) ← L4 (前端外殼)**
> 核心鐵律：**L1 與 L2 為純後端介面，不含任何前端 UI / HTML / CSS / 審批卡片；逐層映射，禁止跨層直連。**

---

## 1. 逐級啟動契約（Cascade Bootstrap）

所有層級統一透過根目錄 `boot.py` 單一指令啟動（預設同進程、單一監聽埠口）：

| 指令 | 啟動順序 | 適用場景 |
| :--- | :--- | :--- |
| `python boot.py --layer=l4`（預設） | `L4 靜態前端 → L3 Demo 後端 → L2 核心內核 → L1 DSH 預檢` | 完整 Demo 網站 / 開發測試 |
| `python boot.py --layer=l3` | `L3 業務後端 → L2 核心內核 → L1 DSH 預檢` | 外部獨立前端對接（API-only） |
| `python boot.py --layer=l2` | `L2 核心內核 → L1 DSH 預檢` | 純核心 Sidecar / 跨語言接入 / 核心測試 |

---

## 2. L2 核心純介面契約（REST + WebSocket）

### 2.1 多租戶隔離標頭（所有請求必填）
| Header | 說明 |
| :--- | :--- |
| `X-Tenant-Id` | 租戶 ID（例如品牌/門市 ID，預設 `default`） |
| `X-User-Id` | 使用者 ID |
| `X-Conversation-Id` | 對話 ID（決定工作區與 DSH Session 隔離目錄） |
| `X-Session-Token` | 選填，登入憑證 |

### 2.2 真實逐 Token 流式協議（WS Control Channel）
- **建立通道**：`POST /api/mirror/sandbox/control` → 取得短期 `{ token, wsPath }`
- **連線位址**：`ws(s)://<host>/ws/mirror/control/{conversationId}`（Subprotocol: `bearer.<token>`）
- **伺服器即時推送事件（絕不等待任務結束才一次吐出）**：

| `type` | 關鍵欄位 | 語意（L4 渲染規則） |
| :--- | :--- | :--- |
| `thinking.delta` | `delta`, `thoughtId`, `deltaSeq` | **思考過程逐 Token 串流**，依 `thoughtId` 即時追加 |
| `chat.delta` | `delta`, `messageId`, `deltaSeq` | **回答正文逐 Token 串流**，依 `messageId` 即時追加 |
| `chat.message` | `role`, `text`, `messageId`, `stream:"snapshot"`, `usage` | 該輪提交快照，依同 `messageId` 原位覆蓋定稿 |
| `task.step` | `stepId`, `title`, `status` (`running`/`done`/`error`), `detail` | 工具呼叫與執行步驟即時狀態 |
| `agent.phase` | `phase` (`running`/`planning`/`done`/`cancelled`/`error`), `final` | 任務生命週期狀態切換 |
| `sandbox.request` | `requestId`, `url`, `host`, `reason` | 請求開啟瀏覽器沙盒（L4 自行渲染審批卡片） |
| `sandbox.ready` | `requestId`, `sessionId`, `token`, `wsPath` | 沙盒就緒，L4 可依此連線瀏覽器畫面 WS |
| `approval.required` | `approvalId`, `title`, `detail` | 關鍵動作等待人工確認 |
| `plan.draft` | `planId`, `planText` | 規劃模式草案等待使用者核准或修改 |
| `agent.question` | `taskId`, `questionId`, `question`, `options` | 助手向使用者追問補充資訊 |

### 2.3 模型思考能力矩陣（Thinking Capability Contract）
`GET /api/mirror/models` 回傳清單中，每個模型皆帶有標準 `thinkingCapability` 描述：

```json
{
  "id": "deepseek-reasoner",
  "label": "DeepSeek-R1 (僅思考)",
  "thinkingCapability": {
    "mode": "always_on",
    "default": true
  }
}
```

支援 4 種能力模式（`POST /api/mirror/tasks` 透過 `thinking` 參數傳入，由 L2 Model Proxy 自動轉換為各家供應商參數）：

| `mode` | 含義 | 請求參數 `thinking` 範例 | L4 UI 行為 |
| :--- | :--- | :--- | :--- |
| `always_on` | 僅思考模型（不可關閉） | 忽略關閉請求，強制開啟 | 顯示「僅思考」鎖定徽章 |
| `toggleable` | 可開關思考 | `{ "enabled": true \| false }` | 顯示思考開關按鈕 |
| `effort` | 可調思考強度 | `{ "effort": "low" \| "medium" \| "high" }` | 顯示強度選擇器（低/中/高） |
| `none` | 無思考模式 | 不送任何思考參數 | 隱藏思考控制項 |

### 2.4 瀏覽器即時畫面二進位協議（Screencast WS）
- **連線位址**：`ws(s)://<host>/ws/mirror/{sessionId}`（Subprotocol: `mirror-v1`, `bearer.<token>`）
- **Server → Client 二進位影格**：固定 **16 Byte Big-Endian Header + JPEG Bytes**
  - Byte `0`: `version` (u8 = 1)
  - Byte `1`: `codec` (u8 = 1 JPEG)
  - Byte `2..3`: `width` (u16)
  - Byte `4..5`: `height` (u16)
  - Byte `6..9`: `frameSeq` (u32)
  - Byte `10..15`: `tsMs` (u48)
  - Byte `16..end`: 原始 JPEG 影像位元組（L4 自行解碼繪製到 `<canvas>`）
- **Client → Server 控制指令（JSON）**：
  - 心跳：`{ "type": "ping", "ts": 1700000000000 }` → 回傳 `pong`
  - 滑鼠：`{ "type": "mouse", "event": "move|down|up|click|wheel", "x": 0.5, "y": 0.5, "button": "left" }`（座標歸一化 `0..1`）
  - 鍵盤：`{ "type": "key", "event": "down|up|press", "key": "Enter" }`

---

## 3. L2 ↔ L3 插件鉤子與兩級 MCP 投影

L3 透過 `AgentKernel.register_plugin(plugin)` 掛載業務邏輯，支援 5 個標準 Hook：
1. `resolve_identity(request) -> TenantContext`
2. `before_prompt(ctx, prompt_parts) -> list[str]`（注入記憶、SOUL、餐廳 SOP 等）
3. `resolve_mcp_servers(ctx) -> list[McpServerSpec]`（回傳 L3 業務 MCP 與該使用者的專屬 MCP）
4. `on_task_event(ctx, event)`（監聽任務事件以寫入用量、記憶、收件匣）
5. `register_routes(app)`（掛載 L3 專屬 REST API）

### 兩級 MCP 隔離與執行期投影規則
- **L2 系統 MCP（`sys__*`）**：受控 `stdio`（`mcp-browser`、`mcp-docs`），隨內核部署。
- **L3 業務 MCP（`biz__*`）**：由 L3 管理者配置（如餐廳 POS / Demo HTTP MCP）。
- **L3 使用者專屬 MCP（`usr__*`）**：
  - 僅允許遠端 `http` / `sse`，嚴禁 `stdio`。
  - 憑證由 L3 以 **AES-256-GCM** 加密落盤，前端回傳一律遮罩，並啟用 SSRF 私網 IP 攔截。
  - L2 **不持久化**使用者 MCP：僅在單次任務執行時於記憶體解密並渲染 `0600` 權限臨時 `--patch` 檔，任務結束於 `finally` 立刻刪除。
