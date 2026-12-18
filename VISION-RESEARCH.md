# VISION-RESEARCH — 让 agent 真正"看到"用户上传的图片

- 调研人：子代理 v36-vision（dockerdemo）
- 时间：2026-12-18
- 范围：DSH 0.3.0-rc.3（`dsh-standalone/.dsh-runtime/node_modules/@deepseek-ai/`）+ mirror-gateway 现有上传/任务链路
- 约束：只做研究与实验，**未改动任何产品文件**（`server.js` / `agent-runner.js` / `uploads/store.js` / `web/js/*` 均未动，未重启 8790）

---

## 0. 一句话结论

**能看懂。** DSH 自带 `read_image` 工具（`dsh-tool-fs`）：agent 在 prompt 里拿到本地图片路径后调用它，图片会以原生 image block 进入 tool result，再由 DeepSeek 适配器发给 `deepseek-v4.1-flash`。实测模型能准确说出画面里的文字、颜色、形状（"BANANA 42"、蓝色圆形、绿色方块、中文标注），且**网关现有链路不用改调用方式就能工作**——模型看到 `[附件]` 里的 `.png` 路径会自己调 `read_image`。

**不是**通过"把图片路径写进 prompt"本身生效，也不是 base64 或 markdown 图片语法；headless 任务只能是纯文本，模型必须走 `read_image` 工具才能拿到像素。

**限制**：只有 `inputModalities` 含 `image` 的模型可用（当前只有 `deepseek-v4.1-flash` / `deepseek-v4.1-pro`）；`hy4flash-free` / `kimi-k3.1-pro` / `glm-5.4` / `minimax-m4` 会报 `MODEL_DOES_NOT_SUPPORT_IMAGES`。所以网关应在"选了非视觉模型 + 传了图片"时拦截或提示。

---

## 1. DSH 图片输入机制（源码 + 配置结论）

### 1.1 两条通道

| 通道 | 谁用 | 机制 | 网关（headless）可用？ |
|---|---|---|---|
| **A. 附件（ImageBlock）** | DSH Web/GUI composer 上传 | `dsh-client-file-upload` → `dsh-attachment` + `dsh-attachment-local` 存到 `$DSH_HOME/attachments/v1/objects/...`，消息里是 `ImageBlock{attachment: ImageAttachmentRef}`，由 provider 适配器按路由转成请求版本 | ❌ headless 没有入口：`dsh --profile headless --help` 只有 `task / --json / --session-id / --permission-mode / --approval-policy / --add-dir`，`task` 只能是文本（参数或 stdin） |
| **B. `read_image` 工具** | agent 自己调用 | `dsh-tool-fs/src/read-image.ts`：读本地 PNG/JPEG/WebP/GIF → `attachments.saveImage()` 存进 DSH 附件库 → 返回 `[text envelope, image block]` 作为 tool result，随下一次模型请求发送 | ✅ 默认已挂载，实测可用 |

`dsh --profile headless --dump-config` 里已确认挂载：

```
- id: attachment-local   name: '@deepseek-ai/dsh-attachment-local'
- id: tool-fs            name: '@deepseek-ai/dsh-tool-fs'          # readImage 默认 true
- id: image-offload      name: '@deepseek-ai/dsh-compaction-image-offload'
- id: llm-deepseek       name: '@deepseek-ai/dsh-llm-deepseek-api-key'
    config: models: deepseek-v4.1-flash inputModalities: [text, image] ...
```

模型清单来自 `dsh-standalone/.dsh-home/cordis.patch.yml`：

```yaml
- id: llm-deepseek
  config:
    baseURL: https://llm.mioai.cloud/v1
    models:
      - id: deepseek-v4.1-flash   inputModalities: [text, image]
      - id: deepseek-v4.1-pro     inputModalities: [text, image]
      - id: hy4flash-free         inputModalities: [text]
      - id: kimi-k3.1-pro         inputModalities: [text]
      - id: glm-5.4               inputModalities: [text]
      - id: minimax-m4            inputModalities: [text]
- id: agent-default-model
  config: { provider: deepseek-official, model: deepseek-v4.1-flash }
```

### 1.2 `read_image` 工具（`dsh-tool-fs/src/read-image.ts`）

