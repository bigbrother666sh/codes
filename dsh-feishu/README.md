# dsh-feishu — 飞书 ⇄ DeepSeek Harness 桥接

一个 DSH 进程、一个官方 `web` profile，同时提供 **Web UI** 和 **飞书** 两个通道：

```text
飞书 ──ws── LarkChannel ─┐
                         ├─ feishu-dsh-bridge.mjs（ACP 客户端）
dsh --profile web ───────┘   Web 127.0.0.1:3080 + 所有飞书会话
                              └─ OSBI MCP / steer 侧车
```

- DSH 只 boot 一个 profile（`web`）；不再有单独的 `acp` profile，也不再把
  `profiles/web/cordis.patch.yml` 当作 `--patch` 叠加。Web UI 和 ACP 读的是同一份
  `agent-default-model` 配置。
- bridge 仍是独立 Node 进程：它通过 ACP stdio 驱动那个唯一的 dsh 子进程。一个 dsh
  进程服务全部飞书 chat（每个 chat 一个 ACP session）。
- `web` profile 的 bundle 组合与托管 overlay 由部署脚本生成，包含 `dsh-base`、
  `dsh-web-app`、`dsh-acp-app`、OSBI MCP、steer 插件和 `standard-preset.mjs`。
  `dsh-acp` 创建会话时不会自动加入 Agent preset，而 `dsh-web-app` 把 bash/read/edit
  等模型侧工具移入了 preset；`standard-preset.mjs` 在 ACP 根会话 `agent/created`
  时显式 mount `standard`，否则飞书会话只剩 host plane 的 MCP/会话工具。

## 部署

部署入口在 OSBI 仓库，不在本目录：

```sh
bash ~/osbi-net/client/scripts/deepseek-harness/deploy-dsh-feishu.sh
```

脚本会：

1. 停止/禁用并删除已有的同名用户服务 `dsh-feishu.service`（含 drop-in）；
2. 安装固定版本 DSH `0.2.2-rc.5`（`~/.local/share/dsh-feishu/dsh`，已安装则跳过）；
3. 创建/补齐 `~/.dsh/profiles/web`（bundles、用户 patch、托管 overlay），
   并把 OSBI MCP 接入该 profile；
4. 安装/更新本 bridge（默认从 AtomGit `feat/dsh` 的 `dsh-feishu/` 拉取，
   也支持 `--source` 指定本地目录或 git URL）；
5. 生成并启动一个用户级 `dsh-feishu.service`。

常用参数：

```sh
--source <本地目录|git-url>   # 默认 AtomGit feat/dsh 下的 dsh-feishu/
--target <目录>               # 默认 ~/codes/dsh-feishu
--dsh-home <目录>             # 默认 ~/.dsh
--dry-run                     # 只打印动作，不执行
```

部署脚本会中断当前飞书 bridge 和正在执行的会话；请安排任务完成后执行。

## 配置

`~/.dsh-feishu/config.json`（首次部署会生成模板；已有配置不会被覆盖）：

```json
{
  "dshBin": "dsh",
  "projects": {
    "linxiaozhu": {
      "cwd": "~/文档/deepseek-harness/default-workspace",
      "feishu": { "appId": "cli_xxx", "appSecretPath": "~/.codes/secrets/xxx_secret" }
    }
  },
  "allowedChats": [],
  "disabledGroupChats": [],
  "groupRequireMention": true
}
```

| 字段 | 说明 |
|---|---|
| `projects.<alias>.feishu.appId` / `appSecretPath` | 飞书应用与 secret 文件（一行，权限 600） |
| `projects.<alias>.cwd` | 该项目会话的默认工作目录 |
| `projects.<alias>.feishu.allowGroupChats` | `false` 时忽略该 bot 的群消息，默认允许 |
| `allowedChats` | 空 = 接受所有私聊 + 所有群 @；否则只接受列出的 chat_id |
| `disabledGroupChats` | 全局停用的群 chat_id 列表 |
| `groupRequireMention` | 默认 `true`，普通请求需要 @ 当前机器人；Slash 命令可直接发 |
| `dshBin` | 覆盖默认 `DSH_BIN` / PATH 中的 `dsh` |
| `dshArgs` / `patch` | 默认 `--profile web` + `~/.dsh/profiles/web/dsh-feishu.patch.yml`；一般不用改 |
| `requestTimeoutMs` | 初始化和普通 RPC 超时，默认 30000ms |

运行期文件都在 `~/.dsh-feishu/`：`state.json`（chat → session）、`group-messages.json`
（群背景）、`notices.json`（回执过滤）、`logs/bridge.log`。模型凭据仍在
`~/.dsh/.credentials.yaml`，与 Web UI 同源。

## 模型与权限

- **模型**：Web UI 和 ACP 共用 `web` profile 的 `agent-default-model`。
  在 Web UI 添加 provider、设置默认模型后，**重启 `dsh-feishu.service`**，再新建
  飞书会话（或 `/new`）即可使用；已存在的会话保留原模型，用 `/model` 切换或
  `/reset` 重开会话。DSH 在进程启动时把 ACP 默认模型解析为快照，运行中改 Web
  配置不会自动改写 ACP 的默认路由。
