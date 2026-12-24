#!/usr/bin/env node
/**
 * Contract audit for this plugin's *borrowed* pi-ai dependency.
 *
 * `@earendil-works/pi-ai` and `@deepseek-ai/dsh-llm-pi-ai` are deliberately
 * absent from package.json: their versions belong to the host, and the catalog
 * must describe the running host rather than the build this plugin was written
 * against. The cost of that choice is that nothing in the toolchain notices
 * when either package changes shape — so this script is the notice.
 *
 * Run it after every host upgrade, pinned to the tree being adapted so a
 * stale install cannot answer in its place:
 *
 *     npm run audit:pi-ai -- --host <dsh checkout>
 *
 * Without `--host` the run follows the plugin's own runtime anchors, which on
 * a developer machine can reach an older installed generation; it then
 * reports that generation's drift instead of the target's.
 *
 * It re-derives, from the installed packages, the four things a version bump
 * can silently break:
 *
 *   1. which pi-ai copies exist on this host, and which one the host loads
 *   2. the host's *offered* compat switches vs ours — a withdrawn switch is
 *      REFUSED when a model row carrying it is saved, not ignored
 *   3. the host's thinking-format list vs ours
 *   4. the level-map mapping: catalog → our `reasoningEfforts` → back through
 *      the host's own resolution rule, compared by observable behaviour
 *      inside the levels the host's official editor offers (its protocol
 *      rules narrow gemini to five levels-only entries)
 *
 * Checks that cannot be performed (a package missing, a structure this script
 * no longer recognizes) are reported as FAIL rather than skipped: a silently
 * skipped check is the failure mode this whole exercise is about.
 *
 * Exit code 1 when any check fails, so it can gate a release.
 */

import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Host tree named by `--host`, when given.
 *
 * The default resolution follows the plugin's own runtime path, which on a
 * developer machine can reach an older installed generation than the one the
 * session runs. `--host <checkout|package-dir>` pins the audit to the tree
 * being adapted, so a stale install cannot answer in its place.
 * @returns the absolute path, or undefined when the flag is absent.
 */
function hostArg() {
  const index = process.argv.indexOf('--host')
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  return value !== undefined && value.length > 0 ? resolve(value) : undefined
}

const hostDir = hostArg()

/**
 * The llm-pi-ai sources a host tree can offer, most authoritative first: a
 * checkout keeps `src/catalog.ts`, an installed tree keeps the bundle.
 * @param host - the `--host` directory.
 * @returns candidate file paths.
 */
function hostSources(host) {
  return [
    join(host, 'packages', 'llm', 'llm-pi-ai', 'src', 'catalog.ts'),
    join(host, 'src', 'catalog.ts'),
    join(host, 'lib', 'index.js'),
  ]
}

/**
 * The llm-pi-ai package manifest of a host tree.
 * @param host - the `--host` directory (checkout root or package directory).
 * @returns the parsed manifest, or undefined when neither layout has one.
 */
