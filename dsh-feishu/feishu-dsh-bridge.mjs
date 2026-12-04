/**
 * Feishu ⇄ DeepSeek Harness bridge
 *
 * Drives one DSH process (`--profile web`) over stdio JSON-RPC (ACP v1)
 * and exposes it to a Feishu bot via the Lark long-connection. The same dsh
 * process also serves the Web UI, so the official `web` profile is the only
 * DSH composition; the bridge is its only ACP client.
 *
 *   Feishu ──ws── LarkChannel ──┐
 *                               ├─ bridge (this file)
 *   dsh --profile web ─────stdio┘   Web UI + every Feishu chat in one process
 *
 * Commands (in chat): /new /stop /status /model /cwd /help /sessions
 * Config: ~/.dsh-feishu/config.json  (see config.example.json)
 * State:  ~/.dsh-feishu/state.json   (chat → sessionId map)
 */

import * as Lark from '@larksuiteoapi/node-sdk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  indexBotProjects, conversationKey, isBotMentioned, isOwnMessage,
  groupMessageRecord, buildGroupPrompt, GroupMessageBuffer,
} from './conversations.mjs';
import { BridgeNoticeRegistry } from './notices.mjs';

// ─── logging ─────────────────────────────────────────────────────
const LOG_DIR = process.env.FEISHU_DSH_LOG_DIR || path.join(os.homedir(), '.dsh-feishu', 'logs');
const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
let logSink = null;
try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const file = path.join(LOG_DIR, 'bridge.log');
  logSink = (s) => { try { fs.appendFileSync(file, s); } catch {} };
} catch {}
const log = (...a) => { const s = `[${ts()}] ${a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')}\n`; process.stderr.write(s); logSink?.(s); };
const die = (...a) => { log('[FATAL]', ...a); process.exit(1); };

// ─── config (codes/bridge style: one bot per project) ────────────
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.FEISHU_DSH_CONFIG || path.join(os.homedir(), '.dsh-feishu', 'config.json');
const DEFAULTS = {
  dshBin: process.env.DSH_BIN || 'dsh',
  dshArgs: ['--profile', 'web'],
  // Managed overlay under the single official `web` profile. It carries the
  // Web host config, unattended permission policy, ACP default-model route,
  // OSBI MCP client and the steer sidecar. The deploy script generates it.
  patch: path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    'profiles', 'web', 'dsh-feishu.patch.yml'),
  steerSocket: path.join(os.homedir(), '.dsh-feishu', 'steer.sock'),
  defaultCwd: os.homedir(),
  allowedChats: [],        // empty = accept all DMs + all group mentions
  groupRequireMention: true,
  disabledGroupChats: [],
  requestTimeoutMs: 30000,
};
const untildify = (p) => String(p).replace(/^~(?=$|\/)/, os.homedir());
function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) die(`config not found: ${CONFIG_PATH} (see config.example.json)`);
  let raw; try { raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { die(`config parse error: ${e.message}`); }
  const cfg = { ...DEFAULTS, ...raw };
  const projects = structuredClone(raw.projects || {});
  if (!Object.keys(projects).length) die('config.projects is empty');
  for (const [alias, p] of Object.entries(projects)) {
    if (!p.feishu?.appId) die(`projects.${alias}.feishu.appId missing`);
    if (!p.feishu?.appSecretPath) die(`projects.${alias}.feishu.appSecretPath missing`);
    p.alias = alias;
    p.feishu.appSecretPath = untildify(p.feishu.appSecretPath);
    p.cwd = untildify(p.cwd || cfg.defaultCwd);
    if (!fs.existsSync(p.cwd)) die(`projects.${alias}.cwd not found: ${p.cwd}`);
    if (!fs.existsSync(p.feishu.appSecretPath)) die(`projects.${alias} secret file not found: ${p.feishu.appSecretPath}`);
  }
  cfg.projects = projects;
  indexBotProjects(projects);
  cfg.defaultCwd = untildify(cfg.defaultCwd);
  cfg.statePath = untildify(cfg.statePath || path.join(path.dirname(CONFIG_PATH), 'state.json'));
  cfg.groupMessagesPath = untildify(cfg.groupMessagesPath || path.join(path.dirname(CONFIG_PATH), 'group-messages.json'));
  cfg.noticesPath = untildify(cfg.noticesPath || path.join(path.dirname(CONFIG_PATH), 'notices.json'));
  if (!Number.isFinite(cfg.requestTimeoutMs) || cfg.requestTimeoutMs <= 0) die('requestTimeoutMs must be positive');
  for (const k of ['dshBin', 'patch', 'steerSocket']) cfg[k] = untildify(cfg[k]);
  return cfg;
}
const cfg = loadConfig();

// The ACP row resolves the same agent-default-model the Web UI edits, so a
// freshly created Feishu session follows the profile's configured route.
const DEFAULT_MODEL_LABEL = 'DSH 默认模型（创建会话时确定）';

