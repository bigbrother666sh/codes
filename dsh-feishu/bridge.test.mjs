import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { apply as applyAcpPreset } from './standard-preset.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Exercise the bridge's real process entry point, JSONL transport and sidecar.
// Only Feishu and the DSH agent implementation are replaced with local fixtures.
function fakeSdk() {
  const channels = new Map();
  let nextId = 0;
  const output = (value) => process.stdout.write(JSON.stringify(value) + '\n');
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const input = JSON.parse(line);
    const channel = channels.get(input.project || 'a');
    if (input.type === 'action') channel.handlers.cardAction(input.event);
    else channel.handlers.message({
      chatId: 'chat', messageId: `user-${++nextId}`, chatType: 'p2p',
      content: '', resources: [], senderId: 'user', ...input.message,
    });
  });
  class DefaultCache {}
  function createLarkChannel(options) {
    const channel = {
      handlers: {}, botIdentity: { openId: `bot-${options.appId}` },
      on(handlers) { this.handlers = handlers; },
      async connect() {
        channels.set(options.appId, channel);
        output({ type: 'connected', project: options.appId, ownCache: options.cache instanceof DefaultCache, policy: options.policy });
      },
      async disconnect() {},
      async send(chatId, input, reply) {
        const text = input.card?.body?.elements?.[0]?.content || input.text;
        if (process.env.TEST_FAIL_PROGRESS === '1' && /正在思考/.test(text)) throw new Error('progress unavailable');
        // Simulate the card API rejecting the message while plain text still works.
        if (process.env.TEST_FAIL_CARD === '1' && input.card) throw new Error('card unavailable');
        const messageId = `sent-${++nextId}`;
        output({ type: 'send', project: options.appId, chatId, input, replyTo: reply?.replyTo, messageId });
        return { messageId };
      },
      async updateCard(messageId, card) {
        // Simulate Feishu 230001: the target is a plain-text message, not a card.
        if (process.env.TEST_NOT_CARD === '1') {
          output({ type: 'update-error', project: options.appId, messageId, code: 230001 });
          throw Object.assign(new Error('This message is NOT a card'), { code: 230001 });
        }
        output({ type: 'update', project: options.appId, messageId, card });
      },
    };
    return channel;
  }
  return { DefaultCache, createLarkChannel };
}

