/**
 * Minimal-anchored bootstrap — DeepSeek Harness 0.1.0-rc.6.
 *
 * ATTRIBUTION: this plugin is a DERIVATIVE work. The design and every anchor
 * condition below come from the community anchored presets
 * (xiaobright/dsh-anchored-standard, KDB-Wind/dsh-minimal-anchored) and
 * xiaobright/modeltest's V4 trigger-mechanism experiments — all MIT, see
 * NOTICE. This file adapts them to Harness 0.1.0-rc.6 and fixes the Linux
 * duplicate-`bash` crash, the plan-mode regression under a complete persona,
 * and the rc.6 assembly/event contract drift. Developed and verified on
 * DeepSeek Harness (DSH) with the deepseek-v4-pro model.
 *
 * Round #1 is Minimal-exact, then the full coding catalog unlocks by itself.
 * The phase is derived from DURABLE session events, so resume and reload
 * preserve it. `promoteOn: 'either'` (default) promotes after the first
 * `tool/call` OR the first `assistant/message`, whichever lands first:
 * request #1 always sees the bootstrap surface, request #2 and later always
 * see the full catalog. `'tool-call'` and `'assistant-message'` keep the
 * single-signal semantics if preferred.
 *
 * What the bootstrap phase pins down (community-verified anchor conditions
 * for DeepSeek V4 Pro, see xiaobright/dsh-anchored-standard and
 * KDB-Wind/dsh-minimal-anchored):
 *
 *  1. Tool surface: exactly the official Minimal schemas — persistent `bash`
 *     and `str_replace_editor` (shellTools/commonTools). The system-prompt
 *     assembly is rebuilt so request #1 carries ONLY those schemas; the loop
 *     builds the API request from the assembly, so the header and the model
 *     both see the two-tool surface.
 *  2. System prompt: the byte-identical Minimal persona — the single line
 *     "You are a helpful software engineer assistant." — with no harness
 *     identity, no tool guidance, no empty sections. After promotion the
 *     untouched assembly returns: code persona, identity, plan:policy and
 *     per-tool guidance all come back.
 *  3. Output budget: request #1 is capped at bootstrapMaxTokens (default
 *     1024). The cap is stripped explicitly after promotion because the next
 *     request's seed proposal carries the previous header forward.
 *  4. Injected context: `agent/pre-step` auto-injections (the AGENTS.md /
 *     CLAUDE.md digest with source kind `agent-instructions`, and the
 *     available-skills catalog with kind `skill-catalog`) are stripped while
 *     bootstrapping and return unchanged from request #2 on. User-sent
 *     messages are never touched.
 *
 * Robustness:
 *  - Promotion is memoized per session id; a scoped `session/event` listener
 *    flips the flag without rescanning, and the lazy durable scan remains the
 *    authoritative fallback (it also handles resume before any new event).
 *  - A missing bootstrap tool degrades to the full catalog with a one-time
 *    warning instead of bricking the session.
 *  - Every filter degrades to "keep everything" on its own error: a filter
 *    bug must never eat context or break a request.
 *  - Invalid config fails at apply time, i.e. at preset mount, where it is
 *    visible and fixable.
 */

/** Cordis plugin name used by loader diagnostics. */
export const name = 'minimal-anchored-bootstrap'

/**
 * Deliberately NO inject list: listeners only touch services at event time,
 * and applying without an inject — combined with this row being FIRST in
 * agent.cordis.yml — registers the plugin before dsh-agent-instructions and
 * dsh-tool-skill. Every listener additionally registers with `prepend: true`
 * so its after-next transform stays the outermost one regardless of loader
 * application order, exactly like the upstream anchored presets.
 */
export const inject = []

const DEFAULT_BOOTSTRAP_MAX_TOKENS = 1024
const MINIMAL_PERSONA = 'You are a helpful software engineer assistant.'

/** Durable session event types that count as a promotion signal per mode. */
const PROMOTE_EVENTS = {
  'tool-call': ['tool/call'],
  'assistant-message': ['assistant/message'],
  either: ['tool/call', 'assistant/message'],
}

/**
 * Context sources stripped from the first request by default. Both are
 * automatic `agent/pre-step` injections: the available-skills reminder
 * (`skill-catalog`) and the AGENTS.md/CLAUDE.md workspace digest
 * (`agent-instructions`). True Minimal mounts neither plugin.
 */
const DEFAULT_SUPPRESSED_SOURCES = ['skill-catalog', 'agent-instructions']

function stringList(value, field) {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new TypeError(`${name}: ${field} must be a non-empty array of non-empty strings`)
  }
  return [...new Set(value)]
}

function parsePromoteOn(value) {
  if (value === undefined || value === 'either') return PROMOTE_EVENTS.either
  if (value === 'tool-call' || value === 'assistant-message') return PROMOTE_EVENTS[value]
  throw new TypeError(`${name}: promoteOn must be one of "tool-call", "assistant-message", "either"; got ${JSON.stringify(value)}`)
}

