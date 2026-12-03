/**
 * acp-standard-preset — bind ACP root sessions to the standard Agent preset.
 *
 * `dsh-acp` creates its Agent without a preset composition. The official
 * `dsh-web-app` bundle disables the model-facing host rows because browser
 * sessions mount a preset instead, so in one combined Web + ACP process an
 * ACP session otherwise sees only host-plane tools (MCP/session controls, no
 * bash/read/edit). This listener joins an ACP root to `standard` after the
 * factory setup and before the first prompt; browser sessions and delegated
 * children keep the composition their creator already mounted.
 *
 * Mounted by deploy-dsh-feishu.sh in the managed overlay, next to the ACP row:
 *   - insert:
 *       - id: acp-standard-preset
 *         name: <target>/standard-preset.mjs
 */

export const name = 'acp-standard-preset'
export const inject = ['agentPresets']
export const ACP_DEFAULT_PRESET = 'standard'

export function apply(ctx) {
  ctx.on('agent/created', async ({ agent }) => {
    const header = agent.session?.header ?? {}
    // Delegated children inherit (or independently select) their creator's
    // preset; only ACP's top-level sessions need a deployment default.
    if (header.parentSession !== undefined || header.origin === 'subagent') return
    // A browser session already mounted its preset during setup.
    if (ctx.agentPresets.composedPreset(agent.ctx) !== undefined) return
    // A resumed session may already record a preset even when this process
    // never mounted it (for example an ACP resume of a browser session).
    const recorded = ctx.agentPresets.presetForSession(agent.session)
    const target = recorded ?? ACP_DEFAULT_PRESET
    await ctx.agentPresets.mount(agent.ctx, target)
    ctx.logger?.info?.(`acp-standard-preset: ${header.id ?? 'session'} -> ${target}`)
  })
}
