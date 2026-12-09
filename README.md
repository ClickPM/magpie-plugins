# Magpie Plugins（自研插件与边车套件）

面向 [Magpie](https://usemagpie.ai) 的自研 Web UI 页面插件、零依赖 Bun 边车服务与跨平台客户端同步工具集。包含两套可独立或联合部署的插件模块：

1. **Fleet / 设备同步（`magpie-fleet-page` + `magpie-fleet` + `cli`）**：在 Magpie 侧边栏提供多设备 × 多 Agent 配置同步矩阵、同步审计历史与双源调用统计（本地 MCP Hub + 远端模型网关），配套跨平台客户端 CLI 一键原子同步 9 种 AI 编程客户端配置。
2. **MCP 工具箱 / MCP Tools（`magpie-tools-page` + `magpie-tools`）**：在 Magpie 侧边栏提供可视化控制面板，并通过 Streamable HTTP 暴露 4 个自托管 MCP Server（`web-search` 四梯队联网搜索、`image-gen` 图像生成与编辑、`gemini-api` 官方 CLI 13 能力封装、`skills` MCP 使用手册热更新分发）。

---

## 架构总览

```mermaid
graph TB
    subgraph clients["多端客户端（macOS / Linux / Windows）"]
        CLI["magpie-fleet CLI<br/>原子写入 / 写前备份 / 漂移保护 / 一键回滚"]
        AGENTS["9 种 AI 客户端<br/>Claude Code / Claude Desktop / Cursor / Zed<br/>Codex / Pi / DeepSeek Harness / Antigravity / Devin"]
    end

    subgraph host["Magpie 宿主机"]
        MAGPIE["Magpie Hub<br/>:3425 Gateway & MCP Hub<br/>:3430 Web UI"]
        FLEET_UI["插件：magpie-fleet-page<br/>侧边栏「设备同步 / Fleet」"]
        FLEET_SVC["边车：magpie-fleet（Bun + SQLite）<br/>:3431 API + 0600 Unix Socket"]
        TOOLS_UI["插件：magpie-tools-page<br/>侧边栏「MCP 工具箱 / MCP Tools」"]
        TOOLS_SVC["边车：magpie-tools（Bun 零依赖）<br/>:3432 4 个 MCP + 签名媒体下载"]
    end

    subgraph remote["可选远端模型网关"]
        REMOTE_GW["远端 Magpie / OpenAI 兼容网关<br/>/v1/models · /v1/responses · /v1/images/*"]
    end

    CLI -.->|"Bearer Device Token<br/>GET /api/v1/desired & POST /reports"| FLEET_SVC
    CLI -->|"原子写入单一 magpie MCP 条目 + 模型配置"| AGENTS
    AGENTS -->|"Streamable HTTP /mcp/magpie/hub<br/>按 device/agent 隔离 MCP-only Key"| MAGPIE
    FLEET_UI -.->|"loopback /api/ui/*"| FLEET_SVC
    TOOLS_UI -.->|"loopback /api/ui/*"| TOOLS_SVC
    FLEET_SVC -.->|"admin=local /v1/magpie/admin"| MAGPIE
    FLEET_SVC -.->|"可选只读模型账本 & 模型目录"| REMOTE_GW
    MAGPIE -->|"127.0.0.1:3432/mcp/{search,image,gemini-api,skills}<br/>Bearer TOOLS_MCP_TOKEN"| TOOLS_SVC
    TOOLS_SVC -.->|"Tier1 搜索 / 图像生成 / 可选远端回退"| REMOTE_GW
```

---

## 目录结构

```text
magpie-plugins/
├── plugins/
│   ├── magpie-fleet-page/        # Magpie 侧边栏插件：设备同步 / Fleet（端口 3431）
│   └── magpie-tools-page/        # Magpie 侧边栏插件：MCP 工具箱 / MCP Tools（端口 3432）
├── services/
│   ├── fleet/                    # magpie-fleet 边车服务（Bun + SQLite，零 npm 依赖）
│   └── tools/                    # magpie-tools 边车服务（Bun，零 npm 依赖，含单元测试）
├── cli/                          # magpie-fleet 跨平台客户端同步 CLI（Node >= 22，ESM）
└── deploy/                       # 通用部署与运维脚本（systemd --user + 配置模板）
    ├── bootstrap.sh              # 幂等初始化脚本（支持自定义主机 IP / 端口 / 目录）
    ├── fleet-admin.sh            # 宿主机设备管理脚本（仅经 0600 Unix Socket 通信）
    ├── env.example               # Magpie Web 密钥配置示例
    └── model-keys.example.json   # 可选远端模型网关密钥配置示例
```

---

## 插件详解

### 1. 设备同步插件（`magpie-fleet-page` + `services/fleet` + `cli`）

解决多台开发机、多个 AI 编程工具重复配置 MCP Server 与模型路由、密钥散落以及缺乏审计视图的问题。

- **多端统一收口**：所有客户端仅写入一个指向 Magpie Hub 的 `magpie` 条目，每个 `(device, agent)` 自动签发独立的 MCP-only 网关密钥（通过 Magpie `models: ["-"]` 限制不可调用模型），凭据隔离、可随时吊销。
- **支持 9 种 MCP 客户端与 2 种模型客户端**：
  - **MCP 目标**：`claude`（Claude Code）、`claude-desktop`（自动桥接 `mcp-remote` stdio）、`cursor`、`zed`（保留 JSONC 注释）、`codex`（保留 TOML 注释与用户自定义超时/开关字段）、`pi`、`harness`（DeepSeek Harness，自动写入 patch 层 `- insert:` 列表）、`antigravity`、`devin`。
  - **模型目标**：`pi`（`models.json` / `settings.json`）、`dsh`（DeepSeek Harness 根及各 profile `cordis.patch.yml`、`.credentials.yaml`、`.env`，自动过滤 schema 不支持的思考档位与 compat 字段）。
- **单事务原子写入与回滚**：写前自动备份至 `~/.magpie-fleet/backups/`（`0600`），检测未托管冲突条目时默认拒绝覆盖（确认后传 `--accept-drift`），支持 `rollback latest` 安全回滚（若文件被手工二次修改则拒绝覆盖）。
- **双源调用看板**：在 Magpie Web UI 侧边栏展示设备同步矩阵、同步历史报告、本地 MCP 调用明细与远端模型调用 / Token 统计。
- **零明文管理面**：设备注册、轮换、吊销仅监听宿主机 `0600` Unix Domain Socket；服务端仅存储设备 Token 的 SHA-256 哈希，每次生成接入 Bundle 自动轮换旧 Token。

### 2. MCP 工具箱插件（`magpie-tools-page` + `services/tools`）

通过一个零 npm 依赖的 Bun 边车提供 4 个 Streamable HTTP MCP 服务及可视化控制面板（支持在 Magpie 沙箱 iframe 下免预检跨机访问）：

| MCP 端点 | 工具数 | 核心能力 |
|---|---|---|
| `/mcp/search`（`web-search`） | 4 | `web_search`（四梯队自动故障转移，可在面板拖拽调序与单独开关）、`perplexity_search`（严格 `/search` 端点，支持批量/域名/语言/国家/上下文过滤）、`web_fetch`（免 Key 网页正文 Markdown 提取）、`search_status` |
| `/mcp/image`（`image-gen`） | 3 | `generate_image`、`edit_image`（支持最多 4 张参考图 URL/Data URI，内置 SSRF 内网地址防护）、`image_status`；返回 MCP 内联图片块 + 1 小时有效 HMAC 签名局域网下载链接（`/files/*`） |
| `/mcp/gemini-api`（`gemini-api`） | 13 | 封装官方 `google-gemini/gemini-api-cli`（`v0.7.0`）：`generate`、`image`（含 Nano Banana 3 透明底/遮罩/升采样/SVG 分层/精准像素尺寸）、`tts`、`music`、`video`、`analyze`、`decide`（Decisions API）、`transcribe`、`agent`、`files`、`models`、`voices`、`manage`；内置多 Key 轮询与 401/403/429 自动退避，禁止读取宿主机任意本地文件 |
| `/mcp/skills`（`skills`） | 3 + SEP-2640 | 经 MCP Hub 向所有 Agent 分发各 MCP Server 的使用手册（`SKILL.md` 与支撑文件）：提供 `list` / `get` / `read` 工具，并前向兼容 `skills/list`、`skills/get`、`resources/read`、`resources/directory/read`；支持通过原子符号链接与 `.generation` 文件实现零重启热更新 |

**`web-search` 四梯队说明（默认优先级，可在控制面板自由调整）：**

1. **`codex`**：调用 OpenAI Responses API（`/v1/responses`）的 `web_search` 工具，双定时器（空闲超时 + 总超时）流式解析 SSE 回答与 `url_citation` 引用。
2. **`agy`**：在隔离临时工作区中拉起 search-only 模式的 `agy acp`（通过 `PreToolUse` Hook 白名单仅放行 `search_web`，禁用所有内置技能与文件/终端能力），内置每小时配额限制、429 冷却期与 ToS 告警熔断器；支持在控制面板一键安装二进制与完成交互式 OAuth 登录。
3. **`perplexity`**：调用 Perplexity `/search` 接口获取结构化网页结果与摘要。
4. **`magpie`**：调用本地 Magpie 的免 Key `web-search` MCP（可配合第三方免 Key 插件如 `@guotree/magpie-websearch` 使用），并支持可选的远端 Magpie 回退开关。

---

## 安全设计要点

- **全链路回环隔离**：`/mcp/*` 仅允许 loopback 访问且强制校验 32 字节随机 Bearer Token（常量时间比较）；`/api/ui/*` 与控制面板静态页仅允许 loopback 访问（经 Magpie 反向代理暴露给已认证的 Web UI）；`/api/admin/*` 仅允许 loopback 与 `0600` Unix Socket 访问。
- **沙箱 iframe 兼容**：由于 Magpie 插件页运行在 `Origin: null` 且默认 `CSP: connect-src 'none'` 的沙箱 iframe 中，两套插件均在启动时自动交接至 `window.magpie.service` 代理源，UI 变更请求均采用 CORS 安全列简单请求（`POST` + `text/plain;charset=UTF-8`），避免跨机访问时触发 `OPTIONS` 预检失败。
- **密钥零泄露**：配置文件与目录强制 `0600` / `0700` 权限；UI 状态接口仅返回掩码预览（如 `sk-1…def`）；所有错误输出与活动日志自动经 `scrubSecrets` 脱敏。
- **文件与网络防护**：`image-gen` / `gemini-api` 下载外部输入时拦截私有网段与元数据地址（防 SSRF），拒绝任意本地路径；`skills` 拒绝符号链接、路径遍历、超限文件（单技能上限 512 文件 / 16 MiB）；`/files/*` 媒体链接采用 HMAC-SHA256 签名且默认 1 小时过期、磁盘总量 256 MiB 自动淘汰。

---

## 快速上手

### 前置依赖

- **服务端**：Linux（推荐配合 `systemd --user` 常驻，macOS 亦可直接命令行运行）、[Bun](https://bun.sh) >= 1.1、Node.js >= 22、[Magpie](https://usemagpie.ai)
- **客户端（使用 `magpie-fleet` CLI 时）**：Node.js >= 22（支持 macOS / Linux / Windows Git Bash）

### 方式一：Linux `systemd --user` 一键部署

```bash
# 1. 克隆仓库
git clone https://github.com/ClickPM/magpie-plugins.git
cd magpie-plugins

# 2. 准备宿主机密钥目录（0700 / 0600）
mkdir -p ~/.magpie-plugins && chmod 700 ~/.magpie-plugins
cp deploy/env.example ~/.magpie-plugins/web.env
chmod 600 ~/.magpie-plugins/web.env
# 编辑 ~/.magpie-plugins/web.env，填入随机 MAGPIE_WEB_KEY

# （可选）如需启用模型配置同步、远端模型账本或 Codex 搜索 / 图像生成默认网关：
cp deploy/model-keys.example.json ~/.magpie-plugins/model-keys.json
chmod 600 ~/.magpie-plugins/model-keys.json

# 3. 执行幂等部署（将 MAGPIE_PUBLIC_HOST 替换为你的局域网 IP）
MAGPIE_PUBLIC_HOST=192.168.1.100 ./deploy/bootstrap.sh
```

部署完成后，在浏览器打开 `http://<你的主机IP>:3430/?k=<MAGPIE_WEB_KEY>`，即可在左侧边栏看到 **设备同步（Fleet）** 与 **MCP 工具箱（MCP Tools）** 两个插件标签页。

### 方式二：手动挂载到已有 Magpie 实例

如果你已经在运行 Magpie，可以直接注册两个插件目录并分别启动边车：

```bash
# 1. 在 Magpie 中注册页面插件
magpie plugin add /path/to/magpie-plugins/plugins/magpie-fleet-page
magpie plugin add /path/to/magpie-plugins/plugins/magpie-tools-page

# 2. 启动边车服务（可按需通过环境变量自定义端口、数据目录与公开 URL）
bun run services/fleet/src/index.ts
bun run services/tools/src/index.ts

# 3. 将 magpie-tools 的 4 个 MCP 端点添加到 Magpie Library
#    URL 分别为：
#    http://127.0.0.1:3432/mcp/search
#    http://127.0.0.1:3432/mcp/image
#    http://127.0.0.1:3432/mcp/gemini-api
#    http://127.0.0.1:3432/mcp/skills
#    Header: Authorization: Bearer ${TOOLS_MCP_TOKEN}
```

### 客户端设备接入（`magpie-fleet` CLI）

```bash
# 1. 在服务端创建设备（默认自动在 Magpie 中签发 8 个 Agent 的 MCP-only 密钥）
./deploy/fleet-admin.sh device add laptop

# 2. 在客户端安装 CLI 依赖
cd cli && npm ci --ignore-scripts

# 3. 通过 SSH 管道将单行 Bundle 绑定到客户端（密钥不落盘、不打印）
ssh <你的服务端> '/path/to/magpie-plugins/deploy/fleet-admin.sh device bundle laptop' \
  | node bin/magpie-fleet.mjs remote set --bundle -

# 4. 预览变更并探测 MCP Hub 与模型通道（有待变更时退出码为 2）
node bin/magpie-fleet.mjs check

# 5. 演练与正式同步
node bin/magpie-fleet.mjs sync --dry-run
node bin/magpie-fleet.mjs sync

# 6. 常用维护命令
node bin/magpie-fleet.mjs sync --target claude,pi   # 仅同步指定客户端
node bin/magpie-fleet.mjs status                    # 查看当前绑定与已应用版本
node bin/magpie-fleet.mjs backups                   # 列出历史备份事务
node bin/magpie-fleet.mjs rollback latest           # 一键回滚最近一次变更
```

---

## `skills` 端点磁盘规范

`magpie-tools` 的 `/mcp/skills` 端点从 `SKILLS_DIR`（默认 `~/.magpie-plugins/tools/skills` 或部署脚本中的 `~/.magpie-plugins/skills`）读取技能目录：

```text
<SKILLS_DIR>/
├── .generation                  # 可选 JSON，至少包含 {"id": "<generation-id>"}
└── <server-id>/                 # 对应 MCP Server ID（小写 kebab-case）
    └── <skill-name>/            # 技能名（需与 SKILL.md frontmatter.name 一致）
        ├── SKILL.md             # 含 YAML frontmatter（name, description）
        └── references/
            └── guide.md         # 任意支撑文件，供 skills__read 读取
```

推荐在发布时将新版本写入 `<skills.d>/<generation>` 目录后原子切换 `<SKILLS_DIR>` 符号链接；服务每次请求前校验 `realpath` 与 `.generation` 元数据，变化时自动重扫，无需重启。设置 `SKILLS_DECLARE_EXTENSION=1` 可在 `initialize` 响应中额外声明 SEP-2640 的 `resources` 与 `io.modelcontextprotocol/skills` 扩展能力。

---

## 主要环境变量

### `services/fleet`（`magpie-fleet`）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `FLEET_PORT` | `3431` | HTTP 监听端口 |
| `FLEET_DB` | `~/.magpie-plugins/fleet/fleet.db` | SQLite 数据库路径 |
| `FLEET_ADMIN_SOCK` | `~/.magpie-plugins/fleet/admin.sock` | 宿主机管理 Unix Socket 路径（`0600`） |
| `FLEET_PAGE_DIR` | `plugins/magpie-fleet-page/page` | 插件静态页目录 |
| `FLEET_PUBLIC_URL` | `http://127.0.0.1:3431` | 签发给客户端 Bundle 的访问地址 |
| `MAGPIE_LOCAL_URL` | `http://127.0.0.1:3425` | 本机 Magpie Admin API 地址 |
| `MAGPIE_PUBLIC_URL` | `http://127.0.0.1:3425` | 下发给客户端的 Magpie MCP Hub 地址 |
| `MAGPIE_ADMIN_KEY_FILE` | `~/.magpie-plugins/magpie-admin-key` | Magpie `admin=local` 密钥文件路径 |
| `MODEL_KEYS_FILE` | `~/.magpie-plugins/model-keys.json` | 可选远端模型网关密钥文件 |
| `LEDGER_POLL_MS` | `60000` | 双源调用账本轮询间隔（毫秒） |

### `services/tools`（`magpie-tools`）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `TOOLS_PORT` | `3432` | HTTP 监听端口 |
| `TOOLS_DATA_DIR` | `~/.magpie-plugins/tools` | 配置、下载二进制与签名媒体存储目录 |
| `TOOLS_PAGE_DIR` | `plugins/magpie-tools-page/page` | 控制面板静态页目录 |
| `TOOLS_PUBLIC_URL` | `http://127.0.0.1:3432` | 生成 `/files/*` 签名下载链接的基地址 |
| `TOOLS_MCP_TOKEN` / `TOOLS_MCP_TOKEN_FILE` | `~/.magpie-plugins/tools-mcp-token` | `/mcp/*` 端点鉴权 Bearer Token |
| `MAGPIE_LOCAL_URL` | `http://127.0.0.1:3425` | 本地 Magpie 免 Key 搜索地址 |
| `MODEL_KEYS_FILE` | `~/.magpie-plugins/model-keys.json` | 可选远端网关默认地址与密钥来源 |
| `TOOLS_MODEL_DEVICE` | *(空，优先取 `defaultKey` / `server` / 首项)* | 指定从 `model-keys.json` 继承的设备键名 |
| `SKILLS_DIR` | `<TOOLS_DATA_DIR>/skills` | `skills` MCP 根目录（支持原子符号链接） |
| `SKILLS_DECLARE_EXTENSION` | `0` | 设为 `1` 时在 `initialize` 声明 SEP-2640 扩展 |
| `PERPLEXITY_API_KEY` / `GEMINI_API_KEY` | *(空)* | 可选环境变量兜底（面板中配置的密钥优先） |

---

## 本地测试

```bash
# 运行 magpie-tools 全量单元测试（Bun）
bun test services/tools/test/

# 运行 magpie-fleet CLI 语法检查与端到端测试（Node >= 22）
cd cli && npm ci --ignore-scripts && npm run check && npm test
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
