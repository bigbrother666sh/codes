# dsh-feishu — 飞书 ⇄ DeepSeek Harness 桥接

通过飞书机器人使用 DSH agent：发消息派任务、看工具进度、收结果。无需公网地址（飞书长连接）。

```
飞书 ──ws── LarkChannel ─┐
                         ├─ feishu-dsh-bridge.mjs（单进程）
dsh --profile acp ─stdio─┘   每个项目 / 群聊 / 私聊独立持久会话，跨重启可恢复
```

沿用当前 `bridge/` 的每项目一个飞书 bot、会话隔离、群聊背景与回执过滤逻辑。
Codex bridge 通过 app-server 的 `thread/*`、`turn/*` JSON-RPC 接口工作，
这里通过 DSH 的 **ACP** profile 调用 `session/*`（标准 Agent Client Protocol）。
DSH 运行中的追加消息通过随包侧车调用 `agent.steer()`，由当前 `session/prompt` 继续接收输出并完成回复。

## 前置

- 支持 ACP profile 的 DSH（导入版本为 `0.2.2-rc.5`）；`dshBin` 支持 PATH 中的 `dsh`、绝对可执行路径或 `lib/bin.js`
- 已通过 DSH Web 设置模型凭据和默认模型；桥接继承 DSH 的默认值，Web patch 可以只有界面设置
- 飞书自建应用，开启"长连接接收事件"，bot 能力已发布
- Ubuntu x86_64，使用目标运行用户的登录会话执行 `systemctl --user`
- Node ≥ 24.9，安装脚本会在需要时下载官方 Node.js 24 Linux x64 版本并校验 SHA-256；DSH 运行时要求见[官方升级说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/upgrade-guide/v0.2.1-rc.2/node-24/guide.md)

## 已有 DSH 和 dsh-feishu.service，升级 bridge

使用原服务所属的用户登录。先查看入口和工作目录，再将新版完整 `dsh-feishu/` 目录覆盖到现有源码目录。
下面以 `~/codes/dsh-feishu` 为例。完整目录包括 `steer-plugin/`、两个 YAML overlay 和所有 `.mjs` 文件。

```sh
systemctl --user cat dsh-feishu.service
# 把发布包上传为 /tmp/dsh-feishu-ubuntu-x86_64.tar.gz 后解压到源码目录的上一级
tar -xzf /tmp/dsh-feishu-ubuntu-x86_64.tar.gz -C ~/codes
cd ~/codes/dsh-feishu
bash deploy.sh upgrade
```

脚本运行 `npm ci` 和离线测试，通过后为现有用户服务写入
`dsh-feishu.service.d/10-source.conf`，更新 Node、源码入口、工作目录和 PATH，然后重启 bridge。
已有 DSH 安装、服务主体、环境文件、`config.json` 和会话数据沿用当前内容。
重启会中断当前任务，请安排在任务完成后执行。

如果原服务使用自定义配置路径，升级时可以显式指定。

```sh
FEISHU_DSH_CONFIG=/绝对路径/config.json bash deploy.sh upgrade
```

配置中显式填写的 `patch`、`steerPatch` 应继续指向更新后的 overlay。
默认随包 overlay 可以通过删除这两个配置字段，跟随源码目录自动定位。
如果曾将侧车插件和 overlay 复制到包外目录，应同步那份副本，或者恢复随包默认路径。

## 全新 Ubuntu x86_64 安装

先将完整 `dsh-feishu/` 目录放到目标机，例如 `~/codes/dsh-feishu`。以目标运行用户登录后执行。

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl xz-utils
mkdir -p ~/codes
tar -xzf /tmp/dsh-feishu-ubuntu-x86_64.tar.gz -C ~/codes
cd ~/codes/dsh-feishu
bash deploy.sh install
```

脚本会复用符合版本要求的 Node 和已有 DSH；缺少时，分别安装至
`~/.local/share/dsh-feishu/node` 和 `~/.local/share/dsh-feishu/dsh`。
新安装 DSH 固定为 `0.2.2-rc.5`。脚本创建 `~/workspace`、飞书配置模板和 secret 文件，
并生成 `dsh-web.service` 与 `dsh-feishu.service` 两个用户服务。
DSH Web 随安装启动，bridge 在模型与飞书配置完成后启用。

在自己的电脑上建立 SSH 转发，将下列用户和服务器地址替换为实际值。

```sh
ssh -N -L 3080:127.0.0.1:3080 用户名@服务器地址
```

浏览器打开 `http://127.0.0.1:3080`，在 DSH 设置中配置模型提供方、API key 和默认模型。
bridge 从同一用户的 DSH 配置及凭据文件读取模型信息。完成后在服务器上编辑下面两个文件。