/** An explicitly empty array is meaningful: it disables the context filter. */
function sourceList(value, field, fallback) {
  if (value === undefined) return new Set(fallback)
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new TypeError(`${name}: ${field} must be an array of non-empty strings`)
  }
  return new Set(value)
}

function positiveInt(value, field, fallback) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name}: ${field} must be a positive safe integer`)
  }
  return value
}

/** Register the per-session bootstrap filters. */
export function apply(ctx, config) {
  const commonTools = stringList(config.commonTools, 'commonTools')
  const shellTools = stringList(config.shellTools, 'shellTools')
  const promoteEvents = parsePromoteOn(config.promoteOn)
  const bootstrapMaxTokens = positiveInt(config.bootstrapMaxTokens, 'bootstrapMaxTokens', DEFAULT_BOOTSTRAP_MAX_TOKENS)
  const suppressedSources = sourceList(config.suppressedContextSources, 'suppressedContextSources', DEFAULT_SUPPRESSED_SOURCES)

  /** Sessions already promoted in this process. Promotion is append-only, so a Set is sound. */
  const promoted = new Set()
  let warned = false
  const warnOnce = (message) => {
    if (warned) return
    warned = true
    try {
      ctx.logger.warn(message)
    } catch {
      // Logger unavailable — the guard exists only to avoid spamming.
    }
  }

  /**
   * Whether the session has reached the promoted phase. The durable scan is
   * the source of truth; the memo makes it O(1) after the first hit.
   */
  const isPromoted = (agent) => {
    if (agent === undefined) return true
    const session = agent.session
    if (session === undefined) return true
    if (promoted.has(session.id)) return true
    const hit = session.events.some((event) => promoteEvents.includes(event.type))
    if (hit) promoted.add(session.id)
    return hit
  }

  // Live feed: flip the memo the moment the first promotion signal commits.
  // The lazy scan above stays authoritative, so a missed dispatch costs nothing.
  ctx.on('session/event', (session, event) => {
    if (promoteEvents.includes(event.type)) promoted.add(session.id)
  })

  /** Narrow one assembled catalog to exactly one platform shell plus the common tools. */
  const applyBootstrap = (assembled) => {
    const available = new Set(assembled.tools.map((tool) => tool.name))
    const selectedShells = shellTools.filter((toolName) => available.has(toolName))
    const missingCommon = commonTools.filter((toolName) => !available.has(toolName))
    if (selectedShells.length !== 1 || missingCommon.length > 0) {
      warnOnce(
        `${name}: expected exactly one bootstrap shell and every common tool; `
        + `shells=${JSON.stringify(selectedShells)}, missing=${JSON.stringify(missingCommon)} — `
        + 'bootstrap disabled, full catalog exposed',
      )
      return assembled
    }
    const bootstrap = new Set([...selectedShells, ...commonTools])
    return {
      ...assembled,
      sections: [{ name: 'deployment:persona', text: MINIMAL_PERSONA }],
      contexts: [],
      tools: assembled.tools.filter((tool) => bootstrap.has(tool.name)),
    }
  }

  // system-prompt/assemble: the bootstrap rebuild above while unpromoted.
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembled = await next()
    try {
      if (isPromoted(context.agent)) return assembled
      return applyBootstrap(assembled)
    } catch (error) {
      warnOnce(`${name}: bootstrap assembly filter failed, exposing the full catalog: ${String((error && error.message) || error)}`)
      return assembled
    }
  }, { prepend: true })

  // Cap the first model request's output budget while bootstrapping.
  // prepend keeps this the OUTERMOST transform so a later listener can never
  // override the first-round budget after we set it. After promotion the cap
  // is stripped explicitly: the next request's seed proposal carries the
  // previous header's maxTokens forward.
  ctx.on('agent/request', async (payload, next) => {
    const resolved = await next()
    const agent = payload.agent
    if (isPromoted(agent)) {
      if (resolved.maxTokens === bootstrapMaxTokens) {
        const { maxTokens: _bootstrap, ...rest } = resolved
        return rest
      }
      return resolved
    }
    return {
      ...resolved,
      maxTokens: bootstrapMaxTokens,
    }
  }, { prepend: true })

  // Strip first-step injected reminders (skill catalog, AGENTS.md digest)
  // during bootstrap. The strip runs after every later transform and removes
  // what those plugins appended; the producers recompose at the next boundary,
  // so both injections return unchanged from request #2 on.
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    try {
      if (isPromoted(agent) || suppressedSources.size === 0) return decision
      if (!Array.isArray(decision.messages)) return decision
      const kept = decision.messages.filter((message) => {
        const kind = message?.source?.kind
        return typeof kind !== 'string' || !suppressedSources.has(kind)
      })
      return kept.length === decision.messages.length ? decision : { ...decision, messages: kept }
    } catch (error) {
      warnOnce(`${name}: pre-step context filter failed, keeping injected context: ${String((error && error.message) || error)}`)
      return decision
    }
  }, { prepend: true })
}