- 工具名：`read_image`，参数只有 `{ file_path: string }`（由 `ctx.fs` 解析，走当前执行环境/工作区）。
- 工具描述："Read a PNG/JPEG/WebP/GIF file and return the image itself. Large images are downscaled automatically; do not install image libraries or create thumbnails to inspect an image."
- **路由门禁**：`assertImageCapableRoute()` 用当前会话的 provider/model 调 `llm.resolveModelInfo()`，`inputModalities` 不含 `image` 就抛 `ImageInputError`，code = `MODEL_DOES_NOT_SUPPORT_IMAGES`。
- 支持格式：`.png / .jpg / .jpeg / .webp / .gif`；**没有扩展名**时按文件签名嗅探。扩展名与真实字节不符会报 `IMAGE_TYPE_MISMATCH`（提示改名）。
- 成功返回：模型看到的是
  ```
  <path>绝对路径</path>
  <type>image</type>
  <content>image/png image, 900x600 px, 31453 bytes</content>
  ```
  **外加一个原生 image block**（`{type:'image', attachment: ImageAttachmentRef}`），这才是模型真正"看到"的东西。
- 存储：`$DSH_HOME/attachments/v1/objects/<sha256 前缀>/<sha256>`（content-addressed，永久保留，不自动删除）。
- 限制（`dsh-attachment-local` 默认值）：单张源文件 50 MiB、64 MP、单边 65535 px；每条消息最多 20 张、合计 200 MiB；归一化后 ≤ 2048×2048 像素预算 / 4 MiB 目标。
- 每次成功调用都会往会话历史里加一张图，后续每一轮都会重新计费（`image-offload` 会在超预算时把旧图换成带路径的占位文本，所以长会话不会炸）。

### 1.3 图片真正到达模型的路径（DeepSeek 适配器）

`dsh-llm-deepseek/src/images.ts` / `adapter.ts`：

- `prepareImages()` 只允许图片出现在 **user message 和 tool result**（`read_image` 的结果正好是 tool result）。
- 优先走 DeepSeek **Files API**（上传成 file id 再引用），失败回退 **inline base64**（`inlineImages()`）。
- 路由必须声明 `inputModalities` 含 `image`，否则抛 `UNSUPPORTED_CONTENT`。
- `dsh-compaction-image-offload` 负责 `IMAGE_OFFLOAD_REQUIRED` 时把超预算的旧图替换成文本占位（带只读路径）。

### 1.4 prompt 里写路径 / markdown / base64 会怎样？

- **纯文本路径**：不会自动变成图片；模型只有看到工具列表里的 `read_image` 并主动调用才能拿到像素。实测它确实会调。
- **markdown `![](path)`**：DSH headless 不做任何解析/注入，模型仍然会调 `read_image`（实验 3）。
- **base64 贴进 prompt**：模型是文本模型，**无法解码**；实验 4 里它甚至先 `glob` 找 png、再用 bash 看 base64 前缀，最后发现工作区里就有文件才调 `read_image`。**不要走 base64**，浪费 prompt 预算（网关 prompt 上限 20k 字符 / 前缀 6k 字符）。
- **`@file`**：`dsh-file-reference` 的语法，只用于文件引用（文本文件），不会产生 image block。
- `--json` 的 `tool_result` 事件**只投影 text envelope**（`<path>…` 文本），**不包含 image block/图片字节**；所以网关事件流里拿不到图片回显，前端预览要用用户本地上传的 File / data URL。

---

## 2. 实验与证据

环境：`DSH_HOME` 用 `.dsh-home` 的副本（`.vision-test/dsh-home`），API key/baseURL 从 `dsh-standalone/config/model.env` 读取，`--profile headless --json --permission-mode workspace-write --approval-policy never --add-dir <test-ws> -`，prompt 走 stdin。测试图用 sharp 渲染 SVG 生成（`gen.mjs`）：900×600，白底黑框、红色粗体 `BANANA 42`、蓝色圆形、绿色方块、中文 `蓝色圆形 绿色方块`；另一张为 `ELEPHANT 7` + 橙色三角形 + 中文 `橙色三角形`。

复现命令（示例）：

```bash
cd /home/aoi/bishe/dockerdemo/.vision-test
# 生成图
node gen.mjs
# 跑一次（run1.sh 里会设置 DSH_HOME / 读取 model.env / --add-dir）
./run1.sh '这张图片里是什么？请描述图片内容。
图片路径：/home/aoi/bishe/dockerdemo/.vision-test/ws/uploads/test-banana.png' out1.ndjson
# 看事件
cat ws/out1.ndjson
```