- **Agent preset**：ACP 根会话固定使用 `standard`（由 overlay 的
  `acp-standard-preset` 行显式 mount），不依赖 Web UI 里的“默认 preset”设置；
  Web UI 的默认 preset 只影响浏览器新建的会话。已记录 preset 的会话恢复时沿用
  记录值；委派子 agent 继承创建者的 composition。
- **权限**：托管 overlay 固定 `danger-full-access` + `approval: never`。飞书任务
  无人值守，不能等审批；**bot 的私聊/群成员就是权限边界**，慎加人。审批卡片代码
  仍在（`onPermission`），把策略改回 `ask` 即可用。
- **Web UI**：`http://127.0.0.1:3080`。启动 URL 带一次性 token，从日志取：
  `journalctl --user -u dsh-feishu.service | grep 'dsh web:'`（bridge 也会把它写入
  `~/.dsh-feishu/logs/bridge.log`）。

## 飞书命令

| 命令 | 作用 |
|---|---|
| `/new`、`/reset`、`/clear` | 新建会话，清空背景和待处理消息，保留项目与 cwd |
| `/stop`、`/interrupt` 或卡片上的 ⏹ | 中断当前任务 |
| `/status` | 会话、工作目录、运行状态 |
| `/model` / `/model <名>` | 查看 / 切换模型（仅本会话） |
| `/cwd <路径>` | 切换工作目录（新建会话） |
| `/sessions` | 列出可恢复会话 |
| `/help` | 帮助 |

其他消息直接发给 agent。同一会话同时只运行一个任务，补充消息默认并入当前轮次；
会话建立中、任务刚结束或侧车不可用时，消息按接收顺序合并为下一轮请求。

群聊未 @ 的普通消息按发信人、时间、正文落盘，@ 当前 bot 时连同请求一起发送。
管理命令保留背景，`/new`、`/reset`、`/clear` 会清空背景和队列。系统回执按消息 ID
在各 bot 之间过滤；用户引用同样的文字和其他 bot 的 AI 回复可以作为背景保留。

过程卡只显示工具进度与追加消息计数，最多编辑 16 次，空闲心跳 120 秒。最终回复
使用最后一条 assistant 消息，工具前的过程叙述会清除；超长结果按 UTF-8 字节分卡。

卡片 API 失败时会自动退化为纯文本，桥接记录该消息“不是卡片”；后续不再对其
调用 `updateCard`，最终回复也改发新的文本消息。若 Feishu 返回 230001
（`This message is NOT a card`），同样立即清除卡片 id 并降级，避免反复报错。
卡片 JSON 使用 2.0：按钮直接放在 `body.elements`，点击回传数据放在 `behaviors`，
不能再使用 1.0 的 `tag: action` 容器（否则 Feishu 返回 230099/200861）。

## 运维

```sh
systemctl --user status dsh-feishu
journalctl --user -u dsh-feishu -f
tail -f ~/.dsh-feishu/logs/bridge.log
```

- 一个 systemd unit 内是 bridge + 一个 dsh 进程；Web 和飞书同生共死。重启服务会
  同时中断两个通道，请从终端或脱离当前会话的方式执行。
- dsh 子进程按需启动；崩溃后下一条飞书消息会重拉，Web 也会随之恢复。
- 修改 `~/.dsh-feishu/config.json` 后重启服务生效；任务中的排队消息只在内存。
- Web UI 的模型/provider 配置写入 `~/.dsh/profiles/web/cordis.patch.yml`；
  `dsh-feishu.patch.yml` 是部署脚本管理的文件，升级会重写，不要手改。

## 开发与验证

```sh
npm ci
npm test                                                        # 离线，无需 DSH/凭据/飞书
TEST_DSH_BIN=/abs/path/to/dsh/lib/bin.js npm test               # 额外验证真实 DSH 默认模型
node acp-probe.mjs <dsh-bin> <dsh-feishu.patch.yml> <cwd> "hi"  # 不经飞书直接打 ACP
```

离线测试覆盖进程入口、JSONL 传输、群聊/回执/队列/审批/steer，以及“Web 启动 URL
写入 bridge 日志”。真实 DSH 测试会在临时 `DSH_HOME` 里创建 `web` profile，
挂载 Web + ACP + 托管 overlay，验证默认模型继承。

## 文件

| 文件 | 作用 |
|---|---|
| `feishu-dsh-bridge.mjs` | 主程序：ACP 客户端、飞书路由、会话/队列/卡片 |
| `conversations.mjs`、`notices.mjs` | 群聊背景、项目绑定、回执过滤 |
| `bridge.test.mjs` | 离线进程级回归 |
| `steer-plugin/index.js` | unix socket 侧车：对运行中的 agent 调 `steer()` 并去重 |
| `standard-preset.mjs` | 托管 overlay 挂载：为 ACP 根会话显式 mount `standard` preset |
| `acp-probe.mjs` | 不经飞书的 ACP 探针 |
| `config.example.json` | 配置模板 |

部署、DSH 安装、`web` profile 与 systemd unit 由
`~/osbi-net/client/scripts/deepseek-harness/deploy-dsh-feishu.sh` 负责。