// ─── persistent chat → session map ───────────────────────────────
const STATE = { data: {}, load() { try { this.data = JSON.parse(fs.readFileSync(cfg.statePath, 'utf8')); } catch { this.data = {}; } },
  save() { try { fs.mkdirSync(path.dirname(cfg.statePath), { recursive: true }); fs.writeFileSync(cfg.statePath + '.tmp', JSON.stringify(this.data, null, 2)); fs.renameSync(cfg.statePath + '.tmp', cfg.statePath); } catch (e) { log('[state] save failed', e.message); } } };
STATE.load();
const sessionOf = (chatId) => STATE.data[chatId]?.sessionId || null;
const bindSession = (chatId, sessionId, cwd) => { STATE.data[chatId] = { ...(STATE.data[chatId] || {}), sessionId, cwd, at: new Date().toISOString() }; STATE.save(); };
const unbind = (chatId) => { delete STATE.data[chatId]; STATE.save(); };
const groupMessages = new GroupMessageBuffer(cfg.groupMessagesPath);
const notices = new BridgeNoticeRegistry(cfg.noticesPath);
groupMessages.prune((record) => notices.has(record.messageId));
function groupAllowed(project, chatId) {
  return project.feishu.allowGroupChats !== false && !cfg.disabledGroupChats.includes(chatId);
}
for (const [key, saved] of Object.entries(STATE.data)) {
  const project = cfg.projects[saved.project];
  if (project && saved.chatType === 'group' && !groupAllowed(project, saved.chatId)) {
    delete STATE.data[key];
    groupMessages.clear(key);
  }
}
STATE.save();

