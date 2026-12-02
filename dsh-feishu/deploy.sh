#!/usr/bin/env bash
set -euo pipefail

mode="${1:-}"
if [[ "$mode" != install && "$mode" != upgrade ]]; then
  echo '用法 bash deploy.sh install | upgrade'
  exit 1
fi

source /etc/os-release
if [[ "${ID:-}" != ubuntu || "$(uname -m)" != x86_64 ]]; then
  echo '部署脚本适用于 Ubuntu x86_64。' >&2
  exit 1
fi

bridge_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
runtime_dir="$HOME/.local/share/dsh-feishu"
config_file="${FEISHU_DSH_CONFIG:-$HOME/.dsh-feishu/config.json}"
export PATH="$runtime_dir/node/bin:$runtime_dir/dsh/node_modules/.bin:$HOME/.local/bin:$PATH"
task_tmp=''
trap 'if [[ -n "$task_tmp" ]]; then rm -rf -- "$task_tmp"; fi' EXIT

if ! systemctl --user show-environment >/dev/null; then
  echo '请通过目标用户的登录会话执行，让 systemctl --user 连接到该用户的服务管理器。' >&2
  exit 1
fi
if [[ "$mode" == upgrade ]]; then
  systemctl --user cat dsh-feishu.service >/dev/null
fi

# Reuse a suitable Node installation, or install the official Linux x64 build
# into a stable, user-owned path shared by the generated services.
if ! command -v node >/dev/null || ! node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  process.exit(major > 24 || (major === 24 && minor >= 9) ? 0 : 1);
'; then
  for required in curl tar xz sha256sum; do
    if ! command -v "$required" >/dev/null; then
      echo '请先安装系统依赖 sudo apt-get install -y ca-certificates curl xz-utils' >&2
      exit 1
    fi
  done
  task_tmp="$(mktemp -d)"
  node_url='https://nodejs.org/dist/latest-v24.x'
  curl --fail --location --retry 3 "$node_url/SHASUMS256.txt" -o "$task_tmp/SHASUMS256.txt"
  node_archive="$(awk '$2 ~ /^node-v24\.[0-9]+\.[0-9]+-linux-x64\.tar\.xz$/ { print $2; exit }' "$task_tmp/SHASUMS256.txt")"
  if [[ -z "$node_archive" ]]; then echo '无法从官方清单找到 Node.js 24 Linux x64 安装包。' >&2; exit 1; fi
  curl --fail --location --retry 3 "$node_url/$node_archive" -o "$task_tmp/$node_archive"
  awk -v archive="$node_archive" '$2 == archive' "$task_tmp/SHASUMS256.txt" > "$task_tmp/node.sha256"
  (cd "$task_tmp" && sha256sum --check node.sha256)
  mkdir -p "$runtime_dir"
  tar -xJf "$task_tmp/$node_archive" -C "$runtime_dir"
  ln -sfnT "$runtime_dir/${node_archive%.tar.xz}" "$runtime_dir/node"
  hash -r
fi
node --version

cd "$bridge_dir"
npm ci --no-audit --no-fund
npm test

if [[ "$mode" == upgrade ]]; then
  # Keep the existing base unit and its environment files. Only update the
  # source entry point, working directory and executable search path.
  node setup-service.mjs upgrade
  systemctl --user daemon-reload
  systemctl --user restart dsh-feishu.service
  systemctl --user is-active dsh-feishu.service
  echo '升级完成。查看日志 journalctl --user -u dsh-feishu.service -n 50 --no-pager'
  exit 0
fi

if [[ -n "${DSH_BIN:-}" ]]; then
  dsh_bin="$(command -v -- "$DSH_BIN")"
elif command -v dsh >/dev/null; then
  dsh_bin="$(command -v dsh)"
else
  mkdir -p "$runtime_dir/dsh"
  npm install --prefix "$runtime_dir/dsh" --no-audit --no-fund '@deepseek-ai/dsh@0.2.2-rc.5'
  dsh_bin="$runtime_dir/dsh/node_modules/.bin/dsh"
fi
dsh_bin="$(readlink -f -- "$dsh_bin")"
node - "$config_file" "$dsh_bin" <<'NODE'
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const [configFile, dshBin] = process.argv.slice(2);
const workspace = path.join(os.homedir(), 'workspace');
fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(path.dirname(configFile), { recursive: true });
if (!fs.existsSync(configFile)) {
  const secret = path.join(path.dirname(configFile), 'secrets', 'main');
  fs.mkdirSync(path.dirname(secret), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(secret)) fs.writeFileSync(secret, '', { mode: 0o600 });
  fs.writeFileSync(configFile, JSON.stringify({
    dshBin, projects: { main: { cwd: workspace, feishu: { appId: '填写飞书AppID', appSecretPath: secret } } },
    allowedChats: [], disabledGroupChats: [], groupRequireMention: true,
  }, null, 2) + '\n', { mode: 0o600 });
  console.log(`已生成待填写配置 ${configFile}`);
}
NODE
node setup-service.mjs install "$dsh_bin"
systemctl --user daemon-reload
systemctl --user enable --now dsh-web.service
if ! loginctl enable-linger "$(id -un)"; then
  echo "要在退出登录后继续运行，请执行 sudo loginctl enable-linger $(id -un)"
fi
echo "DSH Web 已启动。配置模型后，填写 $config_file 中的 AppID、工作目录与 secret 文件。"
echo '随后启动 bridge systemctl --user enable --now dsh-feishu.service'
echo '查看日志 journalctl --user -u dsh-web.service -u dsh-feishu.service -f'