```sh
editor ~/.dsh-feishu/config.json
editor ~/.dsh-feishu/secrets/main
```

将配置中的 `projects.main.feishu.appId` 填为飞书应用 AppID，secret 文件只填写 AppSecret。
`projects.main.cwd` 默认是 `~/workspace` 对应的绝对路径，可以改成实际项目目录。
飞书应用需要发布机器人能力并启用长连接接收消息；积累未 @ 的群背景需要 `im:message.group_msg` 权限。

配置完成后启用 bridge，并确保退出 SSH 后用户服务仍持续运行。

```sh
systemctl --user enable --now dsh-feishu.service
sudo loginctl enable-linger "$(id -un)"
systemctl --user status dsh-web.service dsh-feishu.service --no-pager
```

安装脚本会先尝试为当前用户启用 linger。重复执行 `install` 时会沿用已有 `config.json` 和 secret 文件。
需要额外环境变量时，可写入 `~/.dsh-feishu/bridge.env`，两个新服务都会加载。
如果使用自定义 `DSH_HOME`，请同时将 bridge 配置中的 `webPatch` 指向该 Home 的 Web 配置文件。

## 配置 `~/.dsh-feishu/config.json`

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
| `projects.<alias>.feishu.allowGroupChats` | `false` 时忽略该 bot 的全部群消息，默认允许 |
| `allowedChats` | 空 = 接受所有私聊 + 所有群 @；否则只接受列出的 chat_id |
| `disabledGroupChats` | 全局停用的群 chat_id 列表，启动时清理对应会话映射和背景 |
| `groupRequireMention` | 默认 `true`，普通请求需要 @ 当前机器人；Slash 命令可直接发送 |
| `dshBin` | 默认 `DSH_BIN` 环境变量或 PATH 中的 `dsh` |
| `dshArgs` `webPatch` `patch` | DSH 启动参数、Web 模型配置和 ACP 权限 overlay |
| `steerPatch` `steerSocket` | 追加消息侧车的 overlay 和 socket；默认随包路径，可直接搬迁目录 |
| `requestTimeoutMs` | 初始化和普通 RPC 的超时，默认 30000ms；任务执行持续等待到完成或中断 |

每个 bot 固定绑定一个项目。同一个群中的不同 bot 使用各自的会话、工作目录、背景和待处理消息。
`state.json` 使用 `项目:聊天类型:chat_id` 作为键，首次收到消息时自动迁移旧 chat_id 键下属于该 bot 的会话。
同群多 bot 使用独立 SDK cache，避免消息去重相互干扰。

## 飞书里的命令

| 命令 | 作用 |
|---|---|
| `/new`、`/reset`、`/clear` | 新建会话，清空背景和待处理消息，保留项目与 cwd |
| `/stop`、`/interrupt` 或卡片上的 ⏹ | 中断当前任务 |
| `/status` | 会话、工作目录、运行状态 |
| `/model` / `/model <名>` | 查看 / 切换模型（仅本会话） |
| `/cwd <路径>` | 切换工作目录（新建会话） |
| `/sessions` | 列出可恢复会话 |
| `/help` | 帮助 |

其他消息直接发给 agent。同一会话同时只运行一个任务，收到补充消息时默认并入当前处理轮次，
继续使用当前回复卡片。并入成功会回复“已并入当前处理轮次”。
会话尚在建立、任务已结束或侧车不可用时，消息按接收顺序保留并合并为下一轮请求，当前任务结束后自动处理。
这一规则同时适用于私聊和群聊。`/status`、`/help` 和中断命令在任务执行期间立即响应。

群聊未 @ 的普通消息按发信人、时间和正文落盘，@ 当前 bot 时连同请求一起发送给 agent。
管理命令保留背景，`/new`、`/reset`、`/clear` 会清空背景和队列。
未知 Slash 命令作为 agent 输入，未 @ 时保留已有背景。系统回执在各 bot 之间按消息 ID 过滤，
用户引用同样的文字和其他 bot 的 AI 回复可以作为背景保留。