// ─── ACP client (one child process, shared by all chats) ─────────
class Acp {
  constructor() {
    this.p = null;
    this.buf = '';
    this.pending = new Map();
    this.nextId = 0;
    this.handlers = {};
    this.ready = null;
  }
  on(h) { this.handlers = { ...this.handlers, ...h }; }
  async start() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const args = [...cfg.dshArgs, '--patch', cfg.patch];
      const nodeScript = /\.[cm]?js$/.test(cfg.dshBin);
      log('[acp] spawn', cfg.dshBin, args.join(' '), '· model resolved by DSH');
      const child = spawn(nodeScript ? process.execPath : cfg.dshBin, nodeScript ? [cfg.dshBin, ...args] : args, {
        cwd: cfg.defaultCwd, stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          DSH_FEISHU_STEER_PLUGIN: path.join(HERE, 'steer-plugin', 'index.js'),
          DSH_FEISHU_STEER_SOCKET: cfg.steerSocket,
        },
      });
      this.p = child;
      this.buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => { if (this.p === child) this._onData(d); });
      child.stderr.on('data', (d) => { for (const l of String(d).trim().split('\n').filter(Boolean)) log('[dsh]', l.slice(0, 300)); });
      const exited = (error) => {
        if (this.p !== child) return;
        this.p = null;
        this.ready = null;
        this._failAll(error);
        this.handlers.onExit?.();
      };
      child.on('error', exited);
      child.stdin.on('error', (error) => { this._failAll(error); child.kill('SIGTERM'); });
      child.on('exit', (code, sig) => {
        log('[acp] exited', code, sig);
        exited(new Error(`dsh exited (${sig || code})`));
      });
      const r = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
      log('[acp] initialized', JSON.stringify(r.agentInfo));
      return r;
    })();
    const ready = this.ready;
    try { return await ready; }
    catch (error) { if (this.ready === ready) await this.stop(); throw error; }
  }
  async stop() {
    const child = this.p;
    if (!child) { this.ready = null; return; }
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
  }
  _onData(d) {
    this.buf += d; let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1);
      if (!line.trim()) continue;
      // The Web app prints its authenticated URL once at startup. Keep it in
      // the bridge log (journal) instead of dropping it with other non-JSON
      // lines: it is the only way to reach the Web UI after a token rotation.
      if (line.startsWith('dsh web: ')) { log('[web]', line.slice('dsh web: '.length).trim()); continue; }
      let m; try { m = JSON.parse(line); } catch { continue; }
      // Handlers are isolated: a throwing handler must not kill the ACP reader.
      const safe = (fn) => { try { fn(); } catch (e) { log('[acp] handler error', e.stack || e.message); } };
      if (m.id !== undefined && this.pending.has(m.id)) { const h = this.pending.get(m.id); this.pending.delete(m.id); safe(() => m.error ? h.rej(new Error(`${m.error.message} ${JSON.stringify(m.error.data ?? '')}`)) : h.res(m.result)); continue; }
      if (m.method === 'session/update') safe(() => this.handlers.onUpdate?.(m.params.sessionId, m.params.update));
      // `reply(outcome)` takes the ACP RequestPermissionResponse outcome object,
      // e.g. { outcome: 'selected', optionId: 'allow-once' } or { outcome: 'cancelled' }.
      else if (m.method === 'session/request_permission') {
        try {
          if (this.handlers.onPermission) this.handlers.onPermission(m.params, (outcome) => this._reply(m.id, { outcome }));
          else this._reply(m.id, { outcome: { outcome: 'cancelled' } });
        } catch (error) {
          log('[acp] permission handler error', error.message);
          this._reply(m.id, { outcome: { outcome: 'cancelled' } });
        }
      } else if (m.method && m.id !== undefined) {
        this.p?.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Unsupported method: ${m.method}` } }) + '\n');
      }
    }
  }
  _reply(id, result) { this.p?.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
  // A JSON-RPC notification (no id, no response expected).
  notify(method, params) { if (this.p?.stdin.writable) this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); }
  request(method, params, timeoutMs = cfg.requestTimeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.p?.stdin.writable) return reject(new Error('dsh not running'));
      const id = `feishu-${++this.nextId}`;
      const finish = (callback, value) => {
        clearTimeout(timer);
        this.pending.delete(id);
        callback(value);
      };
      const timer = timeoutMs > 0
        ? setTimeout(() => finish(reject, new Error(`${method} timed out`)), timeoutMs) : null;
      this.pending.set(id, {
        method, sessionId: params?.sessionId,
        res: (value) => finish(resolve, value), rej: (error) => finish(reject, error),
      });
      this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', (error) => {
        if (error) finish(reject, error);
      });
    });
  }
  _failAll(err) { for (const [, h] of this.pending) h.rej(err); this.pending.clear(); }
  rejectPrompt(sessionId, error) {
    for (const pending of this.pending.values()) {
      if (pending.method === 'session/prompt' && pending.sessionId === sessionId) pending.rej(error);
    }
  }
}

// Resolved lazily: channels are created in main, after these handlers.
function channelFor(chatId) { return channels.get(STATE.data[chatId]?.project) || null; }

// ─── session registry ────────────────────────────────────────────
class Sessions {
  constructor(acp) { this.acp = acp; this.map = new Map(); this.opening = new Map(); }
  get(chatId) { return this.map.get(chatId) || null; }
  async open(chatId, cwd = cfg.defaultCwd) {
    if (this.opening.has(chatId)) return this.opening.get(chatId);
    const opening = this._open(chatId, cwd);
    this.opening.set(chatId, opening);
    try { return await opening; }
    finally { if (this.opening.get(chatId) === opening) this.opening.delete(chatId); }
  }
  async _open(chatId, cwd) {
    await this.acp.start();
    // 1) live in this ACP process already
    if (this.map.get(chatId)) return this.map.get(chatId);
    // 2) persisted by a previous bridge run → resume
    const saved = STATE.data[chatId];
    if (saved?.sessionId) {
      // resume validates cwd against the persisted session's origin workspace,
      // so replay the cwd this bridge bound the session to.
      try { const r = await this.acp.request('session/resume', { sessionId: saved.sessionId, cwd: saved.cwd || cwd, mcpServers: [] }); this.map.set(chatId, { id: saved.sessionId, cwd: saved.cwd || cwd, busy: false, configOptions: r.configOptions }); return this.map.get(chatId); }
      catch (e) {
        log('[acp] resume failed, creating new', e.message);
        delete saved.sessionId;
        STATE.save();
      }
    }
    // 3) fresh session
    const s = await this.acp.request('session/new', { cwd, mcpServers: [] });
    bindSession(chatId, s.sessionId, cwd);
    this.map.set(chatId, { id: s.sessionId, cwd, busy: false, configOptions: s.configOptions });
    return this.map.get(chatId);
  }
  // `keepBinding` preserves the chat's project/cwd binding (used by /new and
  // /cwd, which start a fresh session in the same project).
  async reset(chatId, keepBinding = false) {
    await this.opening.get(chatId)?.catch(() => {});
    const s = this.map.get(chatId);
    if (s) { try { await this.acp.request('session/close', { sessionId: s.id }, 5000); } catch {} this.map.delete(chatId); }
    if (keepBinding) { if (STATE.data[chatId]) { delete STATE.data[chatId].sessionId; delete STATE.data[chatId].at; STATE.save(); } }
    else unbind(chatId);
  }
  async cancel(chatId) {
    const s = this.map.get(chatId); if (!sessions.has(chatId) || !s) return false;
    this.acp.notify('session/cancel', { sessionId: s.id }); return true;
  }
  async setModel(chatId, value) {
    const s = await this.open(chatId, projectCwd(chatId));
    const result = await this.acp.request('session/set_config_option', { sessionId: s.id, configId: 'model', value });
    s.configOptions = result.configOptions || s.configOptions;
  }
}

// ─── Feishu helpers ──────────────────────────────────────────────
const mdCard = (content, extra = []) => ({ schema: '2.0', config: { wide_screen_mode: true }, body: { elements: [{ tag: 'markdown', content }, ...extra] } });
// Card JSON 2.0 has no `action` container: buttons are direct body elements and
// callbacks must be declared under `behaviors`. Keeping a legacy `value` too
// costs nothing and preserves the old fake-SDK/sidecar test shape.
const btn = (text, value, type = 'default') => ({
  tag: 'button',
  text: { tag: 'plain_text', content: text },
  type,
  value,
  behaviors: [{ type: 'callback', value }],
});
// `content` is markdown text, or a ready card object (has `schema`) which is sent as-is.
// The result carries `cardSent`: false means the text fallback was used, so the
// returned message id belongs to a text message and must never be card-updated
// (Feishu answers 230001 "This message is NOT a card").
async function send(channel, chatId, content, replyTo, extra, notice = true, forceText = false) {
  const card = typeof content === 'object' && content?.schema ? content : mdCard(content, extra);
  const text = String(card.body?.elements?.[0]?.content ?? '');
  const plain = text.replace(/```[a-z]*\n?/g, '').replace(/[*#>|]/g, '');
  const sendText = () => channel.send(chatId, { text: plain }, replyTo ? { replyTo } : undefined);
  const deliver = async () => {
    if (forceText) {
      const result = await sendText();
      return { ...result, cardSent: false };
    }
    try {
      const result = await channel.send(chatId, { card }, replyTo ? { replyTo } : undefined);
      return { ...result, cardSent: true };
    } catch (error) {
      log('[feishu] card send failed, plain text fallback', error.message);
      const result = await sendText();
      return { ...result, cardSent: false };
    }
  };
  // Register both the card content and its plain fallback so another bot can
  // recognise either delivery as a bridge notice. Returning cardSent lets the
  // caller avoid card-updating a text-fallback message.
  const result = await (notice ? notices.send(chatId, [text, plain], deliver) : deliver());
  return result;
}
const isNotCardError = (error) => Number(error?.code ?? error?.response?.data?.code ?? error?.response?.code) === 230001
  || /230001|NOT a card/i.test(String(error?.message ?? error));
// Update only when the target is known to be a card. A 230001 means a prior
// fallback made it text; callers downgrade to a fresh text delivery instead.
async function updateCardSafely(channel, messageId, card, label) {
  try { await channel.updateCard(messageId, card); return true; }
  catch (error) {
    if (isNotCardError(error)) log(`[${label}] target is not a card (230001), downgrade to text`, messageId);
    else log(`[${label}] card update failed`, error.message);
    return false;
  }
}
const trunc = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
function replyChunks(text) {
  const chunks = [];
  let chunk = '';
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes + size > 24000) { chunks.push(chunk); chunk = ''; bytes = 0; }
    chunk += character;
    bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

// Permission card: tool name + raw args, two buttons.
function permissionCard(p) {
  const detail = typeof p.toolCall?.rawInput === 'object' ? JSON.stringify(p.toolCall.rawInput, null, 1) : String(p.toolCall?.rawInput ?? '');
  return mdCard(`**🔒 需要审批**\n工具: \`${p.toolCall?.title ?? '?'}\`\n\`\`\`\n${trunc(detail, 1500)}\n\`\`\``,
    (p.options || []).map((option) =>
      btn(option.name || option.optionId, { action: 'perm', id: p.sessionId, opt: option.optionId },
        option.kind?.startsWith('reject') ? 'danger' : 'default')));
}
// Progress card with a stop button. chatId travels in the button value
// because card actions do not carry the chat reliably in all SDK versions.
const progressCard = (chatId, text) => mdCard(text, [btn('⏹ 停止', { action: 'stop', chat: chatId }, 'danger')]);

// ─── bridge wiring ────────────────────────────────────────────────
const acp = new Acp();
const channels = new Map(); // alias → LarkChannel, filled in main
// ACP permission outcomes (RequestPermissionResponse.outcome).
const CANCELLED = { outcome: 'cancelled' };
const sessions = new Map(); // chatId → { currentCard, toolCount, startedAt, pendingPerm }
const queue = new Map();    // conversation key → ordered pending requests
const runtimes = new Map();
let shuttingDown = false;
function runtimeFor(key) {
  if (!runtimes.has(key)) runtimes.set(key, { generation: 0, current: null, steerLock: Promise.resolve(), controlLock: Promise.resolve(), controls: 0 });
  return runtimes.get(key);
}
function keyForSession(sessionId) {
  return Object.keys(STATE.data).find((key) => STATE.data[key].sessionId === sessionId);
}

acp.on({
  onUpdate(sessionId, u) {
    const key = keyForSession(sessionId);
    const live = sess.get(key);
    if (u.sessionUpdate === 'config_option_update' && live) live.configOptions = u.configOptions;
    const st = sessions.get(key); if (!st) return;
    st.submitted = true;
    if (u.sessionUpdate === 'tool_call') {
      if (!st.tools.has(u.toolCallId)) st.toolCount++;
      st.lastTool = u.title;
      st.tools.set(u.toolCallId, { title: u.title, rawInput: u.rawInput });
      st.text = '';
      st.lastMessageId = null;
    }
    else if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      if (u.messageId && u.messageId !== st.lastMessageId) st.text = '';
      st.lastMessageId = u.messageId || null;
      st.text += u.content.text;
    }
    else if (u.sessionUpdate === 'agent_thought_chunk') { st.thinking = true; }
  },
  onPermission(p, reply) {
    const key = keyForSession(p.sessionId);
    const st = sessions.get(key); if (!st || st.cancelled) return reply(CANCELLED);
    const chatId = STATE.data[key].chatId;
    // request_permission carries only toolCallId; enrich from the earlier tool_call update.
    const known = st.tools.get(p.toolCall?.toolCallId);
    const info = { ...p.toolCall, title: p.toolCall?.title || known?.title, rawInput: known?.rawInput };
    st.pendingPerm?.reply(CANCELLED);
    st.pendingPerm = { reply, at: Date.now(), options: p.options || [] };
    const channel = channelFor(key);
    if (!channel) { st.pendingPerm = null; reply(CANCELLED); return; }
    send(channel, chatId, permissionCard({ ...p, toolCall: info }), st.messageId).then((r) => { if (r?.cardSent) st.permMsgId = r.messageId; }).catch((e) => {
      log('[perm] send failed', e.message);
      if (st.pendingPerm?.reply === reply) { st.pendingPerm = null; reply(CANCELLED); }
    });
    // Safety: auto-reject after 10 min so the agent never hangs forever.
    setTimeout(() => { if (st.pendingPerm?.reply === reply) { st.pendingPerm = null; reply(CANCELLED); send(channel, chatId, '⏱ 审批超时，已自动拒绝。', st.messageId).catch(() => {}); } }, 10 * 60_000).unref?.();
  },
  onExit() { sess.map.clear(); },
});


