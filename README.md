# Codex Context

Codex 桌面端的本地会话侧栏。打开某个聊天的面板后，可以查看该聊天的窗口用量、压缩记录和模型路由证据。数据读取在本机完成，无需 API 密钥。

| 页面 | 内容 |
| --- | --- |
| 上下文 | 最近一次输入占有效窗口的比例、最近 32 次输入记录的趋势，以及最近一次和会话累计的输入、缓存、输出、推理 token。 |
| 路由 | 会话配置的模型、本地记录中出现的显式改派事件，以及与本机 CC Switch 代理日志精确匹配的请求。 |
| 会话 | 当前聊天 ID、模型和推理强度、压缩次数和时间、最近轮次。 |

## 本地预览

需要 Node.js。推荐使用 **Node.js 24 LTS**，完整功能用到内置的 `node:sqlite`。项目没有第三方运行依赖。

```powershell
# 使用内置示例
npm run preview -- --demo

# 使用指定的本机会话
npm run preview -- --thread <会话UUID>
```

将占位符替换为聊天的 UUID，打开终端打印的本机链接。预览在启动时绑定一个会话，页面可见时每 5 秒刷新一次。在已有 `CODEX_THREAD_ID` 的 Codex 命令环境里可直接执行 `npm run preview`。用 Ctrl+C 结束预览服务。

## 在 Codex 桌面端使用

1. 在本仓库根目录执行 `codex plugin marketplace add .`，将本地插件源添加到 Codex。
2. 在桌面端的插件目录选择 **Codex Context** 来源，安装同名插件。
3. 在本机执行的聊天中，从会话右侧面板的插件入口打开 **Codex Context**。每个聊天有独立面板；宿主没有传递会话标识时，面板会显示等待连接。

## 如何解读数字

- **窗口占比**取最近一次有记录的输入 token 除以该会话报告的窗口大小。缓存命中已经包含在输入中。会话累计会重复计入前面轮次的历史输入，因此可以超过窗口大小。压缩后到下一次用量上报之前，面板显示的是上次请求的读数。
- **路由证据**分为 Codex 显式事件和 CC Switch 代理记录。常规 Codex JSONL 会过滤部分实时事件，历史记录无法覆盖所有改派。代理核对只使用最近可用响应 ID 的精确匹配，并排除从 Codex 会话反向导入的条目。代理记录的两个名称可能因别名或版本后缀而不同。
- **数据范围**为当前聊天。面板只读取 `CODEX_HOME`（默认 `~/.codex`）下对应的活动或归档日志，以及存在时的本机 CC Switch 数据库。面板返回结构化统计和模型标识，消息正文、工具输出和响应 ID 均不会出现在报告中。远程执行的聊天需要执行端具有相应数据。
- 如果路由页显示代理记录暂不可用，可以在 CC Switch 运行时刷新。对采用 WAL 模式的数据库，插件只在现有 WAL 和共享内存文件齐备时查询，避免打开已关闭的数据库时创建辅助文件。

## 验证

```powershell
npm test
```

[官方会话面板规范](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#thread-entrypoint) · [Codex App Server 事件](https://learn.chatgpt.com/docs/app-server#turn-events) · [Codex 日志持久化策略](https://github.com/openai/codex/blob/494c43b0c53d946a7e9ea7226116413fa5b74af5/codex-rs/rollout/src/policy.rs#L179-L232)