| # | 模型 | prompt 写法 | 模型行为 | 结果 |
|---|---|---|---|---|
| 1 | deepseek-v4.1-flash | `这张图片里是什么？请描述图片内容。` + `图片路径：<abs>/test-banana.png` | 第 1 步直接 `tool_call: read_image`，第 2 步回答 | ✅ 完全正确 |
| 2 | deepseek-v4.1-flash | 网关风格 `[附件]\n- <abs>/test-elephant.png test-elephant.png` + `这张图片里是什么？请描述内容`（文件名与内容不符） | `read_image` 后回答"ELEPHANT 7、橙色三角形、中文标注"，并主动指出"虽然文件名是 test-elephant.png，但画面中并没有大象图案" | ✅ 说明不是靠文件名猜的 |
| 3 | deepseek-v4.1-flash | `![test-banana](<abs>/test-banana.png)` + `请描述这张图片里的内容` | 仍然 `read_image` 后正确回答 | ✅（markdown 语法本身不注入图片，是工具在起作用） |
| 4 | deepseek-v4.1-flash | 把整张 png 的 base64 贴进 prompt | 无法解码；`glob` 到工作区里的 png → `read_image` → 正确回答 | ✅（但证明 base64 没用，靠的是工作区文件） |
| 5 | hy4flash-free（纯文本） | 同 #2 | `read_image` 返回 `Error: cannot read "…" as an image: model "hy4flash-free" does not declare image input; switch to an image-capable model to read images`（`MODEL_DOES_NOT_SUPPORT_IMAGES`）；随后模型用 bash 自己写 PNG 解码脚本、逐像素 ASCII 渲染，共 17 次 tool_call，只猜出"BANANA"和蓝圆/绿方，中文标注没认出来 | ❌ 不可用 |
| 6 | deepseek-v4.1-flash，走网关真实 `runAgentTask()` | `promptPrefix` = `[附件]\n- <abs>/test-elephant.png test-elephant.png\n[提示]…`，`prompt` = `这张图片里是什么？请描述内容。`，`model:{provider:'deepseek-official',model:'deepseek-v4.1-flash'}` | 事件流：`tool_call read_image` → `tool_result` → 正确回答 | ✅ 网关代码路径已通 |

关键输出（实验 1 的 final）：

> 图片为白色背景，外围有一圈黑色矩形边框。
> - 上方是醒目的红色粗体文字：**"BANANA 42"**。
> - 下方左侧有一个**蓝色圆形**，下面写着黑色的**"蓝色圆形"**。
> - 下方右侧有一个**绿色方块**，下面写着**"绿色方块"**。

实验 1 的事件流（`ws/out1.ndjson`）：

```json
{"type":"tool_call","tool":"read_image","input":{"file_path":"/…/uploads/test-banana.png"}}
{"type":"tool_result","status":"completed","result":"<path>/…/test-banana.png</path>\n<type>image</type>\n<content>\nimage/png image, 900x600 px, 31453 bytes\n</content>"}
{"type":"thinking","text":"…white rectangular canvas black border, top large red BANANA 42, bottom blue circle left, green square right…"}
```

实验 5 的关键报错：

```json
{"type":"tool_result","status":"error","result":"Error: cannot read \"/…/test-banana.png\" as an image: model \"hy4flash-free\" does not declare image input; switch to an image-capable model to read images","error":{"name":"ImageInputError","code":"MODEL_DOES_NOT_SUPPORT_IMAGES"}}
```

证据文件（都在 `.vision-test/`，可删）：
`gen.mjs`、`run1.sh`、`gw-test.mjs`、`model-textonly.yml`、`ws/out1.ndjson`…`out5.ndjson`（及 `.err`）、`ws/uploads/test-banana.png`、`test-elephant.png`。

---

## 3. 限制与坑（实现时注意）

