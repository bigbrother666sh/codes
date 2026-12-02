import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { serviceFiles } from './setup-service.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('fresh user units pin Node, DSH, source directory and executable search path', () => {
  const files = serviceFiles({
    mode: 'install', home: '/home/example', directory: '/home/example/codes/dsh-feishu',
    node: '/home/example/.local/node/bin/node', dsh: '/home/example/dsh/lib/bin.js',
    searchPath: '/home/example/.local/node/bin:/usr/bin:/bin',
  });
  const bridge = files.get('/home/example/.config/systemd/user/dsh-feishu.service');
  const web = files.get('/home/example/.config/systemd/user/dsh-web.service');
  assert.match(bridge, /ExecStart="\/home\/example\/\.local\/node\/bin\/node"/);
  assert.match(bridge, /KillMode=control-group/);
  assert.match(bridge, /WantedBy=default.target/);
  assert.match(web, /"\/home\/example\/dsh\/lib\/bin.js" web --no-open/);
  assert.match(web, /EnvironmentFile=-%h\/.dsh-feishu\/bridge.env/);
});

test('upgrade emits a source drop-in while retaining base-unit configuration', () => {
  const files = serviceFiles({
    mode: 'upgrade', home: '/home/example', directory: '/a path/100%/$repo',
    node: '/usr/bin/node', config: '/another path/config.json', searchPath: '/usr/bin:/bin',
    configDirectory: '/custom/config',
  });
  assert.equal(files.size, 1);
  const dropIn = files.get('/custom/config/systemd/user/dsh-feishu.service.d/10-source.conf');
  assert.match(dropIn, /ExecStart=\nExecStart=/);
  assert.match(dropIn, /"\/a path\/100%%\/\$\$repo\/feishu-dsh-bridge.mjs"/);
  assert.match(dropIn, /FEISHU_DSH_CONFIG=\/another path\/config.json/);
  assert.doesNotMatch(dropIn, /EnvironmentFile|Restart=|DSH_HOME=/);
});

function deploymentFixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-deploy-test-'));
  const commands = path.join(directory, 'bin');
  const trace = path.join(directory, 'commands');
  fs.mkdirSync(commands);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const stub = (name, text) => fs.writeFileSync(path.join(commands, name), `#!/bin/bash\n${text}\n`, { mode: 0o755 });
  stub('node', `if [[ "$1" == setup-service.mjs ]]; then
  printf 'setup %s\\n' "$2" >> "$TEST_TRACE"
elif [[ "$1" == -e ]]; then
  [[ "$TEST_REQUIRE_NODE" == 0 ]]
else
  exec "$TEST_NODE" "$@"
fi`);
  stub('npm', `printf 'npm %s\\n' "$*" >> "$TEST_TRACE"
if [[ "$1" == ci && "$TEST_FAIL_INSTALL" == 1 ]]; then exit 9; fi
if [[ "$1" == install ]]; then
  mkdir -p "$3/node_modules/.bin"
  printf '#!/bin/bash\\nexit 0\\n' > "$3/node_modules/.bin/dsh"
  chmod 755 "$3/node_modules/.bin/dsh"
fi`);
  stub('systemctl', `printf 'systemctl %s\\n' "$*" >> "$TEST_TRACE"`);
  stub('loginctl', `printf 'loginctl %s\\n' "$*" >> "$TEST_TRACE"`);
  stub('curl', `while (( $# )); do
  case "$1" in
    https://*) url="$1"; shift ;;
    -o) output="$2"; shift 2 ;;
    *) shift ;;
  esac
done
cp "$TEST_DOWNLOADS/$(basename -- "$url")" "$output"`);
  // Ensure a previously installed managed runtime cannot bypass the test stubs.
  const script = fs.readFileSync(path.join(HERE, 'deploy.sh'), 'utf8')
    .replace('export PATH="$runtime_dir/node/bin:$runtime_dir/dsh/node_modules/.bin:$HOME/.local/bin:$PATH"', 'export PATH="$TEST_COMMANDS:$PATH"')
    .replaceAll('$HOME', '$TEST_USER_HOME').replaceAll('os.homedir()', 'process.env.TEST_USER_HOME');
  const scriptPath = path.join(directory, 'deploy.sh');
  fs.writeFileSync(scriptPath, script);
  return {
    directory,
    run(extra = {}, mode = 'upgrade') {
      return spawnSync('bash', [scriptPath, mode], { encoding: 'utf8', env: {
        ...process.env, TEST_COMMANDS: commands, TEST_TRACE: trace, TEST_NODE: process.execPath,
        TEST_USER_HOME: directory, TEST_FAIL_INSTALL: '0', TEST_REQUIRE_NODE: '0', ...extra,
      } });
    },
    trace() { return fs.readFileSync(trace, 'utf8').trim().split('\n'); },
  };
}

