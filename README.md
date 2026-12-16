# CodeRelay

CodeRelay（码驿）是一款集 **Web 管理面板**、**全语言 AST 级只读 MCP（Streamable HTTP）** 与 **标准 A2A 协议（Agent Card + JSON-RPC 2.0）** 于一体的通用代码协作网关，支持基于 `web-tree-sitter` 解析 TS/JS/Vue/Python/Go/Java/Kotlin/Rust/C#/PHP/Ruby 等多语言源码（并针对 `.proto` 等格式自动规则降级），可视化管理多语言仓库并热切换 `MCP` / `A2A` 访问权限。

## 环境要求

- Node.js >= 20（当前环境：Node v24）
- pnpm

## 核心配置

1. 环境变量（`.env`，参考 `.env.example`，首次运行可执行 `cp .env.example .env`）：
   - `HOST`：监听地址（默认 `0.0.0.0`）
   - `PORT`：监听端口（默认 `3840`）
   - `MCP_AUTH_TOKEN`：强随机鉴权密钥（禁止使用占位符）
   - `MAX_MCP_HOPS`：级联调用最大跳数（默认 `2`，配合请求头 `X-MCP-Hop` 防循环）
   - `ADMIN_ALLOW_REMOTE`：Web 管理面板是否允许远程访问（默认 `false`，仅本机 `127.0.0.1` / `localhost` 可访问）
   - `ADMIN_AUTH_TOKEN`：开启远程管理时必须配置的管理员口令（>= 12 字符）
2. 项目配置（`projects.config.json`，首次运行先执行 `cp projects.config.example.json projects.config.json`）：
   - 可直接在 Web 控制面板自动探测、增删项目与切换 `enableMcp` / `enableA2a`，自动原子持久化。
   - 仅开放各项目的 `docsRoots` 与 `codeRoots` 只读访问，自动跳过 `node_modules/`、`.git/`、`vendor/`、`target/`、`.venv/`、`__pycache__/` 等构建与依赖目录，严禁访问 `.env*`、生产配置（`application-prod.*`、`appsettings.Production.json`）、私钥与凭据文件，并对输出中的密钥及数据库连接串自动脱敏。

## 常用命令

```bash
pnpm install      # 安装依赖
pnpm typecheck    # TypeScript 类型检查
pnpm build        # 编译到 dist/
pnpm start        # 生产方式启动网关（默认 :3840）
pnpm dev          # 开发模式启动
pnpm test         # 运行版本、AST 引擎、MCP 与 A2A 全套测试
```

## 服务端点一览

- Web 管理面板（仅本机）：`http://127.0.0.1:3840/`
- 健康检查：`http://<内网IP>:3840/health`
- MCP 入口（Streamable HTTP + Bearer）：`http://<内网IP>:3840/mcp`
- A2A Agent Card：`http://<内网IP>:3840/.well-known/agent.json`
- A2A JSON-RPC 入口（Bearer）：`http://<内网IP>:3840/a2a`

## 局域网客户端接入示例

- **Codex CLI**（`~/.codex/config.toml`）：
  ```toml
  [mcp_servers.code_relay]
  url = "http://<内网IP>:3840/mcp"
  bearer_token_env_var = "CODE_RELAY_TOKEN"
  ```
- **通用 HTTP MCP 客户端（Antigravity 等）**：
  ```json
  {
    "mcpServers": {
      "code-relay": {
        "type": "streamable-http",
        "url": "http://<内网IP>:3840/mcp",
        "headers": {
          "Authorization": "Bearer <MCP_AUTH_TOKEN>"
        }
      }
    }
  }
  ```
- **仅支持本地 `stdio` 的客户端兜底（如部分 DeepSeek 客户端）**：
  ```json
  {
    "mcpServers": {
      "code-relay": {
        "command": "npx",
        "args": [
          "-y",
          "mcp-remote",
          "http://<内网IP>:3840/mcp",
          "--header",
          "Authorization:Bearer <MCP_AUTH_TOKEN>"
        ]
      }
    }
  }
  ```
