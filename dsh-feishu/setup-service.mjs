import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// systemd specifiers and ExecStart variable expansion also apply inside quotes.
function quote(value, executable = false) {
  if (/[\r\n\0]/.test(value)) throw new Error('Service paths must contain no line breaks or NUL bytes');
  let escaped = value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%');
  if (executable) escaped = escaped.replaceAll('$', () => '$$');
  return `"${escaped}"`;
}

export function serviceFiles({ mode, home, directory, node, dsh, config, searchPath, configDirectory }) {
  const files = new Map();
  const unitDirectory = path.join(configDirectory || path.join(home, '.config'), 'systemd', 'user');
  const environment = [
    `Environment=${quote(`PATH=${searchPath}`)}`,
    ...(config ? [`Environment=${quote(`FEISHU_DSH_CONFIG=${config}`)}`] : []),
  ].join('\n');
  const bridge = `[Service]
${mode === 'upgrade' ? 'ExecStart=\n' : ''}ExecStart=${quote(node, true)} ${quote(path.join(directory, 'feishu-dsh-bridge.mjs'), true)}
WorkingDirectory=${directory.replaceAll('%', '%%')}
${environment}
`;
  if (mode === 'upgrade') {
    files.set(path.join(unitDirectory, 'dsh-feishu.service.d', '10-source.conf'), bridge);
    return files;
  }
  files.set(path.join(unitDirectory, 'dsh-feishu.service'), `[Unit]
Description=DSH Feishu Bridge
After=network.target

${bridge}Type=simple
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
KillMode=control-group
EnvironmentFile=-%h/.dsh-feishu/bridge.env
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`);
  const dshCommand = /\.[cm]?js$/.test(dsh)
    ? `${quote(node, true)} ${quote(dsh, true)}` : quote(dsh, true);
  files.set(path.join(unitDirectory, 'dsh-web.service'), `[Unit]
Description=DeepSeek Harness Web
After=network.target

[Service]
Type=simple
ExecStart=${dshCommand} web --no-open
WorkingDirectory=%h/workspace
Environment=${quote(`PATH=${searchPath}`)}
EnvironmentFile=-%h/.dsh-feishu/bridge.env
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
KillMode=control-group
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`);
  return files;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, dsh] = process.argv.slice(2);
  if (!['install', 'upgrade'].includes(mode) || (mode === 'install' && !dsh)) {
    console.error('Usage: node setup-service.mjs install <absolute-dsh-path> | upgrade');
    process.exit(1);
  }
  const files = serviceFiles({
    mode, home: os.homedir(), directory: HERE, node: process.execPath, dsh,
    config: process.env.FEISHU_DSH_CONFIG,
    searchPath: process.env.PATH, configDirectory: process.env.XDG_CONFIG_HOME,
  });
  for (const [file, content] of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, content, { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    console.log(`已生成 ${file}`);
  }
}