1. **模型门禁**：非视觉模型调用 `read_image` 会失败；而且实测纯文本模型会"魔改"用 bash 逐像素解码，浪费 17 次工具调用还答不对。**必须在网关侧拦住**（见 §4）。
2. **格式**：`read_image` 只认 PNG/JPEG/WebP/GIF。BMP/HEIC/SVG/TIFF 不行；PDF 也不行。上传 store 目前任何文件都收（`uploads/store.js`），需要识别图片类型。
3. **扩展名**：`read_image` 先按扩展名声明类型；`.jpg` 实际是 PNG 会报 `IMAGE_TYPE_MISMATCH`。**store 应按文件签名把扩展名纠正/补上**。无扩展名时才会按签名嗅探。
4. **大小**：网关上传 8 MiB < DSH 源上限 50 MiB，单张没问题；每条消息最多 20 张（`server.js` 已 `slice(0, 20)`）。
5. **持久化**：DSH 附件库（`$DSH_HOME/attachments/v1`）里的图**永不自动删除**，会持续占磁盘（当前一张 30 KB 级别；大图归一化后 ≤ ~4 MiB）。
6. **历史累积**：每次 `read_image` 都会把图加进历史并随每轮重发；超预算由 `image-offload` 转成文本占位，不会报错。别在同一轮里反复 `read_image` 同一张图。
7. **网关事件流拿不到图**：`--json` 的 `tool_result` 只有文本 envelope；前端要显示"已读取图片"只能看 `tool_call` 的 `read_image` 步骤（现有 `event-stream.js` 已把它转成 `task.step`，title=`read_image`）。
8. **上传文件名被清洗**：`store.js` 把 `[^A-Za-z0-9._-]` 换成 `_`，中文文件名会变成下划线，且 `name` 返回的是清洗后的名字（UI 里显示的是这个）。建议保留原始显示名（单独字段），路径继续用安全名。
9. **prefix 长度**：`buildPromptPrefix` 截断在 6000 字符，加一行图片提示没问题；但别把 base64 或大段说明塞进去。
10. **tesseract 未安装**：WSL 里没有 OCR 工具；`read` 工具只读 UTF-8 文本，读图会失败。纯文本模型下的"替代方案"只有 OCR（需另装）或换模型，不建议让模型自己写 PNG 解码器。

---

## 4. 我们该怎么改（给 lead 的清单，按优先级）

> 结论：**核心能力 DSH 已提供，网关只需把"图片附件"的提示和门禁做对**；`agent-runner.js` 不需要改。

### P0 — 必需（改动小）

**1) `mirror-gateway/server.js` → `buildPromptPrefix()`（约 962–972 行 `[附件]` 块）**

按扩展名区分图片，给 agent 一句明确指令，并提示模型门禁：

```js
const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;
const attachments = Array.isArray(task?.attachments) ? task.attachments : [];
if (attachments.length) {
  const lines = ['[附件]'];
  let hasImage = false;
  for (const attachment of attachments) {
    if (!attachment || typeof attachment.path !== 'string' || !attachment.path) continue;
    const name = typeof attachment.name === 'string' && attachment.name
      ? attachment.name : path.basename(attachment.path);
    if (IMAGE_EXT.test(attachment.path)) {
      hasImage = true;
      lines.push(`- ${attachment.path} ${name}（图片：请用 read_image 工具读取图像内容后再回答，不要只根据文件名猜测）`);
    } else {
      lines.push(`- ${attachment.path} ${name}`);
    }
  }
  if (hasImage) {
    lines.push('（如果 read_image 提示当前模型不支持图片，请如实告诉用户：当前模型无法查看图片，请切换到 DeepSeek-V4.1-Flash 或 DeepSeek-V4.1-Pro。）');
  }
  if (lines.length > 1) sections.push(lines.join('\n'));
}
```

**2) `mirror-gateway/server.js` → `MODEL_CATALOG`（约 77–85 行）**

给模型打上 `vision` 标记，供门禁使用：

```js
{ id: 'deepseek-v4.1-flash', label: 'DeepSeek-V4.1-Flash', provider: 'deepseek-official', vision: true },
{ id: 'deepseek-v4.1-pro',   label: 'DeepSeek-V4.1-Pro',   provider: 'deepseek-official', vision: true },
// 其余 4 个保持 vision: false / 不写
```

**3) `mirror-gateway/server.js` → `handleTaskCreate()`（约 1588–1605 行，attachments 解析后）**

当 attachments 里含图片、而选中的模型不是视觉模型时，**返回 400 明确提示**（或按产品决定自动切到默认视觉模型）：

```js
const imageAttachments = attachments.filter((a) => IMAGE_EXT.test(a.path));
if (imageAttachments.length) {
  const selected = MODEL_CATALOG.find((m) => m.id === (model || DEFAULT_MODEL_ID));
  if (selected && !selected.vision) {
    throw new HttpError(400, { ok: false, error: 'MODEL_NO_VISION',
      message: '当前模型不支持图片输入，请切换到 DeepSeek-V4.1-Flash 或 DeepSeek-V4.1-Pro 后再发送图片。' });
  }
}
```

（`handleModelsList` 里顺带把 `vision` 字段带给前端，前端可在模型选择器里给非视觉模型加提示。）