async function fakeDsh() {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { createInterface } = await import('node:readline');
  const { pathToFileURL } = await import('node:url');
  const options = JSON.parse(process.env.TEST_OPTIONS);
  if (options.startupDelayMs) await new Promise((resolve) => setTimeout(resolve, options.startupDelayMs));
  const write = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  const trace = (event) => fs.appendFileSync(process.env.TEST_TRACE, JSON.stringify(event) + '\n');
  if (options.webUrl) process.stdout.write(`dsh web: ${options.webUrl}\n`);
  const registryPath = path.join(process.env.DSH_INSTALL_DIR, 'sessions.json');
  const registry = fs.existsSync(registryPath) ? JSON.parse(fs.readFileSync(registryPath)) : {};
  const agents = new Map();
  const permissions = new Map();
  const disposers = [];
  const update = (sessionId, update) => write({ method: 'session/update', params: { sessionId, update } });
  const modelOptions = (value = 'initial') => [{ id: 'model', currentValue: value, options: [{ value: 'initial', name: 'Initial' }, { value: 'other', name: 'Other' }] }];
  function agentFor(sessionId) {
    const agent = {
      status: 'idle', active: null,
      steer(message) {
        if (!this.active) throw new Error('steer without owned prompt');
        this.active.inputs.push(message.content[0].text);
        trace({ method: '_steer', sessionId, text: message.content[0].text });
      },
      followup() { throw new Error('unexpected background followup'); },
    };
    agents.set(sessionId, agent);
    return agent;
  }
  function finish(sessionId, cancelled = false) {
    const agent = agents.get(sessionId);
    if (!agent?.active) return;
    const { id, inputs } = agent.active;
    agent.active = null;
    agent.status = 'idle';
    if (!cancelled) {
      const text = inputs.join('\n');
      update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'final', content: { type: 'text', text: text.slice(0, 3) } });
      update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'final', content: { type: 'text', text: text.slice(3) } });
    }
    write({ id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
  }
  if (options.sidecar !== false) {
    const { apply } = await import(pathToFileURL(process.env.DSH_FEISHU_STEER_PLUGIN));
    apply({ agents, on: (name, callback) => disposers.push(callback), logger: { info() {}, warn() {} } }, { socketPath: process.env.DSH_FEISHU_STEER_SOCKET });
  }
  let controlPosition = fs.statSync(process.env.TEST_CONTROL).size;
  setInterval(() => {
    const content = fs.readFileSync(process.env.TEST_CONTROL, 'utf8');
    const fresh = content.slice(controlPosition);
    controlPosition = content.length;
    for (const line of fresh.trim().split('\n').filter(Boolean)) {
      const control = JSON.parse(line);
      if (control.op === 'finish') finish(control.sessionId);
      if (control.op === 'idle') agents.get(control.sessionId).status = 'idle';
      if (control.op === 'crash') process.exit(7);
      trace({ method: `_control_${control.op}`, sessionId: control.sessionId });
    }
  }, 10);
  process.on('SIGTERM', () => { for (const dispose of disposers) dispose(); process.exit(0); });
  createInterface({ input: process.stdin }).on('line', async (line) => {
    const request = JSON.parse(line);
    trace(request);
    const { id, method, params } = request;
    if (!method) {
      const sessionId = permissions.get(id);
      if (sessionId) finish(sessionId, request.result?.outcome?.outcome !== 'selected' || request.result.outcome.optionId !== 'custom-allow');
      return;
    }
    try {
      let result = {};
      if (method === 'initialize') {
        if (options.hangInitialize) return;
        result = { agentInfo: { name: 'fixture' }, protocolVersion: 1 };
      }
      else if (method === 'session/new') {
        await new Promise((resolve) => setTimeout(resolve, options.openDelay || 0));
        const sessionId = `session-${Object.keys(registry).length + 1}`;
        registry[sessionId] = params.cwd;
        fs.writeFileSync(registryPath, JSON.stringify(registry));
        agentFor(sessionId);
        result = { sessionId, configOptions: modelOptions() };
      } else if (method === 'session/resume') {
        if (!registry[params.sessionId]) throw new Error('unknown session');
        agentFor(params.sessionId);
        result = { configOptions: modelOptions() };
      } else if (method === 'session/prompt') {
        const agent = agents.get(params.sessionId);
        if (!agent || agent.active) throw new Error('duplicate or missing active session');
        const text = params.prompt[0].text;
        if (text.includes('FAIL_ADMISSION')) throw new Error('admission failed');
        agent.active = { id, inputs: [text] };
        agent.status = 'running';
        update(params.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'preamble', content: { type: 'text', text: '过程叙述' } });
        update(params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'bash' });
        if (text.includes('PERMISSION')) {
          const permissionId = `permission-${params.sessionId}`;
          permissions.set(permissionId, params.sessionId);
          write({ id: permissionId, method: 'session/request_permission', params: {
            sessionId: params.sessionId, toolCall: { toolCallId: 'tool' },
            options: [
              { optionId: 'custom-allow', kind: 'allow_once', name: '允许一次' },
              { optionId: 'custom-reject', kind: 'reject_once', name: '拒绝' },
            ],
          } });
        }
        return;
      } else if (method === 'session/cancel') { finish(params.sessionId, true); return; }
      else if (method === 'session/close') { finish(params.sessionId, true); agents.delete(params.sessionId); }
      else if (method === 'session/set_config_option') result = { configOptions: modelOptions(params.value) };
      else if (method === 'session/list') result = { sessions: Object.keys(registry).map((sessionId) => ({ sessionId })) };
      else throw new Error('unknown request');
      if (id !== undefined) write({ id, result });
    } catch (error) { write({ id, error: { code: -32000, message: error.message } }); }
  });
}

