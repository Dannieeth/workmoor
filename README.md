<p align="center">
  <img src="./assets/prod/workmoor-web-icon-192x192.png" width="80" height="80" alt="Workmoor 图标" />
</p>

# Workmoor

在自己电脑上运行编程智能体的本地应用，可用桌面版，也可用本机浏览器打开。

支持 Claude Code、Codex、OpenCode、Grok Build、Antigravity、Kiro、Pi、Muse Code、fx，以及任何 [ACP](./docs/user/providers-acp.md) 智能体。

> 这是一个非官方的衍生项目，基于 T3 Code 的 MIT 授权源码修改而来，与 T3 Tools, Inc. 没有任何关联，也未获其认可或维护。

## 与上游的区别

- 没有统计、遥测上报、崩溃上报和反馈上传。日志、用量和诊断数据只保存在本机。
- 没有账号系统、云端中继、手机端、访客链接和 Tailscale，服务只监听本机回环地址。
- 桌面版可以通过 SSH [连接你自己的其他设备](./docs/user/ssh-machines.md)，不经过任何第三方服务。
- 不向上游项目的服务器发送任何请求，也没有自动更新。

以下联网行为仍然保留，都与上游服务器无关，或者需要你主动触发：

| 行为                                     | 访问的地址                                |
| ---------------------------------------- | ----------------------------------------- |
| 智能体自身的请求                         | 各智能体的服务商                          |
| 检查智能体命令行工具的新版本             | npm、GitHub 和各服务商                    |
| 用量页的模型价格表                       | GitHub 上的 LiteLLM 项目                  |
| 拉取请求、议题等代码托管功能             | 你自己配置的代码托管平台                  |
| 启用本地朗读或听写时下载语音运行库和模型 | GitHub（`pingdotgg/audio.cpp`）、模型仓库 |
| 在外观设置里搜索主题                     | 主题市场                                  |

## 从源码运行

需要 Node.js 26.15.1 和 pnpm，版本以 `package.json` 为准。

```bash
corepack enable
pnpm install
pnpm exec vp run build:desktop
pnpm exec vp run start:desktop
```

只用浏览器版：

```bash
pnpm exec vp run build
pnpm exec vp run start
```

打包安装程序：macOS 用 `pnpm dist:desktop:dmg`，Windows 用 `pnpm dist:desktop:win`，Linux 用 `pnpm dist:desktop:linux`。更多说明见[开发手册](./docs/operations/00_development.md)。

使用前需要先安装并登录至少一个智能体，步骤见 [安装说明](./docs/user/install.md)。

数据保存在 `~/.t6`，不会读取或改动已有的 T3 Code 数据。

## 文档

- [安装与首次运行](./docs/user/install.md)
- [权限模式](./docs/user/permission-modes.md)
- [代码托管](./docs/user/source-control.md)
- [通过 MCP 连接外部智能体](./docs/user/outside-agents.md)
- [常见问题](./docs/user/faq.md)
- [全部文档](./docs/README.md)

## 许可

源码使用 [MIT 许可](./LICENSE)，保留上游的版权声明。