**4) `mirror-gateway/uploads/store.js` → `save()`**

- 写文件后按**文件签名**嗅探：PNG `89 50 4E 47`、JPEG `FF D8 FF`、GIF `GIF87a/89a`、WebP `RIFF....WEBP`。
- 若是图片：把扩展名纠正/补成正确后缀（`<id>-<safeName>.<ext>`），返回值加 `kind: 'image'`、`mime`、`width/height`（可选，用 `sharp` 才能拿到；不加也不影响功能）。
- 若用户上传的是 `image/*` 但签名不是四种之一（BMP/HEIC/SVG…）：要么报 `UNSUPPORTED_IMAGE_FORMAT`（400，提示"仅支持 PNG/JPEG/WebP/GIF"），要么标成 `kind: 'file'` 让 agent 用文本工具处理——建议前者，避免 agent 白折腾。
- 保留原始文件名做显示（新增 `displayName`），`name` 继续是安全名。

代码骨架：

```js
function sniffImage(buffer) {
  if (buffer.length >= 8 && buffer[0]===0x89 && buffer[1]===0x50 && buffer[2]===0x4e && buffer[3]===0x47) return { ext: '.png', mime: 'image/png' };
  if (buffer.length >= 3 && buffer[0]===0xff && buffer[1]===0xd8 && buffer[2]===0xff) return { ext: '.jpg', mime: 'image/jpeg' };
  if (buffer.length >= 6 && buffer.subarray(0,3).toString('ascii')==='GIF') return { ext: '.gif', mime: 'image/gif' };
  if (buffer.length >= 12 && buffer.subarray(0,4).toString('ascii')==='RIFF' && buffer.subarray(8,12).toString('ascii')==='WEBP') return { ext: '.webp', mime: 'image/webp' };
  return null;
}
```

### P1 — 体验（lead 正在改的前端文件）

**5) `web/js/components/composer.js`（lead 在改，别我动）**

- 图片附件用 `URL.createObjectURL(file)` 显示缩略图（上传成功后也可用 `uploaded.kind === 'image'` 判断），而不是只显示文件名 chip。
- 文字说明就是用户输入框里的 prompt，天然支持；可在缩略图旁留一个"说明"输入（可选）。
- 保持 `attachments` 传 `{ name, path }` 即可；`uploadAttachment`（`web/js/app.js`）把 `kind/mime` 一起带回，前端可按 `kind` 决定是否画缩略图。

**6) 事件流/UI 提示**

- `event-stream.js` 已把 `read_image` 的 `tool_call` 转成 `task.step`（title=`read_image`）。可选：在 UI 里把 title 显示成"读取图片"；**不要**期待 `tool_result` 带图片，它只有文本 envelope。
- 不需要把图片再传回浏览器（用户本地上传时已有预览）。

### P2 — 可选增强

- 在 `buildPromptPrefix` 的 `[提示]` 段加一句通用提示："附件中的图片必须先用 `read_image` 读取后再回答。"
- 上传上限：保持每任务 20 张（`slice(0, 20)`）；`UPLOAD_BODY_LIMIT` 12 MB / store 8 MB 与 DSH 50 MiB 兼容。
- 不建议的"替代方案"：网关侧 OCR（WSL 没装 tesseract，需新增依赖）；让 agent 用 fs 读图片（`read` 只支持 UTF-8 文本，会失败）；base64 塞 prompt（无效，且超长）。**图片必须走 `read_image`，或换视觉模型。**

---

## 5. 我改了什么 / 没改什么

**未改（产品文件，全部保持原样）**
- `mirror-gateway/server.js`
- `mirror-gateway/agent-core/agent-runner.js`
- `mirror-gateway/uploads/store.js`
- `web/js/app.js`、`web/js/components/chat-stream.js`、`web/js/components/composer.js`
- 未重启 8790、未改 `.dsh-home/cordis.patch.yml`

**新增**
- `VISION-RESEARCH.md`（本文件）
- `.vision-test/`：实验脚本、测试图、NDJSON 事件输出、`dsh-home` 副本（约 6.5 MB，可整体删除）

**实验产生的临时数据**
- 真实 `.dsh-home` 里由 `runAgentTask` 测试产生的一个 session（`session-a64ef2dd-…`）及其 workspace 已删除；附件库里留下一个 30 KB 的测试图对象（content-addressed，无害）。
- 实验 1–5 用的是 `.vision-test/dsh-home` 副本，没碰真实 `DSH_HOME` 的会话。
