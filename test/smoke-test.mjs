#!/usr/bin/env node
/**
 * dsh-minimal-anchored-rc6 — zero-dependency smoke test.
 *
 * Usage:
 *   node test/smoke-test.mjs                     # unit assertions on the plugin logic
 *   node test/smoke-test.mjs --session <file>    # verify a real session log (.jsonl or .zstd)
 *   node test/smoke-test.mjs --session <file> --preset minimal-anchored --bootstrap-max-tokens 1024
 *
 * The --session mode asserts the anchor contract against a durable session log:
 *   - the session committed the expected preset;
 *   - header #1: exactly [bash, str_replace_editor], maxTokens = 1024,
 *     system = the Minimal persona sentence;
 *   - a promotion signal (tool/call or assistant/message) exists after header #1;
 *   - header #2: full catalog (> 2 tools), cap released, after the promotion;
 *   - no skill-catalog / agent-instructions injection before promotion.
 * .zstd logs are decompressed through `python3 -m zstandard` when available.
 */
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { apply } from '../minimal-anchor.mjs'

const MINIMAL_PERSONA = 'You are a helpful software engineer assistant.'
const BOOTSTRAP_TOOLS = ['bash', 'str_replace_editor']

let passed = 0
let failed = 0

function check(label, ok, detail = '') {
  if (ok) {
    passed += 1
    console.log(`  ✓ ${label}`)
  } else {
    failed += 1
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
  }
}

function assertThrows(label, fn, pattern) {
  let threw = false
  let message = ''
  try {
    fn()
  } catch (error) {
    threw = true
    message = String((error && error.message) || error)
  }
  check(label, threw && (pattern === undefined || pattern.test(message)), message)
}

/** Minimal mock of the Cordis context surface the plugin touches. */
function makeCtx() {
  const listeners = []
  return {
    listeners,
    on(name, fn, opts = {}) {
      if (opts.prepend) listeners.unshift({ name, fn, opts })
      else listeners.push({ name, fn, opts })
      return () => {}
    },
    logger: { warn() {} },
    listen(name) {
      return listeners.filter((l) => l.name === name).map((l) => l.fn)
    },
  }
}

function makeAgent(id = 's1') {
  const events = []
  const session = { id, events }
  return { session }
}

