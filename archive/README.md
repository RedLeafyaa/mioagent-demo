# archive/ — 归档内容

本目录存放不再接入主流程、但保留研究价值的原型与资料。

## userbrowser/（v97 原型，v101 归档）

- **归档原因**：产品决定不做「浏览器控制侧边栏」；`userbrowser/` 原型不接入内核，也不作为默认 MCP server 配置。研究结论保留在仓库根的 [USERBROWSER-RESEARCH.md](../USERBROWSER-RESEARCH.md)。
- **归档日期**：2026-12-20（v101）。
- **未接入内核**：`userbrowser/` 独立于 `mirror-gateway/**`、`dsh-standalone/**`、`web/**`、`tests/**`，零 npm 依赖、不 import 内核代码；归档后主程序不会加载它，既不启动也不注册任何 `userbrowser_*` 工具。需要研究或复用时按 [userbrowser/README.md](userbrowser/README.md) 手动启动。
- **原型内容**（详见 [userbrowser/README.md](userbrowser/README.md)）：
  - [userbrowser/server.js](userbrowser/server.js)：MCP stdio 服务器，9 个 `userbrowser_*` 工具、不可信内容围栏、参数校验。
  - [userbrowser/bridge.js](userbrowser/bridge.js)：本地 loopback 桥（默认 `127.0.0.1:8798`），扩展连接/控制权状态机/命令转发/审计环。
  - [userbrowser/extension/](userbrowser/extension/)：MV3 Chrome 扩展（background / content / sidepanel）。
  - [userbrowser/DESIGN.md](userbrowser/DESIGN.md)：架构、协议、控制权、安全边界与移植说明。
  - [userbrowser/package.json](userbrowser/package.json)：`type: module` 与语法检查脚本。
- **测试**：离线端到端测试仍在 [.lead-chrome-test/v97-userbrowser-test.mjs](../.lead-chrome-test/v97-userbrowser-test.mjs)（bridge + 假扩展 + 真 MCP stdio 子进程，不碰 `:8790`）。归档后实跑 **83/83 PASS**：

  ```bash
  cd <仓库根>
  node .lead-chrome-test/v97-userbrowser-test.mjs
  ```

- **手动启动（仅研究/复用）**：

  ```bash
  node archive/userbrowser/bridge.js
  # 另配 MCP client: node archive/userbrowser/server.js
  # 扩展加载: archive/userbrowser/extension/
  ```

  完整步骤、环境变量、真实浏览器验证清单与已知限制见 [userbrowser/README.md](userbrowser/README.md)。
- **验证边界**：离线测试用 Node 假扩展验证 MCP/bridge 协议与状态机；真实 Chrome 扩展加载与真实页面操作从未自动验证，原型能力不视为已上线能力。
