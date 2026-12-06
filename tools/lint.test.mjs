// Tests for tools/lint.mjs, run by `node --test`.
//
// Bad inputs are assembled from fragments at runtime. lint.mjs scans every
// tracked .mjs file (this one included) with its privacy rules, so a literal
// machine path or vendor name here would fail the very gate under test.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { scanText, checkFrontmatter, parseFrontmatter, checkManifests, checkEvalResults, checkTriggerSets, checkEditionPairs, longestSharedRun, editionOf } from './lint.mjs'

const LINT = join(dirname(fileURLToPath(import.meta.url)), 'lint.mjs')
const DESC = 'Use when a build keeps failing and you need a method for narrowing the cause.'

const VENDOR = ['Run this in ', 'Claude', ' ', 'Code', ' and wait.'].join('')
const DRIVE = ['Open ', 'C', ':\\', 'Users', '\\someone', '\\notes.txt', ' first.'].join('')
const EMAIL = ['Ask ', 'jane.doe', '@', 'protonmail', '.com', ' for access.'].join('')
const TOKEN = ['Export GH_TOKEN=', 'ghp', '_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('')

const errorRules = (text) => scanText(text).filter((f) => f.severity === 'error').map((f) => f.rule)

test('scanText flags vendor names, machine paths, emails and tokens', () => {
  assert.ok(errorRules(VENDOR).includes('agent-specific'))
  assert.ok(errorRules(DRIVE).includes('abs-windows-path'))
  assert.ok(errorRules(EMAIL).includes('email-address'))
  assert.ok(errorRules(TOKEN).includes('known-token-shape'))
})

test('scanText passes ordinary portable prose', () => {
  assert.deepEqual(errorRules('Place the cursor at the end of the line, then open a browser tool.'), [])
  assert.deepEqual(errorRules('Contact support@example.com for the schema.'), [])
})

test('inline allow needs a real reason', () => {
  const quoted = 'grep redacted_' + 'thinking .'
  assert.deepEqual(errorRules('<!-- skills-lint-allow reasoning-trace-marker: teaching the grep -->\n' + quoted), [])
  assert.ok(errorRules('<!-- skills-lint-allow reasoning-trace-marker: -->\n' + quoted).includes('reasoning-trace-marker'))
})

test('frontmatter: malformed or missing is an error, conformant is clean', () => {
  const rules = (fm, dir) => checkFrontmatter(fm, dir, '').filter((f) => f.severity === 'error').map((f) => f.rule)
  assert.deepEqual(rules(null, 'a-skill'), ['frontmatter-missing'])
  assert.ok(rules({ description: DESC }, 'a-skill').includes('frontmatter-name'))
  assert.ok(rules({ name: 'a-skill' }, 'a-skill').includes('frontmatter-description'))
  assert.ok(rules({ name: 'Bad_Name', description: DESC }, 'Bad_Name').includes('spec-name-charset'))
  assert.ok(rules({ name: 'a-skill', description: DESC }, 'other-dir').includes('frontmatter-name-mismatch'))
  assert.deepEqual(rules({ name: 'a-skill', description: DESC }, 'a-skill'), [])
})

test('parseFrontmatter reads a block and rejects text without one', () => {
  assert.deepEqual(parseFrontmatter('---\nname: x\ndescription: y\n---\nbody'), { name: 'x', description: 'y' })
  assert.equal(parseFrontmatter('no frontmatter here'), null)
})

test('checkManifests: good passes, reserved name and traversal fail', () => {
  const plugin = { name: 'craft', description: 'd' }
  const market = { name: 'mkt', owner: { name: 'o' }, plugins: [{ name: 'craft', source: './' }] }
  const errs = (i) => checkManifests(i).filter((f) => f.severity === 'error').map((f) => f.rule)
  assert.deepEqual(errs({ plugin, marketplace: market }), [])
  assert.ok(errs({ plugin, marketplace: { ...market, name: 'org' } }).includes('manifest-marketplace-name-reserved'))
  assert.ok(errs({ plugin, marketplace: { ...market, plugins: [{ name: 'craft', source: '../x' }] } }).includes('manifest-entry-traversal'))
})

// End to end: the real CLI against throwaway repos. lint.mjs derives its root
// from its own location, so it is copied next to the fixture skills.
const fullTriggerSet = (name) => ({
  skill_name: name,
  note: 'fixture',
  queries: [true, true, true, false, false, false].map((should_trigger, i) => ({ query: 'q' + i, should_trigger })),
})

function runLint(skills, { skipTriggers = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'skills-lint-e2e-'))
  try {
    // lint.mjs fails closed when it cannot list the repo's files, so the
    // fixture has to be a real repository, not just a folder.
    const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    mkdirSync(join(dir, 'tools'))
    copyFileSync(LINT, join(dir, 'tools', 'lint.mjs'))
    mkdirSync(join(dir, '.claude-plugin'))
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'craft', description: 'd' }))
    writeFileSync(join(dir, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({ name: 'mkt', owner: { name: 'o' }, plugins: [{ name: 'craft', source: './' }] }))
    for (const [name, content] of Object.entries(skills)) {
      mkdirSync(join(dir, 'skills', name), { recursive: true })
      writeFileSync(join(dir, 'skills', name, 'SKILL.md'), content)
      if (!skipTriggers) {
        mkdirSync(join(dir, 'evals', name), { recursive: true })
        writeFileSync(join(dir, 'evals', name, 'triggers.json'), JSON.stringify(fullTriggerSet(name)))
      }
    }
    return spawnSync(process.execPath, [join(dir, 'tools', 'lint.mjs')], { cwd: dir, encoding: 'utf8' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const skillMd = (name, body) => `---\nname: ${name}\ndescription: ${DESC}\n---\n# ${name}\n\n${body}\n`

test('CLI exits 0 on a clean skill', () => {
  const r = runLint({ 'clean-skill': skillMd('clean-skill', 'Name the capability, not the product.') })
  assert.equal(r.status, 0, r.stdout + r.stderr)
})

test('CLI exits 1 when a SKILL.md names a vendor product', () => {
  const r = runLint({ 'vendor-skill': skillMd('vendor-skill', VENDOR) })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /agent-specific/)
})

test('CLI exits 1 on a leaked machine path', () => {
  const r = runLint({ 'path-skill': skillMd('path-skill', DRIVE) })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /abs-windows-path/)
})

test('CLI exits 1 on malformed frontmatter', () => {
  const r = runLint({ 'broken-skill': '# no frontmatter at all\n\nbody\n' })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /frontmatter-missing/)
})