async function runUnitTests() {
  console.log('unit: plugin logic')
  const VALID = {
    shellTools: ['bash'],
    commonTools: ['str_replace_editor'],
    promoteOn: 'either',
    bootstrapMaxTokens: 1024,
    suppressedContextSources: ['agent-instructions', 'skill-catalog'],
  }
  const assembledFull = {
    sections: [{ name: 'deployment:persona', text: 'full persona' }],
    contexts: [{ name: 'ctx', text: 'context' }],
    tools: [
      { name: 'bash' },
      { name: 'str_replace_editor' },
      { name: 'edit' },
      { name: 'web_search' },
    ],
    variables: {},
  }

  // ── config validation ──────────────────────────────────────────────────
  const ctx0 = makeCtx()
  apply(ctx0, VALID)
  check('valid config applies', true)
  assertThrows('invalid promoteOn rejected', () => apply(makeCtx(), { ...VALID, promoteOn: 'nope' }), /promoteOn/)
  assertThrows('empty shellTools rejected', () => apply(makeCtx(), { ...VALID, shellTools: [] }), /shellTools/)
  assertThrows('non-positive bootstrapMaxTokens rejected', () => apply(makeCtx(), { ...VALID, bootstrapMaxTokens: 0 }), /bootstrapMaxTokens/)
  assertThrows('bad suppressedContextSources rejected', () => apply(makeCtx(), { ...VALID, suppressedContextSources: ['x', 42] }), /suppressedContextSources/)

  // ── bootstrap narrows the assembly ─────────────────────────────────────
  const ctx1 = makeCtx()
  apply(ctx1, VALID)
  const assemble = ctx1.listen('system-prompt/assemble')[0]
  const fresh = makeAgent('fresh')
  const narrowed = await assemble({}, { agent: fresh }, async () => assembledFull)
  check('bootstrap tools narrowed to the Minimal pair',
    narrowed.tools.length === 2
    && narrowed.tools.map((t) => t.name).join(',') === BOOTSTRAP_TOOLS.join(','),
    narrowed.tools.map((t) => t.name).join(','))
  check('bootstrap system prompt is the Minimal sentence',
    narrowed.sections.length === 1 && narrowed.sections[0].text === MINIMAL_PERSONA)
  check('bootstrap contexts emptied', narrowed.contexts.length === 0)

  // promoted session: untouched
  const promotedAgent = makeAgent('promoted')
  promotedAgent.session.events.push({ type: 'tool/call' })
  const untouched = await assemble({}, { agent: promotedAgent }, async () => assembledFull)
  check('promoted assembly passes through untouched',
    untouched.tools.length === 4 && untouched.sections[0].text === 'full persona')

  // missing bootstrap tool: degrade to full catalog
  const ctxDeg = makeCtx()
  apply(ctxDeg, VALID)
  const assembleDeg = ctxDeg.listen('system-prompt/assemble')[0]
  const degraded = await assembleDeg({}, { agent: makeAgent('deg') }, async () => ({
    ...assembledFull,
    tools: [{ name: 'bash' }],
  }))
  check('missing bootstrap tool degrades to full catalog', degraded.tools.length === 1)

  // ── request cap ────────────────────────────────────────────────────────
  const ctx2 = makeCtx()
  apply(ctx2, VALID)
  const request = ctx2.listen('agent/request')[0]
  const capped = await request({ agent: makeAgent('cap') }, async () => ({ provider: 'p', model: 'm', maxTokens: 256000 }))
  check('first request capped at 1024', capped.maxTokens === 1024, String(capped.maxTokens))
  const stripped = await request({ agent: promotedAgent }, async () => ({ provider: 'p', model: 'm', maxTokens: 1024 }))
  check('promoted request strips the injected cap', stripped.maxTokens === undefined, String(stripped.maxTokens))
  const kept = await request({ agent: promotedAgent }, async () => ({ provider: 'p', model: 'm', maxTokens: 65536 }))
  check('promoted request keeps other budgets', kept.maxTokens === 65536)

  // ── pre-step context strip ─────────────────────────────────────────────
  const ctx3 = makeCtx()
  apply(ctx3, VALID)
  const preStep = ctx3.listen('agent/pre-step')[0]
  const messages = [
    { source: { kind: 'skill-catalog' } },
    { source: { kind: 'agent-instructions' } },
    { source: { kind: 'user' } },
  ]
  const strippedMsgs = await preStep({ agent: makeAgent('ps') }, async () => ({ kind: 'enter', messages }))
  check('bootstrap strips auto-injected context',
    strippedMsgs.messages.length === 1 && strippedMsgs.messages[0].source.kind === 'user')
  const keptMsgs = await preStep({ agent: promotedAgent }, async () => ({ kind: 'enter', messages }))
  check('promoted step keeps injected context', keptMsgs.messages.length === 3)
  const rejected = await preStep({ agent: makeAgent('ps2') }, async () => ({ kind: 'reject' }))
  check('rejected decision passes through', rejected.kind === 'reject')

  // ── live promotion via session/event ───────────────────────────────────
  const ctx4 = makeCtx()
  apply(ctx4, VALID)
  const onEvent = ctx4.listen('session/event')[0]
  const request4 = ctx4.listen('agent/request')[0]
  const liveAgent = makeAgent('live')
  onEvent(liveAgent.session, { type: 'assistant/message' })
  const liveCapped = await request4({ agent: liveAgent }, async () => ({ provider: 'p', model: 'm', maxTokens: 1024 }))
  check('session/event flips promotion without a durable scan', liveCapped.maxTokens === undefined, String(liveCapped.maxTokens))
}

function loadEvents(path) {
  let text
  if (path.endsWith('.zstd')) {
    const script = [
      'import sys, zstandard',
      'dctx = zstandard.ZstdDecompressor()',
      'with open(sys.argv[1], "rb") as f:',
      '    sys.stdout.buffer.write(dctx.stream_reader(f).read())',
    ].join('\n')
    const proc = spawnSync('python3', ['-c', script, path], { maxBuffer: 256 * 1024 * 1024, encoding: 'utf-8' })
    if (proc.status !== 0 || proc.error) {
      console.log(`  ! 无法解压 ${path}:需要 python3 + zstandard(或先手动解压为 .jsonl)`)
      process.exit(2)
    }
    text = proc.stdout
  } else {
    text = readFileSync(path, 'utf-8')
  }
  const events = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      events.push(JSON.parse(trimmed))
    } catch {
      // storage rows and stray lines are skipped silently
    }
  }
  return events
}