过程卡只显示工具进度与追加消息计数，最多编辑 16 次，空闲进度心跳间隔为 120 秒。
最终回复使用最后一条 assistant 消息，工具前的过程叙述会清除；超长结果按 UTF-8 字节分卡发送。

## 权限与模型

- **权限**：`acp.patch.yml` 固定为 `danger-full-access` + `approval: never`。
  飞书发来的任务无人值守，不能等审批；因此 **bot 的私聊/群成员就是权限边界**，慎加人。
  审批卡片代码仍在（`onPermission`），若改回 `ask` 策略可直接用。
- **模型**：由 DSH 原生 `agentDefaultModel` 服务决定，基础 bundle 与 ACP profile
  按 DSH 规则加载本机通用配置 `$DSH_HOME/cordis.patch.yml`，再叠加 Web 配置
  `$DSH_HOME/profiles/web/cordis.patch.yml`（默认 `DSH_HOME=~/.dsh`）。若两者都设置默认模型，Web overlay 优先。
  Web patch 只有界面设置时仍继承 DSH 内置默认模型，不指定其他 provider 或模型作为兜底。
  GUI 改默认模型后 **重启飞书服务**，发送 `/new` 后的新会话生效；已有会话保留原选择，
  `/model` 切换只影响当前会话。启动日志只说明继承关系，`/model` 显示 DSH 返回的实际模型。

## 运维

```sh
systemctl --user status dsh-feishu
journalctl --user -u dsh-feishu -f              # 崩溃兜底
tail -f ~/.dsh-feishu/logs/bridge.log            # 主日志（含 [dsh] 子进程输出）
```

- `~/.dsh-feishu/` 保存运行期文件 `config.json`、`state.json`（会话 → {project, chatType, chatId, sessionId, cwd}）、`group-messages.json`（群背景）、`notices.json`（有界回执历史）和 `logs/`。模型凭据走 DSH 的 `~/.dsh/.credentials.yaml`，GUI 里改了这里自动一致。
- ACP 子进程按需启动，崩溃后下一条消息自动重拉；会话从 `state.json` resume。
- 使用 npx 缓存绝对路径时，升级 DSH 后应核对 `dshBin`；使用 PATH 中的 `dsh` 时会跟随当前安装。
- 修改配置后重启 DSH bridge 服务生效。任务执行中的排队消息保存在内存，群聊背景逐条落盘。

## 验证

```sh
npm test                       # 离线进程级冒烟，无需 DSH 安装、模型凭据或飞书连接
TEST_DSH_BIN=/absolute/path/to/dsh/lib/bin.js npm test  # 额外验证真实 DSH 默认模型继承，无模型请求
npm run test:steer             # 假飞书 + 真实 DSH / 模型的追加消息冒烟
npm run test:perm              # 假飞书 + 真实 DSH / 模型的审批冒烟，使用临时 ask overlay
```

真实 DSH 冒烟可用 `DSH_BIN` 指定安装路径，用 `WEB_PATCH` 指定 Web 模型配置。
这两个脚本将模型凭据复制到临时 DSH Home，以临时会话验证行为。

## 文件

| 文件 | 作用 |
|---|---|
| `feishu-dsh-bridge.mjs` | 主程序 |
| `deploy.sh` | Ubuntu x86_64 安装与升级入口，使用用户级 systemd |
| `setup-service.mjs` | 生成两个用户服务，或为已有 bridge 写入源码入口 drop-in |
| `deploy.test.mjs` | 安装/升级流程回归和 systemd unit 解析验证 |
| `conversations.mjs`、`notices.mjs` | 从 Codex bridge 复用的会话、群背景和回执逻辑，随目录独立分发 |
| `bridge.test.mjs` | 离线进程级回归，覆盖真实 JSONL 通信和侧车，模拟飞书与 agent |
| `acp.patch.yml` | DSH `acp` profile 的 overlay（权限 + 模型来源） |
| `acp-probe.mjs` | 不经飞书，直接对 ACP 发一条 prompt 的探针 |
| `smoke3-perm.mjs` | 用假 Lark SDK 跑审批卡流程的本地冒烟（需 `ask` 策略） |
| `steer-plugin/` + `steer.patch.yml` | 侧车插件：unix socket 接收 `{sessionId,text,requestId}`，对运行中的 agent 调 `steer()` 并去重；bridge 以第三个 `--patch` 挂载 |
| `smoke-steer.mjs` | 并入消息的端到端冒烟 |
