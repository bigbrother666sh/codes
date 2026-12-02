// Bridge-level smoke for steer: fake Lark SDK + real DSH ACP + steer sidecar.
// Sends a slow task, then a correction mid-run; asserts the correction was
// folded in (no "已排队" card, final text reflects the correction).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DSH_BIN = process.env.DSH_BIN || 'dsh';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-steer-'));
const cardsFile = path.join(tmp, 'cards.jsonl');
const sock = path.join(tmp, 'steer.sock');
// Point the sidecar overlay at a tmp socket for this run.
fs.writeFileSync(path.join(tmp, 'steer.patch.yml'), fs.readFileSync(path.join(HERE, 'steer.patch.yml'), 'utf8').replace(/socketPath: .*/, `socketPath: ${sock}`));
fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
  projects: { t: { cwd: tmp, feishu: { appId: 'cli_test', appSecretPath: path.join(tmp, 'secret') } } },
  dshBin: DSH_BIN, dshArgs: ['--profile', 'acp'], patch: path.join(HERE, 'acp.patch.yml'), steerPatch: path.join(tmp, 'steer.patch.yml'), steerSocket: sock,
  defaultCwd: tmp, statePath: path.join(tmp, 'state.json'),
  webPatch: process.env.WEB_PATCH || path.join(os.homedir(), '.dsh/profiles/web/cordis.patch.yml'),
}));
fs.writeFileSync(path.join(tmp, 'secret'), 'x');

const fakeSdk = `
import fs from 'node:fs';
const OUT = ${JSON.stringify(cardsFile)}; const CTL = ${JSON.stringify(path.join(tmp, 'ctl.jsonl'))};
const write = (o) => fs.appendFileSync(OUT, JSON.stringify(o) + '\\n');
let handlers = {}; let n = 0;
const channel = {
  botIdentity: { openId: 'ou_test' },
  async connect() { write({ t: 'connect' }); let pos = 0;
    setInterval(() => { let s; try { s = fs.readFileSync(CTL, 'utf8'); } catch { return; }
      const lines = s.split('\\n'); if (lines.length <= 1) return; const fresh = lines.slice(0, -1).join('\\n') + '\\n';
      for (const l of fresh.slice(pos).split('\\n')) { if (!l.trim()) continue; const o = JSON.parse(l);
        if (o.t === 'msg') handlers.message?.({ messageId: 'm' + (++n), chatId: 'oc_chat1', chatType: 'p2p', content: o.text, resources: [] }); }
      pos = fresh.length; }, 200); },
  async disconnect() {},
  on(h) { Object.assign(handlers, h); },
  async send(to, input, opts) { const id = 'msg_' + (++n) + '_' + Math.random().toString(36).slice(2, 6); write({ t: 'send', to, input, replyTo: opts?.replyTo, id }); return { messageId: id }; },
  async updateCard(id, card) { write({ t: 'updateCard', id, card }); },
};
export const createLarkChannel = () => channel;
export class DefaultCache {}
export const Domain = { Feishu: 'feishu' };
export const AppType = { SelfBuild: 0 };
export const LoggerLevel = { warn: 2 };
`;
const modDir = path.join(tmp, 'node_modules', '@larksuiteoapi', 'node-sdk');
fs.mkdirSync(modDir, { recursive: true });
fs.writeFileSync(path.join(modDir, 'package.json'), JSON.stringify({ name: '@larksuiteoapi/node-sdk', type: 'module', exports: './index.js' }));
fs.writeFileSync(path.join(modDir, 'index.js'), fakeSdk);
fs.copyFileSync(path.join(HERE, 'feishu-dsh-bridge.mjs'), path.join(tmp, 'bridge.mjs'));
for (const file of ['conversations.mjs', 'notices.mjs', 'steer-plugin/index.js', 'steer-plugin/package.json']) {
  fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
  fs.copyFileSync(path.join(HERE, file), path.join(tmp, file));
}
fs.writeFileSync(path.join(tmp, 'ctl.jsonl'), '');
const credentials = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), '.credentials.yaml');
fs.mkdirSync(path.join(tmp, 'dsh-home'), { recursive: true });
if (fs.existsSync(credentials)) fs.copyFileSync(credentials, path.join(tmp, 'dsh-home/.credentials.yaml'));

const env = { ...process.env, FEISHU_DSH_CONFIG: path.join(tmp, 'config.json'), FEISHU_DSH_LOG_DIR: path.join(tmp, 'logs'), DSH_HOME: path.join(tmp, 'dsh-home') };
const bridge = spawn(process.execPath, [path.join(tmp, 'bridge.mjs')], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
bridge.stderr.on('data', (d) => { for (const l of String(d).trim().split('\n')) if (l && !/\[dsh\]/.test(l)) console.log('   [bridge]', l.replace(/^\[[^\]]+\] /, '').slice(0, 200)); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctl = (o) => fs.appendFileSync(path.join(tmp, 'ctl.jsonl'), JSON.stringify(o) + '\n');
const cards = () => fs.existsSync(cardsFile) ? fs.readFileSync(cardsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const cardOf = (o) => o.input?.card ?? o.card;
const md = (o) => String(cardOf(o)?.body?.elements?.[0]?.content ?? '');
const buttons = (o) => (cardOf(o)?.body?.elements ?? []).filter((e) => e.tag === 'action').flatMap((e) => e.actions ?? []).length;
const fail = (m) => { console.log('   ✗ FAIL:', m); bridge.kill('SIGKILL'); process.exit(1); };

await sleep(1500);
console.log('\n=== steer: correction folded into running turn ===');
ctl({ t: 'msg', text: '请依次运行三个 bash 命令，每个 sleep 8：echo step1; sleep 8 → echo step2; sleep 8 → echo step3; sleep 8。全部完成后汇报"三步完成"。' });
// wait until the first progress card appears (turn is open, sessionId known)
let t0 = Date.now(); while (Date.now() - t0 < 60000 && !cards().some((o) => o.t === 'updateCard' && /工具调用/.test(md(o)))) await sleep(300);
await sleep(4000);
ctl({ t: 'msg', text: '【纠正】不要再执行剩余 sleep 步骤，直接汇报"已按纠正提前结束"。' });
// wait for the final (button-less) card
t0 = Date.now(); let final;
while (Date.now() - t0 < 150000 && !final) { final = cards().find((o) => o.t === 'updateCard' && buttons(o) === 0 && !/已停止/.test(md(o))); await sleep(400); }
if (!final) fail('no final card');
const all = cards();
console.log('   final:', JSON.stringify(md(final).slice(0, 180)));
console.log('   steer progress card:', JSON.stringify((all.find((o) => /已并入/.test(md(o)))?.card?.body?.elements?.[0]?.content ?? '(none)').slice(0, 120)));
if (all.some((o) => /已排队/.test(md(o)))) fail('message was queued instead of steered');
if (!/提前结束/.test(md(final))) fail('final text does not reflect the correction');
console.log('   ✓ folded into the running turn, no queue card');
bridge.kill('SIGTERM'); await sleep(1500);
console.log('\n[smoke-steer] PASSED · tmp =', tmp);
process.exit(0);