test('CLI exits 1 when the name does not match its directory', () => {
  const r = runLint({ 'dir-name': skillMd('other-name', 'Fine body.') })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /frontmatter-name-mismatch/)
})

test('CLI exits 1 when a skill has no trigger set', () => {
  const r = runLint({ 'no-triggers': skillMd('no-triggers', 'Fine body.') }, { skipTriggers: true })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /trigger-set-missing/)
})

test('checkTriggerSets requires a file with 3 should-load and 3 should-not entries', () => {
  const sets = (yes, no) => ({
    queries: [...Array(yes).fill(true), ...Array(no).fill(false)].map((should_trigger, i) => ({ query: 'q' + i, should_trigger })),
  })
  const run = (set) => checkTriggerSets({ skills: ['s'], readTriggers: () => set })
  assert.deepEqual(run(sets(3, 3)), [])
  assert.deepEqual(run(sets(5, 4)), [])
  const missing = run(null)
  assert.equal(missing.length, 1)
  assert.equal(missing[0].rule, 'trigger-set-missing')
  assert.equal(missing[0].severity, 'error')
  assert.equal(missing[0].file, 'evals/s/triggers.json')
  assert.equal(run(sets(2, 3)).length, 1)
  assert.equal(run(sets(3, 2)).length, 1)
  assert.equal(run({}).length, 1)
  assert.equal(run({ queries: 'nope' }).length, 1)
})

const triggerSet = (...queries) => ({ queries: queries.map((query) => ({ query, should_trigger: true })) })
const resultFor = (...queries) => ({ report: [{ skill: 's', byQuery: queries.map((query) => ({ query })) }] })
const resultCheck = (files, result, triggers, readme) =>
  checkEvalResults({ files, readResult: () => result, readTriggers: () => triggers, readme }).map((f) => f.why)

test('checkEvalResults passes a result that matches its trigger set', () => {
  assert.deepEqual(resultCheck(['2026-10-07-s-reps3.json'], resultFor('a', 'b'), triggerSet('b', 'a'), ''), [])
})