function runSessionCheck(path, preset, bootstrapMaxTokens) {
  console.log(`session: ${path}`)
  const events = loadEvents(path)
  const seqOf = new Map()
  for (const ev of events) if (typeof ev.seq === 'number') seqOf.set(ev.seq, ev)

  const selected = events.find((ev) => ev.type === 'agent-preset/selected')
  check('session committed the expected preset',
    !!selected && selected.data?.agentPreset === preset,
    selected ? selected.data?.agentPreset : 'no agent-preset/selected event')

  const headers = [...seqOf.entries()].filter(([, ev]) => ev.type === 'request/header').sort((a, b) => a[0] - b[0])
  check('at least two request headers exist', headers.length >= 2, `found ${headers.length}`)
  if (headers.length !== 2) console.log(`  ! headers: ${headers.length}(预期恰好 2;更多可能来自会话中切换模型/推理参数)`)

  const [h1seq, h1ev] = headers[0] ?? [undefined, undefined]
  const [h2seq, h2ev] = headers[1] ?? [undefined, undefined]
  const h1 = h1ev?.data?.header ?? {}
  const h2 = h2ev?.data?.header ?? {}
  const names1 = (h1.tools ?? []).map((t) => t.name)
  const names2 = (h2.tools ?? []).map((t) => t.name)

  check('header #1 tools are exactly the Minimal pair',
    names1.length === 2 && names1.join(',') === BOOTSTRAP_TOOLS.join(','),
    names1.join(','))
  check('header #1 system is the Minimal sentence',
    h1.system === MINIMAL_PERSONA,
    JSON.stringify(String(h1.system).slice(0, 60)))
  check('header #1 maxTokens is the bootstrap cap',
    h1.config?.maxTokens === bootstrapMaxTokens,
    String(h1.config?.maxTokens))

  const promotionSeq = [...seqOf.keys()]
    .filter((s) => s > (h1seq ?? -1) && ['tool/call', 'assistant/message'].includes(seqOf.get(s).type))
    .sort((a, b) => a - b)[0]
  check('promotion signal exists after header #1',
    promotionSeq !== undefined,
    promotionSeq === undefined ? 'no tool/call or assistant/message after header #1' : `seq ${promotionSeq}`)

  check('header #2 unlocks the full catalog',
    !!h2ev && names2.length > 2,
    names2.join(',').slice(0, 80))
  check('header #2 releases the bootstrap cap',
    !!h2ev && h2.config?.maxTokens !== bootstrapMaxTokens,
    String(h2.config?.maxTokens))
  check('header #2 comes after the promotion',
    !!h2ev && promotionSeq !== undefined && h2seq > promotionSeq,
    `header2 seq=${h2seq}, promotion seq=${promotionSeq}`)

  let injectedBefore = 0
  let injectedAfter = 0
  for (const [s, ev] of seqOf) {
    if (ev.type !== 'user/message') continue
    const kind = ev.data?.source?.kind ?? ev.data?.message?.source?.kind
    if (kind !== 'skill-catalog' && kind !== 'agent-instructions') continue
    if (s < (promotionSeq ?? 0)) injectedBefore += 1
    else injectedAfter += 1
  }
  check('no auto-injected context before promotion', injectedBefore === 0, `${injectedBefore} message(s)`)
  console.log(`  ! 晋升后注入消息数: ${injectedAfter}(为 0 时通常意味着工作区无 AGENTS.md 或技能目录为空)`)

  console.log(`  ! header #1 seq=${h1seq} (${h1ev?.data?.reason}), header #2 seq=${h2seq} (${h2ev?.data?.reason})`)
  console.log(`  ! 晋升后目录 (${names2.length}): ${names2.join(', ')}`)
}

async function main() {
  const args = process.argv.slice(2)
  const sessionIdx = args.indexOf('--session')
  const presetIdx = args.indexOf('--preset')
  const capIdx = args.indexOf('--bootstrap-max-tokens')
  const preset = presetIdx >= 0 ? args[presetIdx + 1] : 'minimal-anchored'
  const cap = capIdx >= 0 ? Number(args[capIdx + 1]) : 1024

  await runUnitTests()
  if (sessionIdx >= 0 && args[sessionIdx + 1]) {
    console.log()
    runSessionCheck(args[sessionIdx + 1], preset, cap)
  }

  console.log()
  console.log(`结果: ${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