async function startBridge(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-test-'));
  const writeFile = (relative, text) => {
    const target = path.join(directory, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    return target;
  };
  for (const file of ['feishu-dsh-bridge.mjs', 'conversations.mjs', 'notices.mjs']) {
    fs.copyFileSync(path.join(HERE, file), path.join(directory, file));
  }
  writeFile('steer-plugin/package.json', '{"type":"module"}');
  fs.copyFileSync(path.join(HERE, 'steer-plugin/index.js'), path.join(directory, 'steer-plugin/index.js'));
  const sdk = 'node_modules/@larksuiteoapi/node-sdk/';
  writeFile(`${sdk}package.json`, '{"type":"module","exports":"./index.js"}');
  writeFile(`${sdk}index.js`, `import { createInterface } from 'node:readline';\nconst { DefaultCache, createLarkChannel } = (${fakeSdk})();\nexport { DefaultCache, createLarkChannel };\nexport const Domain = {Feishu: ''}, AppType = {SelfBuild: 0}, LoggerLevel = {warn: 2};`);
  const scope = 'node_modules/@deepseek-ai/';
  writeFile(`${scope}dsh-llm/package.json`, '{"type":"module","exports":"./lib/index.js"}');
  writeFile(`${scope}dsh-llm/lib/index.js`, 'export const createUserMessage = value => value;');
  writeFile(`${scope}schemastery/package.json`, '{"type":"module","exports":{".":"./lib/index.mjs","./package.json":"./package.json"}}');
  writeFile(`${scope}schemastery/lib/index.mjs`, 'export default { object: value => value, string: () => ({ required() { return this; } }) };');
  const binary = writeFile(`${scope}dsh/lib/bin.mjs`, `(${fakeDsh})();`);
  // The bridge boots the official `web` profile. Tests carry the real bundle list
  // and a managed overlay so the optional integration below can use installed
  // DSH; the fake DSH ignores both.
  writeFile('profiles/web/package.json', JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: {},
    dsh: { profile: { bundles: [
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-acp-app',
    ] } },
  }));
  writeFile('profiles/web/cordis.yml', '[]\n');
  writeFile('profiles/web/cordis.patch.yml', options.profilePatch || '[]\n');
  writeFile('profiles/web/dsh-feishu.patch.yml', `# managed by tests
- id: webserver
  config:
    host: 127.0.0.1
    port: 0
- id: web-runtime
  config:
    openBrowser: false
    printUrl: false
- id: permission
  config:
    presets:
      read-only: {sandbox: read-only, approval: ask}
      workspace-write: {sandbox: workspace-write, approval: ask}
      danger-full-access: {sandbox: danger-full-access, approval: never}
    defaultPreset: danger-full-access
- id: approval
  config:
    policy: never
- id: acp
  inject: [acpAppStartup, agentDefaultModel]
  config:
    provider: !!js "ctx.agentDefaultModel.currentSelection().provider"
    model: !!js "ctx.agentDefaultModel.currentSelection().model"
- insert:
    - id: feishu-steer
      name: ${JSON.stringify(path.join(directory, 'steer-plugin/index.js'))}
      config:
        socketPath: ${JSON.stringify(path.join(directory, 'steer.sock'))}
`);
  const secret = writeFile('secret', 'test');
  const projects = Object.fromEntries(['a', 'b'].map((alias) => [alias, { cwd: directory, feishu: { appId: alias, appSecretPath: secret } }]));
  const config = writeFile('config.json', JSON.stringify({
    dshBin: binary, projects, defaultCwd: directory, statePath: path.join(directory, 'state.json'),
    steerSocket: path.join(directory, 'steer.sock'),
    ...options.config,
  }));
  if (options.homePatch) writeFile('cordis.patch.yml', options.homePatch);
  if (options.state) writeFile('state.json', JSON.stringify(options.state));
  if (options.groupMessages) writeFile('group-messages.json', JSON.stringify(options.groupMessages));
  const traceFile = writeFile('trace.jsonl', '');
  const controlFile = writeFile('control.jsonl', '');
  const child = spawn(process.execPath, [path.join(directory, 'feishu-dsh-bridge.mjs')], {
    cwd: directory, stdio: ['pipe', 'pipe', 'pipe'], env: {
      ...process.env, FEISHU_DSH_CONFIG: config, FEISHU_DSH_LOG_DIR: path.join(directory, 'logs'),
      DSH_HOME: directory,
      DSH_INSTALL_DIR: path.dirname(path.dirname(options.config?.dshBin || binary)), TEST_OPTIONS: JSON.stringify(options),
      TEST_TRACE: traceFile, TEST_CONTROL: controlFile, TEST_FAIL_PROGRESS: options.failProgress ? '1' : '0',
      TEST_FAIL_CARD: options.failCard ? '1' : '0', TEST_NOT_CARD: options.notCard ? '1' : '0',
    },
  });
  let buffer = '';
  let stderr = '';
  const events = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      events.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const watchdog = setTimeout(() => child.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(watchdog);
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const traces = () => parseTrace(fs.readFileSync(traceFile, 'utf8'));
  const wait = async (predicate) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const value = predicate();
      if (value) return value;
      if (child.exitCode !== null) assert.fail(`Bridge exited\n${stderr}`);
      await pause(10);
    }
    assert.fail(`Timed out\n${stderr}\n${JSON.stringify(events.slice(-8))}`);
  };
  const message = (text, extra = {}, project = 'a') => child.stdin.write(JSON.stringify({ project, message: { content: text, ...extra } }) + '\n');
  const control = (op, sessionId) => fs.appendFileSync(controlFile, JSON.stringify({ op, sessionId }) + '\n');
  const prompts = () => traces().filter((trace) => trace.method === 'session/prompt');
  const finalCards = () => events.filter((event) => event.type === 'update' && event.card.body.elements.length === 1);
  await wait(() => events.filter((event) => event.type === 'connected').length === 2);
  return { directory, child, events, traces, wait, message, control, prompts, finalCards };
}
// A concurrent append may expose an unfinished final JSONL record.
function parseTrace(text) {
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(JSON.parse);
}