test('upgrade restarts the user service after dependencies and tests succeed', (t) => {
  const fixture = deploymentFixture(t);
  const result = fixture.run();
  assert.equal(result.status, 0, result.stderr);
  const commands = fixture.trace();
  assert.deepEqual(commands.slice(-5), [
    'npm test', 'setup upgrade', 'systemctl --user daemon-reload',
    'systemctl --user restart dsh-feishu.service', 'systemctl --user is-active dsh-feishu.service',
  ]);
  assert.ok(!commands.some((command) => command.includes('@deepseek-ai/dsh')));
});

test('failed dependency installation stops upgrade before service changes', (t) => {
  const fixture = deploymentFixture(t);
  const result = fixture.run({ TEST_FAIL_INSTALL: '1' });
  assert.equal(result.status, 9);
  assert.ok(!fixture.trace().some((command) => /restart|setup |daemon-reload/.test(command)));
});

test('missing suitable Node bootstraps a checksum-verified x64 runtime into the user directory', (t) => {
  const fixture = deploymentFixture(t);
  const downloads = path.join(fixture.directory, 'downloads');
  const version = 'node-v24.99.0-linux-x64';
  const bin = path.join(downloads, version, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
  const archive = `${version}.tar.xz`;
  execFileSync('tar', ['-cJf', path.join(downloads, archive), '-C', downloads, version]);
  const checksum = createHash('sha256').update(fs.readFileSync(path.join(downloads, archive))).digest('hex');
  fs.writeFileSync(path.join(downloads, 'SHASUMS256.txt'), `${checksum}  ${archive}\n`);
  const result = fixture.run({ TEST_REQUIRE_NODE: '1', TEST_DOWNLOADS: downloads });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /linux-x64.tar.xz: OK/);
  const runtime = path.join(fixture.directory, '.local/share/dsh-feishu');
  assert.equal(fs.realpathSync(path.join(runtime, 'node')), path.join(runtime, version));
});

test('fresh install prepares configuration and Web while retaining user configuration on repeat', (t) => {
  const fixture = deploymentFixture(t);
  const result = fixture.run({}, 'install');
  assert.equal(result.status, 0, result.stderr);
  const configFile = path.join(fixture.directory, '.dsh-feishu/config.json');
  const config = JSON.parse(fs.readFileSync(configFile));
  assert.equal(config.projects.main.cwd, path.join(fixture.directory, 'workspace'));
  assert.equal(fs.statSync(config.projects.main.feishu.appSecretPath).mode & 0o777, 0o600);
  assert.ok(fixture.trace().some((command) => command.includes('@deepseek-ai/dsh@0.2.2-rc.5')));
  assert.ok(fixture.trace().includes('systemctl --user enable --now dsh-web.service'));
  assert.ok(!fixture.trace().includes('systemctl --user enable --now dsh-feishu.service'));
  config.projects.main.feishu.appId = 'user-configured';
  fs.writeFileSync(configFile, JSON.stringify(config));
  const repeated = fixture.run({}, 'install');
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(JSON.parse(fs.readFileSync(configFile)).projects.main.feishu.appId, 'user-configured');
});

test('generated units pass the Ubuntu systemd parser', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-unit-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = serviceFiles({
    mode: 'install', home: os.homedir(), directory: HERE, node: process.execPath,
    dsh: process.execPath, searchPath: '/usr/bin:/bin', configDirectory: directory,
  });
  for (const [file, content] of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const environment = { ...process.env };
  environment.XDG_RUNTIME_DIR = directory;
  delete environment.DBUS_SESSION_BUS_ADDRESS;
  execFileSync('systemd-analyze', ['--user', 'verify', ...files.keys()], { stdio: 'pipe', env: environment });
});
