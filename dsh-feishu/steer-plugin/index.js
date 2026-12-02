/**
 * feishu-steer — a tiny sidecar plugin for the Feishu bridge.
 *
 * The ACP server (`dsh-acp`) starts turns through `session/prompt` and rejects
 * a second prompt while one is in flight. The Web GUI's "steer" path
 * (`agent.steer()`) injects input into the NEXT STEP of the running turn, which
 * is what a chat user expects when they send a correction mid-task.
 *
 * This plugin listens on a local unix socket. Each newline-delimited JSON line
 *   {"sessionId": "...", "text": "..."}
 * is delivered with `steer()` only while the agent is running. Idle input is
 * rejected so the bridge can own the next task through session/prompt.
 *
 * Mount via a --patch overlay next to the `acp` row of the acp profile:
 *   - insert:
 *       - id: feishu-steer
 *         name: !!js process.env.DSH_FEISHU_STEER_PLUGIN
 *         config:
 *           socketPath: !!js process.env.DSH_FEISHU_STEER_SOCKET
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

// Resolve dependencies from the DSH entry point, including npm/npx symlinks.
// DSH_INSTALL_DIR remains supported for installations that explicitly set it.
const installation = process.env.DSH_INSTALL_DIR
  ? path.join(process.env.DSH_INSTALL_DIR, 'package.json') : fs.realpathSync(process.argv[1]);
const runtimeRequire = createRequire(installation);
const fromInstallation = (pkg) => import(pathToFileURL(runtimeRequire.resolve(pkg)).href);
const { createUserMessage } = await fromInstallation('@deepseek-ai/dsh-llm');
const schemaDirectory = path.dirname(runtimeRequire.resolve('@deepseek-ai/schemastery/package.json'));
const { default: Schema } = await import(pathToFileURL(path.join(schemaDirectory, 'lib/index.mjs')).href);

export const name = 'feishu-steer';
export const inject = ['agents'];

export const Config = Schema.object({
  socketPath: Schema.string().required(),
});

export function apply(ctx, config) {
  const socketPath = config.socketPath;
  try { fs.unlinkSync(socketPath); } catch {}
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });

  const reply = (socket, payload) => { try { socket.write(JSON.stringify(payload) + '\n'); } catch {} };
  const accepted = new Map();

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let req;
        try { req = JSON.parse(line); } catch { reply(socket, { ok: false, error: 'bad json' }); continue; }
        const { sessionId, text, requestId } = req;
        if (typeof sessionId !== 'string' || typeof text !== 'string' || !text.trim()) {
          reply(socket, { ok: false, error: 'sessionId and text required' }); continue;
        }
        const key = JSON.stringify([sessionId, requestId]);
        if (requestId && accepted.has(key)) { reply(socket, accepted.get(key)); continue; }
        const agent = ctx.agents.get(sessionId);
        if (!agent) { reply(socket, { ok: false, error: 'agent not found' }); continue; }
        if (agent.status !== 'running') { reply(socket, { ok: false, error: 'no active turn' }); continue; }
        try {
          const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } });
          agent.steer(message);
          const result = { ok: true, mode: 'steer' };
          if (requestId) {
            accepted.set(key, result);
            if (accepted.size > 4096) accepted.delete(accepted.keys().next().value);
          }
          reply(socket, result);
        } catch (error) {
          reply(socket, { ok: false, error: String(error?.message || error) });
        }
      }
    });
    socket.on('error', () => {});
  });

  server.on('error', (error) => ctx.logger?.warn?.(`feishu-steer: ${error.message}`));
  server.listen(socketPath, () => fs.chmodSync(socketPath, 0o600));
  ctx.on('dispose', () => { try { server.close(); } catch {} try { fs.unlinkSync(socketPath); } catch {} });
  ctx.logger?.info?.(`feishu-steer listening on ${socketPath}`);
}