const cardText = (event) => event.card?.body.elements[0].content || event.input?.card?.body.elements[0].content || event.input?.text || '';

test('trace polling waits for complete JSONL records and rejects malformed completed records', () => {
  const first = { method: 'initialize' };
  const prompt = { method: 'session/prompt', text: '中文🙂 response '.repeat(10000) };
  const prefix = JSON.stringify(first) + '\n';
  const record = JSON.stringify(prompt);
  assert.deepEqual(parseTrace(record.slice(0, 103018)), []);
  assert.deepEqual(parseTrace(prefix + record.slice(0, 103018)), [first]);
  assert.deepEqual(parseTrace(prefix + record), [first]);
  assert.deepEqual(parseTrace(prefix + record + '\n'), [first, prompt]);
  assert.throws(() => parseTrace(prefix + '{invalid}\n'), SyntaxError);
});

test('ACP preset bridge mounts standard only for root sessions without a composition', async () => {
  const listeners = [];
  const mounts = [];
  let composed;
  let recorded = null;
  const ctx = {
    on(name, listener) { assert.equal(name, 'agent/created'); listeners.push(listener); },
    agentPresets: {
      composedPreset: () => composed,
      presetForSession: () => recorded,
      mount: async (agentCtx, id) => { mounts.push([agentCtx, id]); },
    },
    logger: { info() {}, warn() {} },
  };
  applyAcpPreset(ctx);
  assert.equal(listeners.length, 1);
  const agent = (header = { id: 'acp' }) => ({ session: { header }, ctx: { scope: header.id } });
  await listeners[0]({ agent: agent() });
  assert.deepEqual(mounts, [[{ scope: 'acp' }, 'standard']]);
  // Browser sessions already bind their preset during setup.
  composed = 'standard';
  await listeners[0]({ agent: agent({ id: 'browser' }) });
  // Delegated children keep their creator's composition.
  composed = undefined;
  await listeners[0]({ agent: agent({ id: 'child', parentSession: 'parent' }) });
  await listeners[0]({ agent: agent({ id: 'child', origin: 'subagent' }) });
  // A resumed session with a recorded preset gets that composition back.
  recorded = 'minimal';
  await listeners[0]({ agent: agent({ id: 'resumed' }) });
  assert.equal(mounts.length, 2);
  assert.deepEqual(mounts[1], [{ scope: 'resumed' }, 'minimal']);
});

test('Web startup URL is kept in the bridge log', async (t) => {
  const url = 'http://127.0.0.1:3080/?token=test-token';
  const h = await startBridge(t, { webUrl: url });
  h.message('/sessions');
  await h.wait(() => {
    try { return fs.readFileSync(path.join(h.directory, 'logs', 'bridge.log'), 'utf8').includes(url); }
    catch { return false; }
  });
});

