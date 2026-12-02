// Minimal ACP probe: spawn `dsh --profile acp`, initialize, open a session,
// send one prompt, print every update, close. Used to verify the overlay.
// usage: node acp-probe.mjs <dsh-bin> <patch.yml> <cwd> [prompt...]
import { spawn } from 'node:child_process';

const [bin, patch, cwd, ...prompt] = process.argv.slice(2);
const args = ['--profile', 'acp', ...(process.env.WEB_PATCH ? ['--patch', process.env.WEB_PATCH] : []), '--patch', patch, ...(process.env.EXTRA_PATCH ? ['--patch', process.env.EXTRA_PATCH] : [])];
const nodeScript = /\.[cm]?js$/.test(bin);
const p = spawn(nodeScript ? process.execPath : bin, nodeScript ? [bin, ...args] : args, {
  cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env,
});
let buf = '';
const pending = new Map();
let id = 0;
const send = (method, params) => new Promise((res, rej) => {
  const i = ++id;
  pending.set(i, { res, rej });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
});
const reply = (mid, result) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mid, result }) + '\n');

p.stdout.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id !== undefined && pending.has(m.id)) {
      const h = pending.get(m.id); pending.delete(m.id);
      m.error ? h.rej(new Error(JSON.stringify(m.error))) : h.res(m.result);
      continue;
    }
    if (m.method === 'session/update') {
      const u = m.params.update;
      console.log('[upd]', u.sessionUpdate, u.title ?? '', (u.content?.text ?? '').slice(0, 200).replace(/\n/g, ' '));
    } else if (m.method === 'session/request_permission') {
      console.log('[perm]', JSON.stringify(m.params).slice(0, 400));
      const allow = m.params.options.find((o) => /allow/i.test(o.optionId));
      reply(m.id, { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } });
    } else if (m.method) {
      console.log('[req]', m.method, JSON.stringify(m.params).slice(0, 300));
      reply(m.id, {});
    }
  }
});
p.stderr.on('data', (d) => { const s = String(d).trim(); if (s) process.stderr.write('[dsh:err] ' + s + '\n'); });

const t0 = Date.now();
const init = await send('initialize', { protocolVersion: 1, clientCapabilities: {} });
console.log('[init]', JSON.stringify(init).slice(0, 200));
const s = await send('session/new', { cwd, mcpServers: [] });
console.log('[new]', s.sessionId, (s.configOptions ?? []).map((o) => `${o.id}=${o.currentValue}`).join(' '));
const r = await send('session/prompt', {
  sessionId: s.sessionId,
  prompt: [{ type: 'text', text: prompt.join(' ') || '用一句话介绍你自己。' }],
});
console.log('[done]', Date.now() - t0, 'ms', JSON.stringify(r).slice(0, 300));
await send('session/close', { sessionId: s.sessionId });
p.kill('SIGTERM');