// ─── chat → project routing ──────────────────────────────────────
// Each project has its own bot; a chat is served by the project whose bot
// received the message. The binding persists so restarts keep routing.
function projOf(chatId) { return cfg.projects[STATE.data[chatId]?.project] || null; }
const projectCwd = (chatId) => STATE.data[chatId]?.cwd || projOf(chatId)?.cwd || cfg.defaultCwd;

async function runTurn(entry, st) {
  const { key, channel, chatId, text, messageId } = entry;
  const runtime = runtimeFor(key);
  const s = await sess.open(key, projectCwd(key));
  if (st.cancelled || entry.generation !== runtime.generation) return;
  st.sessionId = s.id;
  sessions.set(key, st);
  try {
    const first = await send(channel, chatId, progressCard(key, '💭 正在思考…'), messageId);
    // A text fallback has no card to update later; remember that and send the
    // final answer as text too instead of provoking another 230001.
    st.cardMsgId = first?.cardSent ? first.messageId : null;
    if (!st.cardMsgId) st.cardBroken = true;
  } catch (error) {
    log('[progress] send failed', error.message);
  }
  if (st.cancelled || entry.generation !== runtime.generation) return;
  let edits = 0;
  let lastKey = '';
  let lastEdit = Date.now();
  const timer = setInterval(() => {
    const progress = `${st.toolCount}:${st.lastTool}:${st.steered}`;
    if (!st.cardMsgId || st.cardBroken || edits >= 16 || (progress === lastKey && Date.now() - lastEdit < 120000)) return;
    lastKey = progress;
    lastEdit = Date.now();
    edits++;
    const seconds = Math.round((Date.now() - st.startedAt) / 1000);
    const detail = `🔧 ${trunc(st.lastTool || '处理中', 40)} · ${seconds}s · 工具调用 ${st.toolCount} 次${st.steered ? ` · 已并入 ${st.steered} 条新消息` : ''}`;
    void updateCardSafely(channel, st.cardMsgId, progressCard(key, detail), 'progress').then((ok) => {
      if (!ok) { st.cardMsgId = null; st.cardBroken = true; }
    });
  }, 1500);
  try {
    // The long-lived prompt owns the reply. The sidecar only appends while it runs.
    st.promptStarted = true;
    const prompt = acp.request('session/prompt', { sessionId: s.id, prompt: [{ type: 'text', text }] }, 0);
    const completed = prompt.finally(() => { st.promptStarted = false; });
    // Input received during session/card setup gets the same chance to join.
    void appendPending(key).catch((error) => log('[steer]', error.message));
    const result = await completed;
    st.submitted = true;
    await runtime.steerLock;
    if (entry.generation !== runtime.generation) return result;
    const final = st.text.trim() || (result.stopReason === 'cancelled' ? '⚡ 已停止' : '✅ 已执行（无文本输出）');
    const chunks = replyChunks(final);
    const first = mdCard(chunks[0]);
    let updated = false;
    if (st.cardMsgId && !st.cardBroken) {
      // Once it contains an AI answer, other bots may retain it as background.
      notices.forget(st.cardMsgId);
      updated = await updateCardSafely(channel, st.cardMsgId, first, 'final');
      if (!updated) {
        notices.remember(st.cardMsgId);
        st.cardMsgId = null;
        st.cardBroken = true;
      }
    }
    if (!updated) await send(channel, chatId, first, messageId, undefined, false, st.cardBroken);
    for (const chunk of chunks.slice(1)) {
      await send(channel, chatId, chunk, messageId, undefined, false, st.cardBroken);
    }
    return result;
  } catch (error) {
    if (st.cardMsgId && !st.cardBroken && entry.generation === runtime.generation) {
      if (await updateCardSafely(channel, st.cardMsgId, mdCard(`（系统出错）${trunc(error.message, 500)}`), 'error')) {
        st.errorDelivered = true;
      } else {
        st.cardMsgId = null;
        st.cardBroken = true;
      }
    }
    throw error;
  } finally {
    clearInterval(timer);
    clearTimeout(st.cancelTimer);
    st.promptStarted = false;
    st.pendingPerm?.reply(CANCELLED);
    st.pendingPerm = null;
    sessions.delete(key);
  }
}