// Optional integration uses the installed DSH CLI without a model prompt or a
// real Feishu connection. The public model catalog is read from local config.
test('real DSH inherits bundle, Web and home model defaults', { skip: !process.env.TEST_DSH_BIN }, async (t) => {
  const providers = `- id: llm-pi-ai
  config:
    providers:
      local-gateway:
        api: openai-completions
        baseURL: http://127.0.0.1:9/v1
        models:
          - id: fixture-first
          - id: fixture-second
`;
  for (const scenario of [
    { name: 'UI-only web profile patch inherits the DSH bundle',
      profilePatch: '- id: ui-settings-general\n  config:\n    welcomeNoticeVersion: 2026-09-28.1\n',
      expected: ['deepseek-official', 'deepseek-flash'] },
    { name: 'web profile selects a custom provider',
      profilePatch: providers + '- id: agent-default-model\n  config: {provider: local-gateway, model: fixture-first}\n',
      expected: ['local-gateway', 'fixture-first'] },
    { name: 'UI-only web profile patch preserves home defaults and inserted plugins',
      profilePatch: '- id: ui-settings-general\n  config: {welcomeNoticeVersion: 2026-09-28.1}\n',
      homePatch: providers + '- id: agent-default-model\n  config: {provider: local-gateway, model: fixture-second}\n' +
        '- insert:\n    - id: home-extra\n      name: "@deepseek-ai/dsh-session-title"\n      disabled: true\n',
      expected: ['local-gateway', 'fixture-second'] },
  ]) await t.test(scenario.name, async (t) => {
    const h = await startBridge(t, { ...scenario, config: { dshBin: process.env.TEST_DSH_BIN } });
    h.message('/model');
    const response = await h.wait(() => h.events.find((event) => cardText(event).includes('**模型**')));
    assert.ok(cardText(response).includes(JSON.stringify(scenario.expected)), cardText(response));
    h.message('/status');
    await h.wait(() => h.events.find((event) => cardText(event).includes('**状态**')));
    assert.ok(h.events.some((event) => cardText(event).includes(JSON.stringify(scenario.expected))));
  });
});

test('running messages append in order to one owned reply and commands stay responsive', async (t) => {
  const h = await startBridge(t);
  h.message('first');
  const first = await h.wait(() => h.prompts()[0]);
  h.message('correction-one');
  h.message('correction-two');
  await h.wait(() => h.traces().filter((trace) => trace.method === '_steer').map((trace) => trace.text).join('\n').includes('correction-two'));
  h.message('/status');
  await h.wait(() => h.events.find((event) => /运行中/.test(cardText(event))));
  h.message('/model Other');
  await h.wait(() => h.events.find((event) => /等待完成/.test(cardText(event))));
  h.control('finish', first.params.sessionId);
  const final = await h.wait(() => h.finalCards()[0]);
  assert.equal(cardText(final), 'first\ncorrection-one\ncorrection-two');
  assert.equal(h.prompts().length, 1);
  assert.ok(h.events.filter((event) => event.type === 'connected').every((event) => event.ownCache && !event.policy.requireMention));
});

test('messages arriving during session creation are preserved without parallel prompts', async (t) => {
  const h = await startBridge(t, { openDelay: 120 });
  h.message('opening');
  h.message('early-one');
  h.message('early-two');
  const first = await h.wait(() => h.prompts()[0]);
  await h.wait(() => h.traces().some((trace) => trace.method === '_steer' && trace.text.includes('early-two')));
  h.control('finish', first.params.sessionId);
  const final = await h.wait(() => h.finalCards()[0]);
  assert.match(cardText(final), /opening\nearly-one\nearly-two/);
  assert.equal(h.prompts().length, 1);
});

test('idle boundary and unavailable sidecar fall back to ordered owned prompts', async (t) => {
  for (const sidecar of [true, false]) {
    await t.test(`sidecar ${sidecar}`, async (t) => {
      const h = await startBridge(t, { sidecar });
      h.message('first');
      const first = await h.wait(() => h.prompts()[0]);
      if (sidecar) {
        h.control('idle', first.params.sessionId);
        await h.wait(() => h.traces().some((trace) => trace.method === '_control_idle'));
      }
      h.message('queued-one');
      h.message('/unknown-task');
      await h.wait(() => h.events.filter((event) => /本条已排队/.test(cardText(event))).length === 2);
      h.control('finish', first.params.sessionId);
      const next = await h.wait(() => h.prompts()[1]);
      assert.equal(next.params.prompt[0].text, 'queued-one\n\n/unknown-task');
      h.control('finish', next.params.sessionId);
      await h.wait(() => h.finalCards().length === 2);
      assert.equal(h.traces().filter((trace) => trace.method === '_steer').length, 0);
    });
  }
});