function hostManifest(host) {
  for (const candidate of [
    join(host, 'packages', 'llm', 'llm-pi-ai', 'package.json'),
    join(host, 'package.json'),
  ]) {
    if (!existsSync(candidate)) continue
    try {
      return JSON.parse(readFileSync(candidate, 'utf8'))
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Whether a version satisfies a bare caret range, ignoring prerelease tags.
 *
 * The catalog data and the host that serves it must come from the same pi-ai
 * generation; a version below the host's own floor means the reader followed
 * a stale copy. Exact prerelease semantics do not matter here — only whether
 * the data is the host's.
 * @param version - the version read from the installed package.
 * @param range - the host's declared requirement (for example `^1.9.0`).
 * @returns false only when both parse and the version falls below the range.
 */
function satisfiesCaret(version, range) {
  const expected = /^\^(\d+)\.(\d+)\.(\d+)/.exec(range)
  const actual = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (expected === null || actual === null) return true
  const major = Number(expected[1])
  const minor = Number(expected[2])
  const patch = Number(expected[3])
  const actualMajor = Number(actual[1])
  const actualMinor = Number(actual[2])
  const actualPatch = Number(actual[3])
  if (actualMajor !== major) return false
  if (actualMinor !== minor) return actualMinor > minor
  return actualPatch >= patch
}
/** @type {{ level: 'FAIL'|'WARN'|'PASS', text: string }[]} */
const findings = []
const pass = text => findings.push({ level: 'PASS', text })
const warn = text => findings.push({ level: 'WARN', text })
const fail = text => findings.push({ level: 'FAIL', text })

// ---------------------------------------------------------------------------
// Locate the installed packages
// ---------------------------------------------------------------------------

/** Profile-scoped resolution anchors, most authoritative first. */
function resolutionAnchors() {
  const anchors = []
  const dshHome = process.env.DSH_HOME
  if (dshHome !== undefined && dshHome.length > 0) {
    try {
      for (const entry of readdirSync(join(dshHome, 'profiles'), { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          anchors.push(join(dshHome, 'profiles', entry.name, 'node_modules', 'dsh-model-extension', 'lib', 'index.js'))
        }
      }
    } catch { /* no profiles dir */ }
    anchors.push(join(dshHome, 'profiles', 'node_modules', 'dsh-model-extension', 'lib', 'index.js'))
    anchors.push(join(dshHome, 'node_modules', 'dsh-model-extension', 'lib', 'index.js'))
  }
  anchors.push(fileURLToPath(import.meta.url))
  return anchors
}

/** Resolve the host adapter package directory, or undefined. */
function adapterPackageDir() {
  for (const anchor of resolutionAnchors()) {
    try {
      const require = createRequire(anchor)
      return dirname(dirname(require.resolve('@deepseek-ai/dsh-llm-pi-ai')))
    } catch { /* next anchor */ }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Source extraction helpers (the host exports neither list, so they are read
// out of its shipped bundle)
// ---------------------------------------------------------------------------

/** Slice a balanced `{...}` starting at an opening brace. */
function sliceBalanced(source, openIndex) {
  let depth = 0
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(openIndex, i + 1)
    }
  }
  return undefined
}

/**
 * Extract a `const NAME = { ... }` object literal by name. The optional type
 * annotation is what separates the host's source (`const X: Readonly<...> =`)
 * from its bundle (`const X =`); both forms are audited.
 */
function extractBlock(source, name) {
  const match = new RegExp(`const ${name}(?:\\s*:[^=]+)?\\s*=\\s*\\{`).exec(source)
  if (match === null) return undefined
  return sliceBalanced(source, match.index + match[0].length - 1)
}

/** Field names marked `"offer"` (bundle) or `'offer'` (source) inside one gate block. */
function offersIn(block) {
  if (block === undefined) return []
  return [...block.matchAll(/([\w-]+)["']?\s*:\s*["']offer["']/g)].map(m => m[1])
}

/** Every protocol a compat gate can be re-derived for, in one fixed order. */
const COMPAT_PROTOCOLS = [
  'openai-completions',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'anthropic-messages',
  'bedrock-converse-stream',
  'mistral-conversations',
  'google-generative-ai',
  'google-vertex',
]

/**
 * The offered fields of one protocol compat gate, from the bundle form that
 * inlines each gate object or the source form that names a gate constant.
 * @param source - the adapter bundle or `src/catalog.ts`.
 * @param protocol - the wire protocol.
 * @returns the offered field names; empty when the protocol has no gate.
 */
function gateOffers(source, protocol) {
  const gates = extractBlock(source, 'COMPAT_GATES')
  if (gates === undefined) return []
  const quoted = protocol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`['"]${quoted}['"]\\s*:\\s*`).exec(gates)
  if (match === null) return []
  const valueStart = match.index + match[0].length
  if (gates[valueStart] === '{') return offersIn(sliceBalanced(gates, valueStart))
  const named = /^([A-Za-z_$][\w$]*)/.exec(gates.slice(valueStart))
  return named === null ? [] : offersIn(extractBlock(source, named[1]))
}

/**
 * The host's `SUPPORTED_THINKING_FORMATS` list, from the bundle form that
 * derives it from an inline object or the source form that names
 * `THINKING_FORMAT_GATE`.
 * @param source - the adapter bundle or `src/catalog.ts`.
 * @returns the format names.
 */
function runtimeThinkingFormats(source) {
  const inline = source.indexOf('const SUPPORTED_THINKING_FORMATS = Object.keys({')
  const block = inline >= 0
    ? sliceBalanced(source, source.indexOf('{', inline))
    : extractBlock(source, 'THINKING_FORMAT_GATE')
  if (block === undefined) return []
  return [...block.matchAll(/([\w-]+)["']?\s*:\s*true/g)].map(m => m[1])
}

/** Compare two string lists and describe the difference. */
function diffSets(expected, actual) {
  const a = new Set(expected)
  const b = new Set(actual)
  return {
    missing: [...a].filter(x => !b.has(x)),
    extra: [...b].filter(x => !a.has(x)),
  }
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const catalogModule = await import(
  pathToFileURL(join(projectRoot, 'src/pi-ai-catalog.ts')).href
)
const metaModule = await import(
  pathToFileURL(join(projectRoot, 'src/client/extension-meta.ts')).href
)
const prefillModule = await import(
  pathToFileURL(join(projectRoot, 'src/client/models-plus/prefill.ts')).href
)

console.log('=== 1. pi-ai copies on this host ===')
const catalog = await catalogModule.piAiCatalog()
const copies = catalogModule.piAiCopies()
if (copies.length === 0) {
  fail('no @earendil-works/pi-ai package found at all — the plugin will fall back to models.dev only')
} else {
  for (const copy of copies) {
    console.log(`   ${copy.version ?? '(unknown version)'}  ${copy.dir}`)
  }
  if (catalog?.generatedAt !== undefined) console.log(`   catalog snapshot: ${catalog.generatedAt}`)
  if (copies.length > 1) {
    // The reader raises this itself (see the diagnostics below) — the listing
    // above is the detail behind that warning, not a second finding.
    console.log('   (more than one copy — see the reader diagnostics below)')
  } else {
    pass('exactly one copy')
  }
}

if (catalog === undefined) {
  fail(`the reader returned no catalog: ${catalogModule.piAiUnavailableReason() ?? 'no reason reported'}`)
} else {
  const { diagnostics } = catalog
  if (diagnostics.resolvedVia !== 'adapter') {
    fail(`resolution fell back to a guessed path (${diagnostics.resolvedVia}) — values may not match the running host`)
  } else {
    pass('resolved through the host adapter, so the data describes the running host')
  }
  if (diagnostics.warnings.length > 0) {
    for (const text of diagnostics.warnings) warn(text)
  } else {
    pass('the reader reported no drift warnings')
  }
  console.log(`   ${String(catalog.models.length)} models, pi-ai ${catalog.piAiVersion ?? '(unknown)'}`)
}

if (hostDir !== undefined) {
  const hostPkg = hostManifest(hostDir)
  if (hostPkg === undefined) {
    fail(`--host ${hostDir}: no llm-pi-ai package.json found, so its pi-ai generation cannot be checked`)
  } else {
    const expected = hostPkg.dependencies?.['@earendil-works/pi-ai']
    console.log(`   host llm-pi-ai ${hostPkg.version ?? '(unknown version)'}, pi-ai requirement ${typeof expected === 'string' ? expected : '(none)'}`)
    if (catalog?.piAiVersion !== undefined && typeof expected === 'string' && !satisfiesCaret(catalog.piAiVersion, expected)) {
      warn(`the catalog came from pi-ai ${catalog.piAiVersion}, which does not satisfy the host requirement ${expected} — the data describes another generation`)
    }
  }
}

// ---------------------------------------------------------------------------

console.log('\n=== 2. compat switches offered by the host vs ours ===')
let adapterSource
if (hostDir !== undefined) {
  const chosen = hostSources(hostDir).find(candidate => existsSync(candidate))
  if (chosen === undefined) {
    fail(`--host ${hostDir} holds no llm-pi-ai source or bundle; the compat gate cannot be re-derived`)
  } else {
    try {
      adapterSource = readFileSync(chosen, 'utf8')
      console.log(`   host source: ${chosen}`)
    } catch (error) {
      fail(`could not read the host source: ${error.message}`)
    }
  }
} else {
  const adapterDir = adapterPackageDir()
  if (adapterDir === undefined) {
    fail('@deepseek-ai/dsh-llm-pi-ai could not be resolved; the compat gate cannot be re-derived')
  } else {
    try {
      adapterSource = readFileSync(join(adapterDir, 'lib', 'index.js'), 'utf8')
    } catch (error) {
      fail(`could not read the adapter bundle: ${error.message}`)
    }
  }
}

if (adapterSource !== undefined) {
  const ours = metaModule.COMPAT_FIELDS
  let compared = 0
  for (const protocol of COMPAT_PROTOCOLS) {
    const runtime = gateOffers(adapterSource, protocol)
    const mine = ours[protocol] ?? []
    if (runtime.length === 0) {
      if (mine.length > 0) fail(`${protocol}: we offer ${mine.join(", ")} but the host defines no gate for this protocol`)
      continue
    }
    compared += 1
    const { missing, extra } = diffSets(runtime, mine)
    if (extra.length > 0) {
      // We would write a switch the host refuses — resolution of the route fails.
      fail(`${protocol}: we offer ${extra.join(", ")} but the host withholds them (a saved row would be REFUSED)`)
    }
    if (missing.length > 0) {
      warn(`${protocol}: the host offers ${missing.join(", ")} and we do not — prefills will leave them to inheritance`)
    }
    if (extra.length === 0 && missing.length === 0) pass(`${protocol}: ${String(runtime.length)} switches match`)
  }
  for (const protocol of Object.keys(ours)) {
    if (!COMPAT_PROTOCOLS.includes(protocol)) {
      warn(`${protocol}: our field set is not audited — add it to COMPAT_PROTOCOLS`)
    }
  }
  if (compared === 0) fail('no compat gate could be re-derived from the source (structure changed?)')
}

// ---------------------------------------------------------------------------

console.log('\n=== 3. thinking formats vs ours ===')
if (adapterSource !== undefined) {
  const runtime = runtimeThinkingFormats(adapterSource)
  if (runtime.length === 0) {
    fail('the host thinking-format list could not be re-derived (structure changed?)')
  } else {
    const { missing, extra } = diffSets(runtime, metaModule.THINKING_FORMATS)
    if (extra.length > 0) fail(`we offer ${extra.join(', ')} but the host does not accept them`)
    if (missing.length > 0) warn(`the host accepts ${missing.join(', ')} and we do not offer them`)
    if (extra.length === 0 && missing.length === 0) pass(`${String(runtime.length)} formats match`)
  }
}

// ---------------------------------------------------------------------------

console.log('\n=== 4. level-map round trip (catalog -> our dict -> back) ===')
if (catalog === undefined) {
  fail('skipped: no catalog to check')
} else {
  const LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

  /** The host's resolveModelReasoning, level-map half. */
  const toMap = (efforts) => {
    const map = {}
    for (const level of LEVELS) {
      const wire = efforts[level]
      if (wire === undefined) map[level] = null
      else if (wire !== null) map[level] = wire
    }
    return map
  }
  /** pi-ai's getSupportedThinkingLevels. */
  const supported = (model) => {
    if (!model.reasoning) return ['off']
    return LEVELS.filter((level) => {
      const mapped = model.thinkingLevelMap?.[level]
      if (mapped === null) return false
      if (level === 'xhigh' || level === 'max') return mapped !== undefined
      return true
    })
  }
  /** The spelling the host's per-protocol fallback ends up sending. */
  const wireFor = (map, level, api) => {
    const mapped = map?.[level]
    if (mapped !== undefined && mapped !== null) return mapped
    if (api === 'anthropic-messages' || api === 'bedrock-converse-stream') {
      return level === 'minimal' ? 'low' : level
    }
    if (api === 'mistral-conversations') return 'high'
    return level
  }

  // The host's UI layer narrows a saved dict before the llm seam sees it: for
  // `google-generative-ai` the official editor offers exactly five levels and
  // sends each under its own name (ui-settings-models protocol-rules.ts).
  // pi-ai 1.5.2 catalog data exposes the seam-level truth (absent `off` counts
  // as supported; gemma-4 spells minimal as "MINIMAL"), which the seam itself
  // converts via toGoogleThinkingLevel. Judge the round trip inside the space
  // the official editor writes, mirroring that protocol rule.
  const GEMINI_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh']
  /** The levels the host's official editor offers for one protocol. */
  const uiLevels = (levels, api) =>
    api === 'google-generative-ai' ? levels.filter((l) => GEMINI_LEVELS.includes(l)) : levels
  /** The wire value the official editor writes: gemini is levels-only. */
  const uiWireFor = (map, level, api) =>
    api === 'google-generative-ai' ? level : wireFor(map, level, api)

  let levelMismatch = 0
  let wireMismatch = 0
  const samples = []
  for (const model of catalog.models) {
    const before = { reasoning: model.reasoning === true, thinkingLevelMap: model.thinkingLevelMap }
    const efforts = prefillModule.reasoningEffortsFrom(model.thinkingLevelMap, model.api, model.reasoning === true)
    const after = {
      reasoning: efforts !== false,
      thinkingLevelMap: efforts === false ? undefined : toMap(efforts),
    }
    const sBefore = uiLevels(supported(before), model.api)
    const sAfter = uiLevels(supported(after), model.api)
    if (sBefore.join(',') !== sAfter.join(',')) {
      levelMismatch += 1
      if (samples.length < 5) {
        samples.push(`LEVEL ${model.provider}/${model.id} (${model.api}) [${sBefore.join(',')}] -> [${sAfter.join(',')}]`)
      }
      continue
    }
    for (const level of sBefore) {
      const wb = uiWireFor(before.thinkingLevelMap, level, model.api)
      const wa = uiWireFor(after.thinkingLevelMap, level, model.api)
      if (wb !== wa) {
        wireMismatch += 1
        if (samples.length < 5) {
          samples.push(`WIRE  ${model.provider}/${model.id} level=${level}: ${JSON.stringify(wb)} -> ${JSON.stringify(wa)}`)
        }
        break
      }
    }
  }
  if (levelMismatch === 0 && wireMismatch === 0) {
    pass(`all ${String(catalog.models.length)} catalog models map losslessly`)
  } else {
    fail(`${String(levelMismatch)} level-set and ${String(wireMismatch)} spelling mismatches`)
    samples.forEach(s => console.log(`   ${s}`))
  }
}

// ---------------------------------------------------------------------------

console.log('\n=== findings ===')
for (const { level, text } of findings) {
  const mark = level === 'PASS' ? '  ok ' : level === 'WARN' ? '  !! ' : ' FAIL'
  console.log(`${mark} ${text}`)
}
const failures = findings.filter(f => f.level === 'FAIL').length
const warnings = findings.filter(f => f.level === 'WARN').length
console.log(`\n${String(failures)} failure(s), ${String(warnings)} warning(s)`)
process.exit(failures > 0 ? 1 : 0)
