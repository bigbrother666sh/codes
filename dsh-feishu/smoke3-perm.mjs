// Focused smoke: permission card → approve → tool runs → final text,
// then the reject path. Asserts on raw card JSON (no heuristics).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DSH_BIN = process.env.DSH_BIN || 'dsh';
const TARGET = path.join(HERE, '.smoke-perm-target', 'approved.txt'); // outside the smoke cwd → needs approval
fs.rmSync(path.dirname(TARGET), { recursive: true, force: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-smoke3-'));
const cardsFile = path.join(tmp, 'cards.jsonl');
const patch = path.join(tmp, 'ask.patch.yml');
fs.writeFileSync(patch, fs.readFileSync(path.join(HERE, 'acp.patch.yml'), 'utf8').replaceAll('approval: never', 'approval: ask').replaceAll('policy: never', 'policy: ask'));
fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
  projects: { t: { cwd: tmp, feishu: { appId: 'cli_test', appSecretPath: path.join(tmp, 'secret') } } },
  defaultCwd: tmp, dshBin: DSH_BIN, dshArgs: ['--profile', 'acp'], patch,
  steerPatch: path.join(HERE, 'steer.patch.yml'), steerSocket: path.join(tmp, 'steer.sock'),
  webPatch: process.env.WEB_PATCH || path.join(os.homedir(), '.dsh/profiles/web/cordis.patch.yml'),
  statePath: path.join(tmp, 'state.json'),
}));
fs.writeFileSync(path.join(tmp, 'secret'), 'x');

const fakeSdk = `
import fs from 'node:fs';
import os from 'node:os';
const OUT = ${JSON.stringify(cardsFile)}; const CTL = ${JSON.stringify(path.join(tmp, 'ctl.jsonl'))};
const write = (o) => fs.appendFileSync(OUT, JSON.stringify(o) + '\\n');
let handlers = {}; let n = 0;
const channel = {
  botIdentity: { openId: 'ou_test' },
  async connect() { write({ t: 'connect' }); let pos = 0;
    setInterval(() => { let s; try { s = fs.readFileSync(CTL, 'utf8'); } catch { return; }
      const lines = s.split('\\n'); if (lines.length <= 1) return; const fresh = lines.slice(0, -1).join('\\n') + '\\n';
      for (const l of fresh.slice(pos).split('\\n')) { if (!l.trim()) continue; const o = JSON.parse(l);
        if (o.t === 'msg') handlers.message?.({ messageId: 'm' + (++n), chatId: 'oc_chat1', chatType: 'p2p', content: o.text, resources: [] });
        if (o.t === 'action') handlers.cardAction?.({ messageId: o.messageId, chatId: 'oc_chat1', action: { value: o.value } }); }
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
bridge.stderr.on('data', (d) => { for (const l of String(d).trim().split('\n')) if (l && !/\[dsh\]|\[acp\] (spawn|initialized)/.test(l)) console.log('   [bridge]', l.replace(/^\[[^\]]+\] /, '').slice(0, 220)); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ctl = (o) => fs.appendFileSync(path.join(tmp, 'ctl.jsonl'), JSON.stringify(o) + '\n');
const cards = () => fs.existsSync(cardsFile) ? fs.readFileSync(cardsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const cardOf = (o) => o.input?.card ?? o.card;
const md = (o) => String(cardOf(o)?.body?.elements?.[0]?.content ?? '');
const buttons = (o) => (cardOf(o)?.body?.elements ?? []).filter((e) => e.tag === 'action').flatMap((e) => e.actions ?? []);
const fail = (m) => { console.log('   ✗ FAIL:', m); bridge.kill('SIGKILL'); process.exit(1); };
// waitFor scans only cards at index >= minIndex (objects are re-parsed each
// poll, so identity comparisons against earlier objects never match).
const waitFor = async (pred, ms, what, minIndex = 0) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const c = cards(); for (let i = minIndex; i < c.length; i++) if (pred(c[i], i)) return c[i]; await sleep(300); } fail(`timeout waiting for ${what}`); };

await sleep(1500);
console.log('\n=== permission flow (approve) ===');
ctl({ t: 'msg', text: `运行 bash: mkdir -p ${path.dirname(TARGET)} && echo approved > ${TARGET} && echo done` });

// 1) permission card appears, names the tool, shows the command
const perm = await waitFor((o) => o.t === 'send' && buttons(o).some((b) => b.value?.action === 'perm'), 60000, 'permission card');
const permText = md(perm);
console.log('   perm card:', JSON.stringify(permText.slice(0, 160)));
if (!/bash/.test(permText)) fail('permission card does not name the tool (expected "bash")');
if (!/approved\.txt/.test(permText)) fail('permission card does not show the command');
const allow = buttons(perm).find((b) => b.value?.opt === 'allow-once');
if (!allow) fail('no allow-once button');

// 2) approve → card flips to 已允许, tool runs, final text arrives
ctl({ t: 'action', messageId: perm.id, value: allow.value });
const permIdx = cards().findIndex((o) => o.id === perm.id);
const ack = await waitFor((o) => o.t === 'updateCard' && o.id === perm.id && /已允许/.test(md(o)), 20000, 'approval ack', permIdx);
console.log('   ack:', md(ack));
// final = any button-less updateCard after the ack, on a different message
const ackIdx = cards().findIndex((o) => o.id === perm.id && o.t === 'updateCard');
const final = await waitFor((o) => o.t === 'updateCard' && o.id !== perm.id && buttons(o).length === 0, 90000, 'final card', ackIdx + 1);
console.log('   final:', JSON.stringify(md(final).slice(0, 200)));

// side effect is the real assertion; the final card just has to arrive
if (!fs.existsSync(TARGET)) fail(`target file was not created: ${TARGET}`);
console.log('   file created:', fs.readFileSync(TARGET, 'utf8').trim());

console.log('\n=== permission flow (reject) ===');
fs.rmSync(TARGET, { force: true });
const mark = cards().length;
ctl({ t: 'msg', text: `运行 bash: echo rejected > ${TARGET} && echo done` });
const perm2 = await waitFor((o) => o.t === 'send' && buttons(o).some((b) => b.value?.action === 'perm'), 60000, 'second permission card', mark);
const reject = buttons(perm2).find((b) => b.value?.opt === 'reject-once');
ctl({ t: 'action', messageId: perm2.id, value: reject.value });
const perm2Idx = cards().findIndex((o) => o.id === perm2.id);
await waitFor((o) => o.t === 'updateCard' && o.id === perm2.id && /已拒绝/.test(md(o)), 20000, 'reject ack', perm2Idx);
const ack2Idx = cards().findIndex((o) => o.id === perm2.id && o.t === 'updateCard');
const final2 = await waitFor((o) => o.t === 'updateCard' && o.id !== perm2.id && buttons(o).length === 0, 90000, 'final card after reject', ack2Idx + 1);
console.log('   final after reject:', JSON.stringify(md(final2).slice(0, 200)));
if (fs.existsSync(TARGET)) fail('file was created despite rejection');
console.log('   file not created: OK');

bridge.kill('SIGTERM');
await sleep(1500);
console.log('\n[smoke3] ALL PASSED · tmp =', tmp);
process.exit(0);