test('same group is isolated per bot, backgrounds persist, slash commands need no mention', async (t) => {
  const h = await startBridge(t);
  const group = { chatId: 'group-chat', chatType: 'group' };
  h.message('shared-background', group, 'a');
  h.message('shared-background', group, 'b');
  h.message('request-a', { ...group, mentionedBot: true }, 'a');
  h.message('request-b', { ...group, mentionedBot: true }, 'b');
  await h.wait(() => h.prompts().length === 2);
  const [a, b] = h.prompts();
  assert.notEqual(a.params.sessionId, b.params.sessionId);
  assert.ok(h.prompts().every((prompt) => prompt.params.prompt[0].text.includes('shared-background')));
  h.control('finish', a.params.sessionId);
  h.control('finish', b.params.sessionId);
  await h.wait(() => h.finalCards().length === 2);
  h.message('/status', group, 'a');
  await h.wait(() => h.events.find((event) => /项目: `a`/.test(cardText(event))));
  const saved = JSON.parse(fs.readFileSync(path.join(h.directory, 'state.json')));
  assert.ok(saved['a:group:group-chat'] && saved['b:group:group-chat']);
});

test('reset cancels a running task and clears its queued input and group background', async (t) => {
  const h = await startBridge(t, { sidecar: false });
  const group = { chatType: 'group' };
  h.message('old-task', { ...group, mentionedBot: true });
  await h.wait(() => h.prompts()[0]);
  h.message('old-queue', { ...group, mentionedBot: true });
  h.message('old-background', group);
  await h.wait(() => h.events.find((event) => /本条已排队/.test(cardText(event))));
  h.message('/reset', group);
  h.message('new-task', { ...group, mentionedBot: true });
  await h.wait(() => h.events.find((event) => /已新建会话/.test(cardText(event))));
  const next = await h.wait(() => h.prompts()[1]);
  assert.doesNotMatch(next.params.prompt[0].text, /old-/);
  h.control('finish', next.params.sessionId);
  await h.wait(() => h.finalCards().some((event) => cardText(event).includes('new-task')));
  assert.equal(h.prompts().length, 2);
});

test('process crash invalidates live sessions and the next message resumes persisted IDs', async (t) => {
  const h = await startBridge(t);
  h.message('before-crash');
  const first = await h.wait(() => h.prompts()[0]);
  h.control('crash');
  await h.wait(() => h.events.find((event) => /dsh exited/.test(cardText(event))));
  h.message('after-crash');
  const resumed = await h.wait(() => h.prompts()[1]);
  assert.equal(resumed.params.sessionId, first.params.sessionId);
  assert.ok(h.traces().some((trace) => trace.method === 'session/resume'));
  h.control('finish', resumed.params.sessionId);
  await h.wait(() => h.finalCards().some((event) => cardText(event) === 'after-crash'));
});

test('legacy bindings survive a failed resume and progress send failure still delivers the full answer', async (t) => {
  const h = await startBridge(t, {
    failProgress: true,
    state: { chat: { project: 'a', sessionId: 'missing-session', cwd: os.tmpdir() } },
  });
  const long = '中文🙂 response '.repeat(10000);
  h.message(long);
  const prompt = await h.wait(() => h.prompts()[0]);
  h.control('finish', prompt.params.sessionId);
  await h.wait(() => h.events.filter((event) => event.type === 'send').map(cardText).join('') === long.trim());
  const answer = h.events.filter((event) => event.type === 'send').map(cardText).join('');
  assert.equal(answer, long.trim());
  assert.ok(h.events.filter((event) => event.type === 'send').every((event) => Buffer.byteLength(JSON.stringify(event.input.card)) < 30000));
  const saved = JSON.parse(fs.readFileSync(path.join(h.directory, 'state.json')));
  assert.equal(saved['a:p2p:chat'].project, 'a');
  assert.ok(!saved.chat);
});

