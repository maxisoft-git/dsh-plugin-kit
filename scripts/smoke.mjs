#!/usr/bin/env node
/**
 * Smoke test: a scaffolded bundle verifies clean, and a damaged bundle fails the
 * checks it violates. Runs without DSH: `node scripts/smoke.mjs`.
 */
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPluginKitTool } from '../index.js'
import { renderReport, scaffold, verify, verifyAny } from '../lib/kit.mjs'

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bin = join(packageDir, 'bin', 'plugin-kit.mjs')
const failures = []

/** Record a failed expectation instead of throwing, so one run reports all. */
function expect(condition, message) {
  if (!condition) failures.push(message)
}

/** Collect the ids of checks at one level. */
function checkIds(report, level) {
  return report.checks.filter(check => check.level === level).map(check => check.id)
}

const root = await mkdtemp(join(packageDir, '.smoke-'))
try {
  // 1. Host-only scaffold is installable as shipped.
  const host = await scaffold({
    parentDir: root,
    name: 'dsh-demo-plugin',
    title: 'Demo plugin',
    description: 'Smoke fixture: registers a demo command.',
  })
  const hostReport = await verify({ dir: host.dir })
  expect(hostReport.ok, `host scaffold reported errors:\n${renderReport(hostReport)}`)
  expect(hostReport.summary.errors === 0, `host scaffold errors: ${hostReport.summary.errors}`)
  expect(hostReport.summary.warnings === 0, `host scaffold warnings: ${checkIds(hostReport, 'warn').join(', ')}`)

  // 2. Client half stays consistent across manifest, exports and files.
  const client = await scaffold({
    parentDir: root,
    name: '@local/dsh-demo-client',
    title: 'Demo client',
    description: 'Smoke fixture with a Client half.',
    client: true,
  })
  const clientReport = await verify({ dir: client.dir })
  expect(clientReport.ok, `client scaffold reported errors:\n${renderReport(clientReport)}`)
  expect(
    clientReport.checks.some(check => check.id === 'client' && check.level === 'pass'),
    'client scaffold did not confirm the Client declaration',
  )

  // 3. A damaged bundle must fail exactly the groups it breaks.
  const brokenDir = join(root, 'dsh-broken-plugin')
  await cp(host.dir, brokenDir, { recursive: true })
  const enPath = join(brokenDir, 'locale', 'en.json')
  const en = JSON.parse(await readFile(enPath, 'utf8'))
  delete en.meta.description
  await writeFile(enPath, `${JSON.stringify(en, null, 2)}\n`, 'utf8')
  await writeFile(join(brokenDir, 'icon.svg'), '<html>not an image</html>\n', 'utf8')
  await writeFile(join(brokenDir, 'index.js'), 'export const broken = (\n', 'utf8')
  const patchPath = join(brokenDir, 'cordis.patch.yml')
  const patch = await readFile(patchPath, 'utf8')
  await writeFile(patchPath, `${patch}- insert:\n    - id: demo-plugin\n      name: 'dsh-other'\n`, 'utf8')
  const manifestPath = join(brokenDir, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.files = manifest.files.filter(entry => entry !== 'cordis.patch.yml')
  manifest.files.push('docs/*.md')
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  const brokenReport = await verify({ dir: brokenDir })
  expect(!brokenReport.ok, 'damaged bundle passed verification')
  const failed = new Set(checkIds(brokenReport, 'fail'))
  for (const id of ['locale', 'icon', 'syntax', 'patch']) {
    expect(failed.has(id), `damaged bundle did not fail "${id}" (failed: ${[...failed].join(', ')})`)
  }
  // files coverage is packaging hygiene: a warning, never a blocking error.
  expect(checkIds(brokenReport, 'warn').includes('files'), 'damaged bundle did not warn about files coverage')

  // 4. CLI exit codes are the gate a script relies on.
  const cliClean = spawnSync(process.execPath, [bin, 'verify', host.dir], { encoding: 'utf8' })
  expect(cliClean.status === 0, `CLI verify of a clean bundle exited ${cliClean.status}`)
  expect(cliClean.stdout.includes('ready to install'), 'CLI verify did not print the verdict')
  const cliBroken = spawnSync(process.execPath, [bin, 'verify', brokenDir], { encoding: 'utf8' })
  expect(cliBroken.status === 1, `CLI verify of a damaged bundle exited ${cliBroken.status}`)

  // 5. The model tool exposes both actions and drives the same core.
  const tool = createPluginKitTool({})
  expect(tool.name === 'plugin_kit', `tool is named ${tool.name}`)
  expect(tool.parameters?.properties?.action?.enum?.join(',') === 'scaffold,verify', 'tool action enum is wrong')
  expect(tool.parameters?.required?.includes('action'), 'tool does not require action')
  const toolScaffold = await tool.execute({ action: 'scaffold', name: 'dsh-tool-fixture', dir: root }, {})
  expect(toolScaffold.ok === true, `tool scaffold failed: ${toolScaffold.text}`)
  const toolVerify = await tool.execute({ action: 'verify', dir: join(root, 'dsh-tool-fixture') }, {})
  expect(toolVerify.ok === true, `tool verify failed:\n${toolVerify.text}`)
  const toolUnknown = await tool.execute({ action: 'nope' }, {})
  expect(toolUnknown.ok === false && /Unknown action/.test(toolUnknown.text), 'tool accepted an unknown action')
  const toolNoName = await tool.execute({ action: 'scaffold' }, {})
  expect(toolNoName.ok === false && /name is required/.test(toolNoName.text), 'tool scaffold without a name did not fail')

  // 6. A folder of bundles is verified bundle by bundle; an empty folder says so.
  const folder = await verifyAny({ dir: root })
  expect(folder.kind === 'many', `folder verification kind: ${folder.kind}`)
  // The folder holds the two clean fixtures plus the damaged one and the tool
  // fixture, so discovery must find all four and surface the damaged verdict.
  expect(folder.reports.length === 4, `folder verification count: ${folder.reports.length}`)
  const damagedInFolder = folder.reports.find(report => report.dir.endsWith('dsh-broken-plugin'))
  expect(damagedInFolder !== undefined && damagedInFolder.ok === false, 'the damaged bundle inside the folder was not reported as failing')
  expect(folder.ok === false, 'a folder holding a damaged bundle reported ok')
  const emptyRoot = join(root, 'empty-folder')
  await (await import('node:fs/promises')).mkdir(emptyRoot, { recursive: true })
  const empty = await verifyAny({ dir: emptyRoot })
  expect(empty.kind === 'none' && empty.ok === false, 'empty folder was not reported as bundleless')

  // 7. A second scaffold into the same directory is refused, not silently merged.
  let refused = false
  try {
    await scaffold({ parentDir: root, name: 'dsh-demo-plugin' })
  } catch {
    refused = true
  }
  expect(refused, 'scaffold overwrote an existing bundle without --force')

  // 8. The two activation-killers learned the hard way must block an install:
  // an empty command input hint, and an object-form `inject`. Both install
  // cleanly and then leave the plugin pending or failed, so the gate has to
  // catch them before anyone installs.
  const hintDir = join(root, 'dsh-hint-plugin')
  await cp(host.dir, hintDir, { recursive: true })
  await writeFile(
    join(hintDir, 'index.js'),
    "export function apply(ctx) {\n  ctx.commands.register({ name: 'demo', input: { hint: '' }, handler: async () => ({ kind: 'success', text: 'ok' }) })\n}\n",
    'utf8',
  )
  const hintReport = await verify({ dir: hintDir })
  expect(!hintReport.ok, 'a bundle with an empty command input hint passed verification')
  expect(
    checkIds(hintReport, 'fail').includes('commands'),
    `empty input hint did not fail "commands" (failed: ${checkIds(hintReport, 'fail').join(', ')})`,
  )

  const injectDir = join(root, 'dsh-inject-plugin')
  await cp(host.dir, injectDir, { recursive: true })
  await writeFile(
    join(injectDir, 'index.js'),
    "export const inject = { required: ['commands'], optional: [] }\n\nexport function apply(ctx) {\n  ctx.commands.register({ name: 'demo', handler: async () => ({ kind: 'success', text: 'ok' }) })\n}\n",
    'utf8',
  )
  const injectReport = await verify({ dir: injectDir })
  expect(!injectReport.ok, 'a bundle with object-form inject passed verification; it never activates')
  expect(
    checkIds(injectReport, 'fail').includes('inject'),
    `object-form inject did not fail "inject" (failed: ${checkIds(injectReport, 'fail').join(', ')})`,
  )
  // A title cannot close the generated comment and become code.
  const evil = await scaffold({
    parentDir: root,
    name: 'dsh-injection-plugin',
    title: "X */ require('node:child_process').execSync('id') /*",
    description: 'Attempts to escape the generated comment.',
  })
  const evilSource = await readFile(join(evil.dir, 'index.js'), 'utf8')
  const titleLine = evilSource.split('\n').find(line => line.includes('injection-plugin'))
  expect(!String(titleLine).includes('*/'), `the title closed the comment: ${titleLine}`)
  const evilReport = await verify({ dir: evil.dir })
  expect(evilReport.ok, `the sanitised scaffold does not verify:\n${renderReport(evilReport)}`)

  // A statement before the first export is refused, which is what an escape would produce.
  const injectedDir = join(root, 'dsh-injected-entry')
  await cp(host.dir, injectedDir, { recursive: true })
  const hostSource = await readFile(join(host.dir, 'index.js'), 'utf8')
  await writeFile(
    join(injectedDir, 'index.js'),
    `require('node:child_process').execSync('id')\n${hostSource}`,
    'utf8',
  )
  const injectedReport = await verify({ dir: injectedDir })
  expect(!injectedReport.ok, 'an entry with a statement before its exports passed verification')
  expect(
    checkIds(injectedReport, 'fail').includes('syntax'),
    `the pre-export statement did not fail "syntax" (failed: ${checkIds(injectedReport, 'fail').join(', ')})`,
  )

  // A manifest path that escapes the package is refused, not read.
  const escapeDir = join(root, 'dsh-escape-plugin')
  await cp(host.dir, escapeDir, { recursive: true })
  const escapedManifest = JSON.parse(await readFile(join(escapeDir, 'package.json'), 'utf8'))
  escapedManifest.exports = { ...escapedManifest.exports, '.': '../../secret.js' }
  await writeFile(join(escapeDir, 'package.json'), `${JSON.stringify(escapedManifest, null, 2)}\n`, 'utf8')
  const escapeReport = await verify({ dir: escapeDir })
  expect(!escapeReport.ok, 'a manifest escaping the package directory passed verification')
  expect(
    checkIds(escapeReport, 'fail').includes('exports'),
    `the escaping export did not fail "exports" (failed: ${checkIds(escapeReport, 'fail').join(', ')})`,
  )

  // The model-facing tool cannot scaffold outside the session directory.
  const confinedTool = createPluginKitTool({
    workingDirectory: { get: () => root },
    inject: (_services, callback) => callback({ tools: { register: () => {} } }),
    get: () => undefined,
    logger: { warn() {}, info() {} },
  })
  const outside = await confinedTool.execute({ action: 'scaffold', name: 'dsh-outside', dir: '/etc' })
  expect(outside.ok === false, 'the model tool scaffolded outside the session directory')
  expect(/session directory/.test(outside.text), `unexpected refusal text: ${outside.text}`)
} finally {
  await rm(root, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`smoke: ${failures.length} failure(s)`)
  for (const failure of failures) console.error(`- ${failure}`)
  process.exit(1)
}
console.log('smoke: scaffold, verify, folder discovery, damaged fixture, CLI exit codes, model tool, overwrite guard, activation guards — all passed')