test('checkEvalResults fails a stale result unless its README row says so', () => {
  const file = '2026-10-07-s-reps3.json'
  const stale = resultCheck([file], resultFor('a', 'old'), triggerSet('a', 'new'), '| s | [results](evals/results/' + file + ') |')
  assert.equal(stale.length, 1)
  assert.match(stale[0], /differ/)
  const noted = '| s | [results](evals/results/' + file + '), measured on an earlier trigger set |'
  assert.deepEqual(resultCheck([file], resultFor('a', 'old'), triggerSet('a', 'new'), noted), [])
})

test('checkEvalResults requires dated result names and per-query records', () => {
  assert.match(resultCheck(['s-reps3.json'], resultFor('a'), triggerSet('a'), '')[0], /YYYY-MM-DD/)
  assert.match(resultCheck(['2026-10-07-s-reps3.json'], {}, triggerSet('a'), '')[0], /per-query/)
  assert.match(resultCheck(['2026-10-07-s-reps3.json'], resultFor('a'), null, '')[0], /triggers\.json/)
})

// Edition pairs. A lens edition must name its core and keep its own trigger.
const TICK = String.fromCharCode(96)
const CORE_DESC = 'Stop a job that reports success and writes nothing. Use when a script ran without error and the file that it should have written is unchanged.'
const lensBody = (core) => '# Lens\n\nLens edition of ' + TICK + core + TICK + '. It is the full version.\n'
const pairRules = (lensDescription, { core = 'full-skill', coreText = '# Full\n' } = {}) => checkEditionPairs({
  skills: [
    { name: 'full-skill', description: CORE_DESC, text: coreText },
    { name: 'short-skill', description: lensDescription, text: lensBody(core) },
  ],
}).map((f) => f.rule)

test('editionOf reads the pairing line and ignores other prose', () => {
  assert.equal(editionOf(lensBody('full-skill')), 'full-skill')
  assert.equal(editionOf('# Full\n\nThis text talks about a lens edition of nothing.\n'), null)
})

test('longestSharedRun ignores case and punctuation', () => {
  assert.deepEqual(longestSharedRun('Use when a script "ran fine"; stop.', 'use when a script ran fine, then go'), ['use', 'when', 'a', 'script', 'ran', 'fine'])
  assert.deepEqual(longestSharedRun('alpha beta', 'gamma delta'), [])
})

test('checkEditionPairs passes a lens that names its core and has its own trigger', () => {
  const good = 'Short card for ' + TICK + 'full-skill' + TICK + '. Compare the bytes one time. Use for a quick check of a single write.'
  assert.deepEqual(pairRules(good), [])
})

test('checkEditionPairs fails a lens that does not name its core', () => {
  assert.deepEqual(pairRules('Compare the bytes one time. Use for a quick check of a single write.'), ['edition-names-core'])
  assert.deepEqual(pairRules('Short card for full-skill-two. Compare the bytes one time, quickly.'), ['edition-names-core'])
})

test('checkEditionPairs fails a lens that repeats a trigger clause of its core', () => {
  const copied = 'Short card for ' + TICK + 'full-skill' + TICK + '. Use when a script ran without error and the file that it should have written is unchanged.'
  assert.deepEqual(pairRules(copied), ['edition-shared-trigger'])
})

test('checkEditionPairs fails a lens whose core is absent or is another lens', () => {
  assert.deepEqual(pairRules('Short card for ' + TICK + 'gone-skill' + TICK + '.', { core: 'gone-skill' }), ['edition-core-missing'])
  assert.deepEqual(pairRules('Short card for ' + TICK + 'full-skill' + TICK + '.', { coreText: lensBody('short-skill') }), ['edition-core-missing', 'edition-core-missing'])
})

test('CLI exits 1 when a lens description copies its core', () => {
  const md = (name, description, body) => '---\nname: ' + name + '\ndescription: ' + description + '\n---\n' + body
  const r = runLint({
    'full-skill': md('full-skill', CORE_DESC, '# Full\n\nBody.\n'),
    'short-skill': md('short-skill', CORE_DESC, lensBody('full-skill')),
  })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /edition-names-core/)
  assert.match(r.stdout, /edition-shared-trigger/)
})