test('card send failure falls back to text and never updates the text message', async (t) => {
  const h = await startBridge(t, { failCard: true });
  h.message('CARD_FALLBACK');
  const prompt = await h.wait(() => h.prompts()[0]);
  h.control('finish', prompt.params.sessionId);
  await h.wait(() => h.events.some((event) => event.type === 'send' && cardText(event) === 'CARD_FALLBACK'));
  assert.equal(h.events.filter((event) => event.type === 'update').length, 0);
  const sends = h.events.filter((event) => event.type === 'send');
  assert.ok(sends.every((event) => event.input.text));
  assert.equal(cardText(sends.at(-1)), 'CARD_FALLBACK');
});

test('Feishu 230001 on the final update sends the answer as text', async (t) => {
  const h = await startBridge(t, { notCard: true });
  h.message('FINAL_NOT_CARD');
  const prompt = await h.wait(() => h.prompts()[0]);
  // Finish before the 1.5s progress tick so the failing update is the final one.
  h.control('finish', prompt.params.sessionId);
  await h.wait(() => h.events.some((event) => event.type === 'send' && cardText(event) === 'FINAL_NOT_CARD'));
  const errors = h.events.filter((event) => event.type === 'update-error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 230001);
  const final = h.events.find((event) => event.type === 'send' && cardText(event) === 'FINAL_NOT_CARD');
  assert.ok(final.input.text);
  assert.equal(final.input.card, undefined);
});

test('Feishu 230001 downgrades progress and final delivery to text', async (t) => {
  const h = await startBridge(t, { notCard: true });
  h.message('NOT_A_CARD');
  const prompt = await h.wait(() => h.prompts()[0]);
  // Let the progress timer hit updateCard once; the bridge must then clear the
  // card id so the final answer is delivered as text, not another 230001.
  await h.wait(() => h.events.find((event) => event.type === 'update-error'));
  h.control('finish', prompt.params.sessionId);
  await h.wait(() => h.events.some((event) => event.type === 'send' && cardText(event) === 'NOT_A_CARD'));
  const errors = h.events.filter((event) => event.type === 'update-error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 230001);
  const sends = h.events.filter((event) => event.type === 'send');
  const final = sends.find((event) => cardText(event) === 'NOT_A_CARD');
  assert.ok(final.input.text);
  assert.equal(final.input.card, undefined);
});

test('sidecar request IDs deduplicate accepted input and idle agents reject append', async (t) => {
  const h = await startBridge(t);
  h.message('first');
  const prompt = await h.wait(() => h.prompts()[0]);
  const call = (request) => new Promise((resolve, reject) => {
    const socket = net.connect(path.join(h.directory, 'steer.sock'));
    socket.on('connect', () => {
      const payload = Buffer.from(JSON.stringify(request) + '\n');
      const split = payload.indexOf(Buffer.from('中')) + 1;
      socket.write(payload.subarray(0, split));
      setTimeout(() => socket.write(payload.subarray(split)), 10);
    });
    socket.on('data', (data) => { socket.destroy(); resolve(JSON.parse(String(data))); });
    socket.on('error', reject);
  });
  const request = { sessionId: prompt.params.sessionId, text: '一次中文🙂', requestId: 'same-id' };
  assert.equal((await call(request)).ok, true);
  assert.equal((await call(request)).ok, true);
  assert.equal(h.traces().filter((trace) => trace.method === '_steer').length, 1);
  assert.equal(h.traces().find((trace) => trace.method === '_steer').text, request.text);
  h.control('finish', prompt.params.sessionId);
  await h.wait(() => h.finalCards()[0]);
  assert.equal((await call(request)).ok, true);
  assert.equal((await call({ ...request, requestId: 'after-idle' })).ok, false);
});

test('group submission failure restores background and current request for the next attempt', async (t) => {
  const h = await startBridge(t);
  const group = { chatType: 'group' };
  h.message('background', group);
  h.message('FAIL_ADMISSION', { ...group, mentionedBot: true });
  await h.wait(() => h.events.find((event) => /admission failed/.test(cardText(event))));
  h.message('retry', { ...group, mentionedBot: true });
  const retry = await h.wait(() => h.prompts()[1]);
  assert.match(retry.params.prompt[0].text, /background/);
  assert.match(retry.params.prompt[0].text, /FAIL_ADMISSION/);
  assert.match(retry.params.prompt[0].text, /retry/);
});

test('permission cards use ACP option IDs and stop buttons work without event chat IDs', async (t) => {
  const h = await startBridge(t);
  h.message('PERMISSION');
  const permission = await h.wait(() => h.events.find((event) => /需要审批/.test(cardText(event))));
  const allow = permission.input.card.body.elements[1];
  assert.equal(allow.tag, 'button');
  assert.equal(allow.behaviors[0].value.opt, 'custom-allow');
  assert.ok(!JSON.stringify(permission.input.card).includes('"tag":"action"'));
  h.child.stdin.write(JSON.stringify({ type: 'action', event: { messageId: permission.messageId, action: { value: allow.behaviors[0].value } } }) + '\n');
  await h.wait(() => h.finalCards().find((event) => cardText(event) === 'PERMISSION'));
  h.message('stop-me');
  await h.wait(() => h.prompts().length === 2);
  const progress = h.events.filter((event) => event.type === 'send' && /正在思考/.test(cardText(event))).at(-1);
  const stop = progress.input.card.body.elements[1];
  assert.equal(stop.tag, 'button');
  assert.ok(!JSON.stringify(progress.input.card).includes('"tag":"action"'));
  h.child.stdin.write(JSON.stringify({ type: 'action', event: { messageId: progress.messageId, action: { value: stop.behaviors[0].value } } }) + '\n');
  await h.wait(() => h.events.find((event) => /已发送停止信号/.test(cardText(event))));
  await h.wait(() => h.finalCards().find((event) => cardText(event) === '⚡ 已停止'));
});

test('initialization timeouts release busy state and permit retry', async (t) => {
  for (const startupDelayMs of [0, 200]) await t.test(`child startup delay ${startupDelayMs} ms`, async (t) => {
    // The deadline includes spawning Node. Let a cold child read initialize
    // before testing timeout cleanup and a second initialization attempt.
    const h = await startBridge(t, { hangInitialize: true, startupDelayMs, config: { requestTimeoutMs: 1500 } });
    h.message('first');
    await h.wait(() => h.events.find((event) => /initialize timed out/.test(cardText(event))));
    h.message('retry');
    await h.wait(() => h.events.filter((event) => /initialize timed out/.test(cardText(event))).length === 2);
    h.message('/status');
    await h.wait(() => h.events.find((event) => /⏸ 空闲/.test(cardText(event))));
    assert.equal(h.traces().filter((trace) => trace.method === 'initialize').length, 2);
  });
});

test('cross-bot receipts are filtered while AI answers and user quotations remain background', async (t) => {
  const h = await startBridge(t);
  const group = { chatId: 'shared', chatType: 'group' };
  h.message('answer-from-a', { ...group, mentionedBot: true });
  const first = await h.wait(() => h.prompts()[0]);
  h.control('finish', first.params.sessionId);
  const answer = await h.wait(() => h.finalCards()[0]);
  h.message('/status', group);
  const receipt = await h.wait(() => h.events.find((event) => /项目: `a`/.test(cardText(event))));
  h.message(cardText(receipt), { ...group, senderType: 'app', messageId: receipt.messageId }, 'b');
  h.message(cardText(answer), { ...group, senderType: 'app', messageId: answer.messageId }, 'b');
  h.message(cardText(receipt), { ...group, senderType: 'user', messageId: 'user-quote' }, 'b');
  h.message('request-b', { ...group, mentionedBot: true }, 'b');
  const next = await h.wait(() => h.prompts()[1]);
  const text = next.params.prompt[0].text;
  assert.match(text, /answer-from-a/);
  assert.equal(text.match(/项目: `a`/g).length, 1);
  h.control('finish', next.params.sessionId);
  await h.wait(() => h.finalCards().length === 2);
});

test('disabled groups are cleared at startup and cannot be recreated by commands', async (t) => {
  const key = 'a:group:disabled';
  const h = await startBridge(t, {
    config: { disabledGroupChats: ['disabled'] },
    state: { [key]: { project: 'a', chatType: 'group', chatId: 'disabled', sessionId: 'old-session' } },
    groupMessages: { [key]: [{ messageId: 'old', content: 'old-background' }] },
  });
  h.message('/reset', { chatId: 'disabled', chatType: 'group' });
  h.message('ignored', { chatId: 'disabled', chatType: 'group', mentionedBot: true });
  h.message('/status');
  await h.wait(() => h.events.find((event) => /项目: `a`/.test(cardText(event))));
  assert.equal(h.prompts().length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.directory, 'state.json')))[key], undefined);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.directory, 'group-messages.json')))[key], undefined);
});