const HELP = `**DSH 飞书桥接**
/new /reset /clear — 新建会话并清空待处理消息
/stop /interrupt — 停止当前任务
/status — 当前会话状态
/model [名称] — 查看或切换模型
/cwd [路径] — 查看或切换工作目录（切换时新建会话）
/sessions — 列出可恢复的会话
/help — 本帮助
处理期间的新消息默认并入当前回复，无法并入时按接收顺序排队。
群聊普通消息需 @机器人，其他消息作为背景积累，管理命令可直接发送。`;

const COMMANDS = new Set(['/new', '/reset', '/clear', '/stop', '/interrupt', '/status', '/model', '/cwd', '/sessions', '/help', '/?']);
async function handleCommand(entry) {
  const { key, channel, chatId, text, messageId } = entry;
  const [command, ...rest] = text.split(/\s+/);
  const arg = rest.join(' ');
  const reply = (content) => send(channel, chatId, content, messageId);
  switch (command.toLowerCase()) {
    case '/help': case '/?': return reply(HELP);
    case '/status': {
      const runtime = runtimeFor(key);
      const st = runtime.current;
      const model = sess.get(key)?.configOptions?.find((option) => option.id === 'model')?.currentValue;
      return reply(`**状态**\n项目: \`${STATE.data[key].project}\`\n会话: \`${sessionOf(key) || '(未创建)'}\`\n工作目录: \`${projectCwd(key)}\`\n模型: \`${model || DEFAULT_MODEL_LABEL}\`\n${st ? `▶ 运行中 · 工具调用 ${st.toolCount} 次 · 已并入 ${st.steered} 条消息` : '⏸ 空闲'}\n排队请求: ${queue.get(key)?.length || 0} · 群背景: ${groupMessages.count(key)}`);
    }
    case '/new': case '/reset': case '/clear':
      await resetConversation(key, projectCwd(key), entry.resetPrepared);
      return reply('✅ 已新建会话，待处理消息和群聊背景已清空。');
    case '/stop': case '/interrupt': {
      const stopped = await cancelIfBusy(key);
      return reply(stopped ? '⏹ 已发送停止信号' : '（当前没有运行中的任务）');
    }
    case '/model': {
      if (arg && runtimeFor(key).current) return reply('正在处理消息，请等待完成或 /stop 后切换模型。');
      const s = await sess.open(key, projectCwd(key));
      const opt = s.configOptions?.find((option) => option.id === 'model');
      const options = (opt?.options || []).flatMap((option) => option.options || [option]);
      if (!arg) return reply(`**模型**（当前: \`${opt?.currentValue || DEFAULT_MODEL_LABEL}\`）\n${options.map((option) => `- \`${option.name}\``).join('\n')}`);
      const choice = options.find((option) => option.name === arg || option.value === arg);
      if (!choice) return reply(`未找到模型 \`${arg}\``);
      await sess.setModel(key, choice.value);
      return reply(`✅ 模型已切换为 ${choice.name}`);
    }
    case '/cwd': {
      if (!arg) return reply(`当前工作目录: \`${projectCwd(key)}\``);
      const cwd = path.resolve(untildify(arg));
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return reply(`目录不存在: ${cwd}`);
      await resetConversation(key, cwd, entry.resetPrepared);
      return reply(`✅ 工作目录已切换到 \`${cwd}\`（已新建会话）`);
    }
    case '/sessions': {
      await acp.start();
      const result = await acp.request('session/list', {});
      return reply(`**可恢复会话**\n${(result.sessions || []).slice(0, 20).map((s) => `- \`${s.sessionId.slice(0, 8)}\` ${s.title || ''} \`${s.cwd || ''}\``).join('\n') || '(无)'}`);
    }
  }
}

const sess = new Sessions(acp);
async function cancelIfBusy(key) {
  const st = runtimeFor(key).current;
  if (!st) return false;
  st.cancelled = true;
  st.pendingPerm?.reply(CANCELLED);
  st.pendingPerm = null;
  if (st.promptStarted) {
    await sess.cancel(key);
    if (!st.cancelTimer) {
      st.cancelTimer = setTimeout(() => {
        log('[cancel] watchdog', key);
        void sess.reset(key, true).finally(() => acp.rejectPrompt(st.sessionId, new Error('任务中断超时，已关闭会话')));
      }, 8000);
    }
  }
  return true;
}
function prepareReset(key) {
  const runtime = runtimeFor(key);
  runtime.generation++;
  queue.delete(key);
  groupMessages.clear(key);
  return true;
}
async function resetConversation(key, cwd, prepared) {
  const runtime = runtimeFor(key);
  const previous = runtime.current;
  if (!prepared) prepareReset(key);
  await cancelIfBusy(key);
  await runtime.current?.done;
  await runtime.steerLock;
  if (previous?.cardMsgId && !previous.cardBroken) {
    await updateCardSafely(channelFor(key), previous.cardMsgId, mdCard('⚡ 会话已重置'), 'reset');
  }
  await sess.reset(key, true);
  STATE.data[key].cwd = cwd;
  STATE.save();
  await sess.open(key, cwd);
}

// Sidecar acceptance is restricted to a running agent. An idle agent must be
// started by session/prompt so its output has an owning RPC and reply card.
async function steer(sessionId, text, requestId) {
  const deliver = () => new Promise((resolve) => {
    const socket = net.connect(cfg.steerSocket);
    socket.setEncoding('utf8');
    let buffer = '';
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done(null), 3000);
    socket.on('connect', () => socket.write(JSON.stringify({ sessionId, text, requestId }) + '\n'));
    socket.on('data', (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try { const result = JSON.parse(buffer.slice(0, end)); done(result.ok === true && result.mode === 'steer'); }
      catch { done(false); }
    });
    socket.on('error', () => done(null));
    socket.on('end', () => done(null));
    socket.on('close', () => done(null));
  });
  const result = await deliver();
  // A lost acknowledgement can be retried using the sidecar's request-ID cache.
  return result === null ? (await deliver()) === true : result;
}
function enqueue(entry) {
  queue.set(entry.key, [...(queue.get(entry.key) || []), entry]);
}
function appendPending(key) {
  const runtime = runtimeFor(key);
  const append = async () => {
    const st = runtime.current;
    const pending = queue.get(key);
    if (!st?.promptStarted || st.cancelled || !pending?.length || runtime.controls) return false;
    for (const entry of pending) {
      if (!st.promptStarted || st.cancelled || runtime.controls || entry.generation !== runtime.generation) return false;
      const accepted = await steer(st.sessionId, entry.text, entry.requestId);
      if (!accepted) return false;
      if (entry.generation !== runtime.generation) return true;
      // Each retry has the same request ID and text, even when more input arrives.
      const remaining = (queue.get(key) || []).filter((request) => request !== entry);
      if (remaining.length) queue.set(key, remaining);
      else queue.delete(key);
      st.steered++;
      log('[feishu] steer', key, entry.messageId);
      await send(entry.channel, entry.chatId, '⤴️ 已并入当前处理轮次。', entry.messageId).catch(() => {});
    }
    return true;
  };
  const operation = runtime.steerLock.then(append);
  runtime.steerLock = operation.catch(() => {});
  return operation;
}
async function drainQueue(key) {
  const runtime = runtimeFor(key);
  if (shuttingDown || runtime.current || runtime.controls) return;
  const pending = queue.get(key);
  if (!pending?.length) return;
  queue.delete(key);
  const current = pending.filter((entry) => entry.generation === runtime.generation);
  if (!current.length) return;
  const entry = {
    ...current.at(-1),
    text: current.map((request) => request.text).join('\n\n'),
    groupRecords: current.flatMap((request) => request.groupRecords || []),
  };
  // Claim the conversation before session creation or any Feishu calls.
  const st = {
    text: '', toolCount: 0, tools: new Map(), steered: 0, startedAt: Date.now(),
    messageId: entry.messageId, sessionId: null, promptStarted: false, cancelled: false, submitted: false,
    cardMsgId: null, cardBroken: false,
  };
  runtime.current = st;
  st.done = (async () => {
    try { await runTurn(entry, st); }
    catch (error) {
      log('[turn] failed', error.message);
      if (!st.errorDelivered && entry.generation === runtime.generation) {
        await send(entry.channel, entry.chatId, `（系统出错）${trunc(error.message, 500)}`, entry.messageId).catch(() => {});
      }
    } finally {
      await runtime.steerLock;
      try {
        if (!st.submitted && entry.groupRecords.length && entry.generation === runtime.generation) {
          groupMessages.restore(key, entry.groupRecords);
        }
      } finally {
        if (runtime.current === st) runtime.current = null;
        sessions.delete(key);
      }
    }
  })();
  await st.done;
  await drainQueue(key);
}
async function onMessage(channel, project, msg) {
  const { chatId, messageId, chatType } = msg;
  if (shuttingDown || !chatId || !messageId || !['group', 'p2p'].includes(chatType)) return;
  if (isOwnMessage(msg, channel.botIdentity) || notices.isNotice(msg)) return;
  if (cfg.allowedChats.length && !cfg.allowedChats.includes(chatId)) return;
  if (chatType === 'group' && !groupAllowed(project, chatId)) return;
  const key = conversationKey(project.alias, chatType, chatId);
  const runtime = runtimeFor(key);
  // Preserve old chatId-keyed bindings only for their original bot.
  if (!STATE.data[key]) {
    const legacy = STATE.data[chatId];
    const saved = legacy && (!legacy.project || legacy.project === project.alias) ? legacy : {};
    STATE.data[key] = { ...saved, project: project.alias, chatId, chatType };
    if (saved === legacy) delete STATE.data[chatId];
    STATE.save();
  }
  let text = String(msg.content || '').trim();
  if (!text && !msg.resources?.length) return;
  const mentioned = isBotMentioned(msg, channel.botIdentity);
  const command = text.split(/\s+/)[0].toLowerCase();
  const control = !msg.resources?.length && COMMANDS.has(command);
  const isGroup = chatType === 'group';
  if (isGroup && cfg.groupRequireMention && !mentioned && !control && !text.startsWith('/')) {
    groupMessages.append(key, groupMessageRecord(msg));
    return;
  }
  const entry = { key, channel, chatId, messageId, project, text, groupRecords: [], generation: runtime.generation, requestId: randomUUID() };
  if (control) {
    // Invalidate old work at receipt time. Input after this command belongs to
    // the new conversation even while cancellation and session setup are pending.
    if (['/new', '/reset', '/clear'].includes(command)) entry.resetPrepared = prepareReset(key);
    if (command === '/cwd' && text.slice(command.length).trim()) {
      const cwd = path.resolve(untildify(text.slice(command.length).trim()));
      if (fs.existsSync(cwd) && fs.statSync(cwd).isDirectory()) entry.resetPrepared = prepareReset(key);
    }
    // Stop must remain usable while a reset is waiting for the active prompt.
    if (['/stop', '/interrupt', '/help', '/?', '/status'].includes(command)) {
      await handleCommand(entry);
    } else {
      runtime.controls++;
      const operation = runtime.controlLock.then(() => handleCommand(entry));
      runtime.controlLock = operation.catch(() => {});
      try { await operation; }
      finally { runtime.controls--; }
    }
    await drainQueue(key);
    return;
  }
  if (isGroup && (mentioned || !cfg.groupRequireMention)) {
    const current = groupMessageRecord(msg);
    entry.groupRecords = [...groupMessages.take(key), current];
    entry.text = buildGroupPrompt(entry.groupRecords.slice(0, -1), current);
  } else {
    entry.text = [text, ...(msg.resources || []).map((resource) => `[附件: ${resource.fileName || resource.type}]`)].filter(Boolean).join('\n');
  }
  enqueue(entry);
  if (runtime.current) {
    const accepted = await appendPending(key);
    if (!accepted && queue.get(key)?.includes(entry)) {
      await send(channel, chatId, '⏳ 本条已排队，将按接收顺序处理。', messageId).catch(() => {});
    }
  }
  await drainQueue(key);
}

async function onCardAction(channel, project, evt) {
  const value = evt.action?.value || {};
  if (value.action === 'stop') {
    const key = value.chat;
    if (STATE.data[key]?.project !== project.alias) return;
    const stopped = await cancelIfBusy(key);
    await send(channel, STATE.data[key].chatId, stopped ? '⏹ 已发送停止信号' : '（无运行中任务）');
  } else if (value.action === 'perm') {
    const key = keyForSession(value.id);
    const st = sessions.get(key);
    if (STATE.data[key]?.project !== project.alias || !st?.pendingPerm) return;
    const option = st.pendingPerm.options.find((option) => option.optionId === value.opt);
    if (!option) return;
    st.pendingPerm.reply({ outcome: 'selected', optionId: value.opt });
    st.pendingPerm = null;
    await updateCardSafely(channel, evt.messageId, mdCard(option.kind?.startsWith('allow') ? '✅ 已允许' : '❌ 已拒绝'), 'perm');
  }
}

// ─── main ────────────────────────────────────────────────────────
for (const [alias, project] of Object.entries(cfg.projects)) {
  const secret = fs.readFileSync(project.feishu.appSecretPath, 'utf8').trim();
  const channel = Lark.createLarkChannel({
    appId: project.feishu.appId, appSecret: secret, domain: Lark.Domain.Feishu, appType: Lark.AppType.SelfBuild,
    source: 'feishu-dsh-bridge', loggerLevel: Lark.LoggerLevel.warn,
    cache: new Lark.DefaultCache(),
    policy: { dmMode: 'open', requireMention: false, respondToMentionAll: true },
    safety: { chatQueue: { enabled: false } }, includeRawEvent: true,
    outbound: { streamThrottleMs: 400 }, wsConfig: { pingTimeout: 3 }, handshakeTimeoutMs: 8000,
  });
  channel.on({ message: (m) => void onMessage(channel, project, m).catch(async (e) => {
    log('[msg] error', e.message);
    await send(channel, m.chatId, `（系统出错）${trunc(e.message, 500)}`, m.messageId).catch(() => {});
  }), cardAction: (e) => void onCardAction(channel, project, e).catch((e) => log('[card] error', e.message)),
    reconnecting: () => log('[ws] reconnecting', alias), reconnected: () => log('[ws] reconnected', alias), error: (e) => log('[ws] error', alias, e.message) });
  try {
    await channel.connect();
    channels.set(alias, channel);
    log('[ok] bot up', alias, `appId=${project.feishu.appId}`, `bot=${channel.botIdentity?.openId}`, `cwd=${project.cwd}`);
  } catch (e) {
    // One bad bot (secret, network) must not take down the others.
    log('[error] bot failed', alias, e.message);
  }
}
if (!channels.size) die('no bot connected');
// ACP session updates need the channel for the chat; resolve via the bound project.
// Patch the two send sites that run outside onMessage (permission + progress).
log('[ok] bridge up · model follows DSH defaults · projects', [...channels.keys()].join(','));
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('[ok] shutting down');
  STATE.save();
  await acp.stop().catch(() => {});
  for (const channel of channels.values()) await channel.disconnect().catch(() => {});
  process.exit(0);
}
