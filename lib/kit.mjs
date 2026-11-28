/**
 * dsh-plugin-kit — scaffold and verify DeepSeek Harness bundle packages.
 *
 * Two pure-Node operations, shared by the CLI (`bin/plugin-kit.mjs`) and the
 * Host plugin (`index.js`), so a bundle generated from a slash command and one
 * generated in a shell are byte-identical:
 *
 *   scaffold({ parentDir, name, title?, description?, client?, force? })
 *   verify({ dir })  ->  { ok, checks, summary }
 *
 * The verification checklist is the packaging contract from the DSH docs:
 * manifest and exports, Loader patch rows, locale display metadata, icon
 * format and size, `files` coverage, detail document, Client-half declaration,
 * and ESM syntax. It reads; it never rewrites the bundle it checks.
 */
import { spawnSync } from 'node:child_process'
import { access, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import {
  COMMAND_NAME_RE,
  PACKAGE_NAME_RE,
  bareName,
  commandSlug,
  defaultDescription,
  pluginId,
  templateFiles,
  titleFromName,
} from './templates.mjs'

/** A caller mistake: bad name, existing directory, unreadable package. */
export class KitError extends Error {
  constructor(message) {
    super(message)
    this.name = 'KitError'
  }
}

/** Largest icon the Plugin Manager accepts, in bytes. */
export const ICON_MAX_BYTES = 256 * 1024

/** Largest detail document the Plugin Manager loads, in bytes. */
export const DETAIL_MAX_BYTES = 1024 * 1024

/** How many JavaScript runtime files the syntax check visits. */
const SYNTAX_LIMIT = 40

/** Files larger than this are not syntax-checked. */
const SYNTAX_MAX_BYTES = 2 * 1024 * 1024

/** True when the path exists. */
async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** Escape a string for a regular expression. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Strip one level of matching quotes from a YAML scalar. */
function unquote(value) {
  const text = String(value).trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) return text.slice(1, -1)
  }
  return text
}

/** Relative path with forward slashes, so entries and disk paths compare. */
function posixRelative(dir, path) {
  return path.slice(dir.length).replace(/^[\\/]+/, '').split(/[\\/]/).join('/')
}

/** Every regular file under a directory, bounded in depth and count. */
async function walkFiles(dir, depth = 0, out = []) {
  if (depth > 4 || out.length > 500) return out
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await walkFiles(full, depth + 1, out)
    else if (entry.isFile()) out.push(full)
    if (out.length > 500) break
  }
  return out
}

/** Expand one `files` entry — a literal path, a directory, or `dir/*.ext`. */
async function expandEntry(dir, entry) {
  const clean = String(entry).replace(/^\.\//, '').replace(/\/+$/, '')
  if (clean === '') return []
  if (!clean.includes('*')) {
    const target = join(dir, clean)
    try {
      const info = await stat(target)
      if (info.isDirectory()) return (await walkFiles(target)).map(path => posixRelative(dir, path))
      return [clean]
    } catch {
      return []
    }
  }
  const slash = clean.lastIndexOf('/')
  const base = slash === -1 ? '.' : clean.slice(0, slash)
  const pattern = slash === -1 ? clean : clean.slice(slash + 1)
  const patternRe = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`)
  try {
    const entries = await readdir(join(dir, base), { withFileTypes: true })
    return entries
      .filter(entry => !entry.isDirectory() && patternRe.test(entry.name))
      .map(entry => (base === '.' ? entry.name : `${base}/${entry.name}`))
  } catch {
    return []
  }
}

/** Resolve one export value to a file path: a string, or a conditional object. */
function resolveExportTarget(value) {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  for (const key of ['default', 'import', 'require', 'node']) {
    const candidate = value[key]
    if (typeof candidate === 'string') return candidate
    const nested = resolveExportTarget(candidate)
    if (nested !== undefined) return nested
  }
  return Object.values(value).map(entry => resolveExportTarget(entry)).find(entry => entry !== undefined)
}

/** Loader rows found in a patch, with their inserted id and package name. */
function parsePatchRows(text) {
  const rows = []
  let current
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '')
    const idMatch = /^\s*-\s*id:\s*(.+?)\s*$/.exec(line)
    if (idMatch !== null) {
      current = { id: unquote(idMatch[1]), name: undefined }
      rows.push(current)
      continue
    }
    const nameMatch = /^\s*name:\s*(.+?)\s*$/.exec(line)
    if (nameMatch !== null && current !== undefined && current.name === undefined) {
      current.name = unquote(nameMatch[1])
    }
  }
  return rows
}

/** Detected image format from the file's leading bytes. */
function imageFormat(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  if (/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(bytes.subarray(0, 1024).toString('utf8'))) return 'svg'
  return undefined
}

/** Format declared by the file extension, normalized. */
function extensionFormat(path) {
  const lower = path.toLowerCase()
  if (lower.endsWith('.svg')) return 'svg'
  if (lower.endsWith('.png')) return 'png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'jpeg'
  if (lower.endsWith('.webp')) return 'webp'
  return undefined
}

/**
 * Parse JavaScript as an ES module without executing it.
 * @param source - The file text.
 * @param options - `requireModuleEntry` also checks that the Host entry starts
 *   with an import/export, so a statement cannot run before the plugin exists.
 *   Client bundles are wrapped in the module-loader banner and skip that check.
 */
function checkSyntax(source, options = {}) {
  const result = spawnSync(process.execPath, ['--check', '--input-type=module'], {
    input: source,
    encoding: 'utf8',
    timeout: 10000,
  })
  if (result.status === 0) {
    if (options.requireModuleEntry === true && !startsWithModuleSyntax(source)) {
      return 'a statement appears before the first import/export: the file is not a clean ES module entry'
    }
    return undefined
  }
  const text = `${result.stderr ?? ''}`.trim().split(/\r?\n/).filter(Boolean)
  return text[0] ?? 'syntax check failed'
}

/** True when the first statement of a module is an import or an export. */
function startsWithModuleSyntax(source) {
  let text = String(source)
  // Strip a leading shebang, block comments and line comments.
  text = text.replace(/^#![^\n]*\n/, '')
  for (;;) {
    const trimmed = text.replace(/^\s+/, '')
    if (trimmed.startsWith('/*')) {
      const end = trimmed.indexOf('*/')
      if (end === -1) return true
      text = trimmed.slice(end + 2)
      continue
    }
    if (trimmed.startsWith('//')) {
      const end = trimmed.indexOf('\n')
      text = end === -1 ? '' : trimmed.slice(end + 1)
      continue
    }
    return /^(import|export)\b/.test(trimmed)
  }
}

/** True when `candidate` resolves inside `root` (no `..` escape, no absolute jump). */
function inside(root, candidate) {
  const base = resolve(root)
  const target = resolve(base, candidate)
  return target === base || target.startsWith(`${base}${sep}`)
}

/** One accumulated checklist entry. */
function recorder(checks) {
  return (level, id, label, detail) => {
    checks.push({ level, id, label, detail })
  }
}

/**
 * Write a new bundle package into `parentDir/<bare name>`.
 * @param {object} options - parentDir, name, title, description, client, force.
 * @returns {Promise<object>} created directory, resolved copy, written files.
 */
export async function scaffold(options = {}) {
  const parentDir = resolve(options.parentDir ?? process.cwd())
  const rawName = String(options.name ?? '').trim()
  if (rawName === '') throw new KitError('A package name is required, e.g. dsh-my-plugin')
  if (!PACKAGE_NAME_RE.test(rawName) || rawName.length > 120) {
    throw new KitError(`Invalid package name: ${JSON.stringify(rawName)} — use lowercase letters, digits, ".", "_", "-"`)
  }
  const bare = bareName(rawName)
  if (bare === '' || bare.startsWith('.') || bare.includes('/') || bare.includes('\\') || bare.includes('..')) {
    throw new KitError(`Unsafe directory name derived from ${JSON.stringify(rawName)}`)
  }
  const dir = join(parentDir, bare)
  if ((await exists(dir)) && options.force !== true) {
    throw new KitError(`Target directory already exists: ${dir} (pass force/--force to write into it)`)
  }
  const title = String(options.title ?? '').trim() || titleFromName(rawName)
  const description = String(options.description ?? '').trim() || defaultDescription(title)
  const commandName = String(options.commandName ?? '').trim() || commandSlug(rawName)
  if (!COMMAND_NAME_RE.test(commandName)) {
    throw new KitError(`Invalid command name: ${JSON.stringify(commandName)} — lowercase, starting with a letter`)
  }
  const client = options.client === true
  const files = templateFiles({ name: rawName, title, description, commandName, client })
  const written = []
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(dir, relativePath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, { encoding: 'utf8', flag: options.force === true ? 'w' : 'wx' })
    written.push(relativePath)
  }
  return { dir, name: rawName, title, description, commandName, client, files: written }
}

/** Human-readable result of a scaffold call. */
export function renderScaffold(result) {
  const lines = [
    `Plugin Kit · ${result.name}`,
    `  ${result.dir}`,
    '',
    `Files: ${result.files.join(', ')}`,
    `Command: /${result.commandName}${result.client ? ' · Client half included' : ' · Host half only'}`,
    '',
    'Next:',
    `  1. Edit locale/en.json and locale/ru.json — the Plugin Manager reads them without activating.`,
    `  2. Draw icon.svg (36x36, one subject, no text).`,
    `  3. Verify: node <kit>/bin/plugin-kit.mjs verify ${result.name}`,
    '  4. Install: Plugins > Add plugin > choose this directory.',
  ]
  return lines.join('\n')
}

/**
 * Run the packaging checklist against one bundle directory.
 * @param {object} options - dir (defaults to the process directory).
 * @returns {Promise<object>} report with checks and summary counts.
 */
export async function verify(options = {}) {
  const dir = resolve(options.dir ?? process.cwd())
  const checks = []
  const add = recorder(checks)
  const report = () => ({
    dir,
    name: summaryName,
    checks,
    ok: checks.every(check => check.level !== 'fail'),
    summary: {
      passed: checks.filter(check => check.level === 'pass').length,
      warnings: checks.filter(check => check.level === 'warn').length,
      errors: checks.filter(check => check.level === 'fail').length,
    },
  })
  let summaryName = dir.split(/[\\/]/).pop()

  // 1. Manifest -----------------------------------------------------------
  let pkg
  try {
    pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  } catch (error) {
    add('fail', 'manifest', 'package.json is missing or is not valid JSON', String(error.message))
    return report()
  }
  const name = typeof pkg.name === 'string' ? pkg.name : ''
  if (name === '') {
    add('fail', 'manifest', 'package.json has no "name"')
  } else {
    summaryName = name
    if (!PACKAGE_NAME_RE.test(name)) {
      add('fail', 'manifest', `package name ${JSON.stringify(name)} is not a valid lowercase package name`)
    } else {
      add('pass', 'manifest', `${name}${typeof pkg.version === 'string' ? `@${pkg.version}` : ''}`)
    }
  }
  if (pkg.type !== 'module') {
    add('fail', 'manifest', 'package.json must declare "type": "module" for an ESM bundle entry')
  }
  if (typeof pkg.version !== 'string' || pkg.version === '') {
    add('warn', 'manifest', 'package.json has no "version"')
  }

  const patchPath = pkg.dsh?.bundle?.patch
  const patchFile = typeof patchPath === 'string' && patchPath !== '' && inside(dir, patchPath) ? join(dir, patchPath) : undefined
  if (typeof patchPath === 'string' && patchPath !== '' && !inside(dir, patchPath)) {
    add('fail', 'bundle', `dsh.bundle.patch escapes the package directory: ${patchPath}`)
  } else if (typeof patchPath !== 'string' || patchPath === '') {
    add('fail', 'bundle', 'package.json has no dsh.bundle.patch')
  } else if (!(await exists(join(dir, patchPath)))) {
    add('fail', 'bundle', `dsh.bundle.patch points to a missing file: ${patchPath}`)
  } else {
    add('pass', 'bundle', `patch ${patchPath}`)
  }

  // 2. Exports and host entry --------------------------------------------
  const exportsField = pkg.exports
  const main = typeof exportsField === 'string' ? exportsField : resolveExportTarget(exportsField?.['.'])
  if (typeof main === 'string' && !inside(dir, main)) {
    add('fail', 'exports', `exports["."] escapes the package directory: ${main}`)
  }
  const mainPath = typeof main === 'string' ? join(dir, main) : undefined
  const patchDeclared = typeof pkg.dsh?.bundle?.patch === 'string' && pkg.dsh.bundle.patch !== ''
  if (mainPath === undefined) {
    if (patchDeclared && patchFile !== undefined) {
      add('info', 'exports', 'patch-only bundle: no Host entry to export')
    } else {
      add('fail', 'exports', 'exports["."] must name the Host entry')
    }
  } else if (!(await exists(mainPath))) {
    add('fail', 'exports', `exports["."] points to a missing file: ${main}`)
  } else {
    add('pass', 'exports', main)
  }
  if (typeof exportsField === 'object' && exportsField !== null) {
    if (exportsField['./locale/*.json'] === undefined) {
      add('warn', 'exports', 'no "./locale/*.json" export: the Plugin Manager cannot show a localized title')
    }
    if (exportsField['./icon'] === undefined && pkg.icon === undefined) {
      add('warn', 'exports', 'no "./icon" export: the panel falls back to default artwork')
    }
  }

  // 3. Service injection shape -------------------------------------------
  // Cordis reads an object-form `inject` as service names, so a bundle that
  // writes { required, optional } waits forever on services called "required"
  // and "optional" instead of activating.
  if (mainPath !== undefined && (await exists(mainPath))) {
    const source = await readFile(mainPath, 'utf8')
    if (/hint:\s*(''|"")/.test(source)) {
      add(
        'fail',
        'commands',
        'a command declares an empty input hint: this build refuses to register it, and the whole plugin fails to activate — omit input for a command without arguments',
      )
    } else if (/ctx\.commands\.register\(/.test(source)) {
      add('pass', 'commands', 'command input hints are non-empty')
    }
    if (/export\s+const\s+inject\s*=\s*\{/.test(source)) {
      add(
        'fail',
        'inject',
        'object-form inject is read as service names: the plugin never activates. List required services as an array and use ctx.inject() for optional ones',
      )
    } else if (/export\s+const\s+inject\s*=\s*\[/.test(source)) {
      add('pass', 'inject', 'required services listed as an array')
    }
  }

  // 4. Loader patch -------------------------------------------------------
  if (patchFile !== undefined && (await exists(patchFile))) {
    const text = await readFile(patchFile, 'utf8')
    const rows = parsePatchRows(text)
    if (!/^\s*-\s*insert:/m.test(text)) {
      add('warn', 'patch', 'patch has no "- insert:" list: a new bundle normally inserts its rows')
    }
    if (rows.length === 0) {
      add('fail', 'patch', 'no Loader rows found: expected "- id: … / name: …"')
    } else {
      const ids = rows.map(row => row.id)
      const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index)
      const loadsSelf = name !== '' && rows.some(row => row.name === name)
      if (duplicates.length > 0) {
        add('fail', 'patch', `duplicate Loader row ids: ${[...new Set(duplicates)].join(', ')}`)
      } else if (name !== '' && !loadsSelf && main !== undefined) {
        add('fail', 'patch', `no row loads this package: expected name: ${name}`)
      } else {
        add('pass', 'patch', `${rows.length} row(s), ids unique${loadsSelf ? '' : ' · patch-only bundle'}`)
      }
    }
  }

  // 5. Icon ---------------------------------------------------------------
  const iconEntry = pkg.icon ?? (exportsField !== undefined && typeof exportsField === 'object' ? exportsField['./icon'] : undefined)
  let iconRelative
  if (typeof iconEntry === 'string' && iconEntry !== '') iconRelative = iconEntry.replace(/^\.\//, '')
  else {
    for (const candidate of ['icon.svg', 'icon.png', 'icon.jpg', 'icon.webp']) {
      if (await exists(join(dir, candidate))) {
        iconRelative = candidate
        break
      }
    }
  }
  if (iconRelative === undefined) {
    add('warn', 'icon', 'no icon file: the Plugin Manager shows default artwork')
  } else {
    const iconPath = join(dir, iconRelative)
    if (!inside(dir, iconRelative)) {
      add('fail', 'icon', `declared icon escapes the package directory: ${iconRelative}`)
    }
    if (!(await exists(iconPath))) {
      add('fail', 'icon', `declared icon is missing: ${iconRelative}`)
    } else {
      const info = await stat(iconPath)
      const bytes = await readFile(iconPath)
      const declared = extensionFormat(iconRelative)
      const detected = imageFormat(bytes)
      const problems = []
      if (info.size > ICON_MAX_BYTES) problems.push(`${Math.round(info.size / 1024)} KiB exceeds 256 KiB`)
      if (detected === undefined) problems.push('bytes are not a decodable SVG, PNG, JPEG, or WebP image')
      else if (declared !== undefined && declared !== detected) problems.push(`extension says ${declared}, bytes are ${detected}`)
      if (detected === 'svg') {
        const text = bytes.toString('utf8')
        if (!/viewBox\s*=/.test(text)) problems.push('SVG has no viewBox: it will not scale to the row size')
        if (/<script|<foreignObject|<image/i.test(text)) problems.push('SVG contains script/foreignObject/image elements')
      }
      if (problems.length > 0) add('fail', 'icon', problems.join('; '), iconRelative)
      else add('pass', 'icon', `${iconRelative} · ${Math.max(1, Math.round(info.size / 1024))} KiB · ${detected}`)
    }
  }
  const exportsIcon = typeof exportsField === 'object' && exportsField !== null ? exportsField['./icon'] : undefined
  if (iconRelative !== undefined && typeof pkg.icon !== 'string' && typeof exportsIcon !== 'string') {
    // A linked local bundle still shows the file; a packed publish would drop it.
    add('warn', 'icon', `icon exists (${iconRelative}) but neither "icon" nor "./icon" is declared`)
  }

  // 6. Locales and detail document ---------------------------------------
  const localeDir = join(dir, 'locale')
  let localeFiles = []
  try {
    localeFiles = (await readdir(localeDir)).filter(file => file.toLowerCase().endsWith('.json'))
  } catch {
    localeFiles = []
  }
  if (localeFiles.length === 0) {
    add('warn', 'locale', 'no locale/*.json: the Plugin Manager falls back to the package name and description')
  } else {
    if (!localeFiles.includes('en.json')) {
      add('warn', 'locale', 'no locale/en.json: other languages fall back to nothing')
    }
    const problems = []
    for (const file of localeFiles) {
      const path = join(localeDir, file)
      let data
      try {
        data = JSON.parse(await readFile(path, 'utf8'))
      } catch (error) {
        problems.push(`${file}: invalid JSON (${error.message})`)
        continue
      }
      const title = data?.meta?.title
      const description = data?.meta?.description
      if (typeof title !== 'string' || title.trim() === '') problems.push(`${file}: meta.title is empty`)
      if (typeof description !== 'string' || description.trim() === '') problems.push(`${file}: meta.description is empty`)
      const detail = data?.meta?.detail
      if (detail !== undefined) {
        if (typeof detail !== 'string' || !/\.(md|markdown)$/i.test(detail)) {
          problems.push(`${file}: meta.detail must be a relative .md path`)
        } else if (detail.includes('..')) {
          problems.push(`${file}: meta.detail must stay inside the package`)
        } else if (!(await exists(join(dir, detail)))) {
          problems.push(`${file}: meta.detail points to a missing file: ${detail}`)
        } else {
          const info = await stat(join(dir, detail))
          if (info.size > DETAIL_MAX_BYTES) problems.push(`${file}: ${detail} exceeds 1 MiB`)
        }
      }
    }
    if (problems.length > 0) add('fail', 'locale', problems.join('; '))
    else add('pass', 'locale', `${localeFiles.length} file(s) · ${localeFiles.join(', ')}`)
  }

  // 7. files coverage -----------------------------------------------------
  const listed = Array.isArray(pkg.files) ? pkg.files.filter(entry => typeof entry === 'string') : undefined
  if (listed === undefined) {
    add('warn', 'files', 'package.json has no "files" array: a packed publish would ship nothing')
  } else if (listed.length === 0) {
    add('warn', 'files', '"files" is empty')
  } else {
    const covered = new Set()
    const empty = []
    const escaped = []
    for (const entry of listed) {
      if (!inside(dir, entry)) {
        escaped.push(entry)
        continue
      }
      const matches = await expandEntry(dir, entry)
      if (matches.length === 0) empty.push(entry)
      for (const match of matches) covered.add(match)
    }
    const required = []
    if (typeof patchPath === 'string') required.push(patchPath.replace(/^\.\//, ''))
    if (typeof main === 'string') required.push(main.replace(/^\.\//, ''))
    if (iconRelative !== undefined) required.push(iconRelative)
    for (const file of localeFiles) required.push(`locale/${file}`)
    const uncovered = required.filter(path => !covered.has(path))
    const problems = []
    if (escaped.length > 0) problems.push(`entries escape the package directory: ${escaped.join(', ')}`)
    if (empty.length > 0) problems.push(`entries match nothing: ${empty.join(', ')}`)
    if (uncovered.length > 0) problems.push(`not listed: ${uncovered.join(', ')}`)
    if (problems.length > 0) add('warn', 'files', problems.join('; '))
    else add('pass', 'files', `${listed.length} entries, ${covered.size} file(s) covered`)
  }

  // 8. Client half --------------------------------------------------------
  const clientDecl = pkg.dsh?.client
  if (clientDecl !== undefined) {
    const clientEntry = typeof exportsField === 'object' && exportsField !== null
      ? resolveExportTarget(exportsField['./client'])
      : undefined
    if (typeof clientEntry === 'string' && !inside(dir, clientEntry)) {
      add('fail', 'client', `exports["./client"] escapes the package directory: ${clientEntry}`)
    } else if (typeof clientEntry !== 'string') {
      add('fail', 'client', 'dsh.client is declared but exports["./client"] is missing')
    } else if (!(await exists(join(dir, clientEntry)))) {
      add('fail', 'client', `exports["./client"] points to a missing file: ${clientEntry}`)
    } else {
      const problems = []
      if (clientDecl?.platform !== 'web') problems.push('dsh.client.platform should be "web"')
      if (!Array.isArray(clientDecl?.inject) || clientDecl.inject.length === 0) {
        problems.push('dsh.client.inject should name the client packages that must activate first')
      }
      if (problems.length > 0) add('warn', 'client', problems.join('; '))
      else add('pass', 'client', `${clientEntry} · platform web`)
    }
  } else {
    add('info', 'client', 'Host-only bundle (no dsh.client declaration)')
  }

  // 9. ESM syntax ---------------------------------------------------------
  const candidates = new Set()
  for (const value of Object.values(typeof exportsField === 'object' && exportsField !== null ? exportsField : {})) {
    if (typeof value === 'string') candidates.add(value.replace(/^\.\//, ''))
  }
  if (typeof patchPath === 'string') candidates.add(patchPath.replace(/^\.\//, ''))
  if (listed !== undefined) {
    for (const entry of listed) {
      for (const match of await expandEntry(dir, entry)) candidates.add(match)
    }
  }
  const syntaxTargets = [...candidates]
    .filter(path => /\.(m?js|cjs)$/i.test(path))
    .filter(path => !path.split('/').includes('node_modules'))
    .slice(0, SYNTAX_LIMIT)
  const syntaxProblems = []
  for (const target of syntaxTargets) {
    const path = join(dir, target)
    try {
      const info = await stat(path)
      if (info.size > SYNTAX_MAX_BYTES) continue
      const isHostEntry = typeof main === 'string' && target === main.replace(/^\.\//, '')
      const problem = checkSyntax(await readFile(path, 'utf8'), { requireModuleEntry: isHostEntry })
      if (problem !== undefined) syntaxProblems.push(`${target}: ${problem}`)
    } catch {
      syntaxProblems.push(`${target}: unreadable`)
    }
  }
  if (syntaxTargets.length === 0) {
    if (mainPath === undefined) add('info', 'syntax', 'no runtime JavaScript (patch-only bundle)')
    else add('warn', 'syntax', 'no JavaScript runtime files found to parse')
  }
  else if (syntaxProblems.length > 0) add('fail', 'syntax', syntaxProblems.join('; '))
  else add('pass', 'syntax', `${syntaxTargets.length} file(s) parse as ES modules`)

  // 10. Installed in the current profile? ---------------------------------
  const profileDir = process.env.DSH_PROFILE_DIR
  if (typeof profileDir === 'string' && profileDir !== '') {
    try {
      const profile = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
      const dependencies = profile?.dependencies ?? {}
      const bundles = profile?.dsh?.profile?.bundles ?? []
      const installed = dependencies[name] !== undefined || bundles.includes(name)
      add('info', 'profile', installed ? 'installed in this profile' : 'not installed in this profile yet')
    } catch {
      add('info', 'profile', 'profile package.json is unreadable')
    }
  }

  return report()
}

/** Whether this directory is itself a bundle: it has a readable package.json. */
export async function hasManifest(dir) {
  try {
    JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    return true
  } catch {
    return false
  }
}

/**
 * Bundles directly inside a folder: children whose package.json declares
 * `dsh.bundle.patch`. Sorted by name so two runs report in the same order.
 * @param dir - folder that is not a bundle itself.
 * @returns `{ name, dir }` for every bundle found.
 */
export async function discoverBundles(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const bundles = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const childDir = join(dir, entry.name)
    try {
      const pkg = JSON.parse(await readFile(join(childDir, 'package.json'), 'utf8'))
      if (typeof pkg?.dsh?.bundle?.patch !== 'string') continue
      bundles.push({ name: typeof pkg.name === 'string' ? pkg.name : entry.name, dir: childDir })
    } catch {
      // A child without a manifest, or with a broken one, is not a bundle here:
      // verify() reports the broken manifest when the user points at it.
    }
  }
  bundles.sort((left, right) => left.name.localeCompare(right.name))
  return bundles
}

/**
 * Verify one bundle, or, when the directory is only a folder, every bundle
 * inside it. This is what `/verify-plugin` without an argument should do: point
 * it at a workspace of plugins and get every verdict.
 * @param options - the directory to inspect.
 * @returns `{ kind: 'single' | 'many' | 'none', dir, reports, ok }`.
 */
export async function verifyAny(options = {}) {
  const dir = resolve(options.dir ?? process.cwd())
  if (await hasManifest(dir)) {
    const report = await verify({ dir })
    return { kind: 'single', dir, reports: [report], ok: report.ok }
  }
  const all = await discoverBundles(dir)
  const bundles = all.slice(0, 50)
  if (bundles.length === 0) return { kind: 'none', dir, reports: [], ok: false }
  if (bundles.length === 1) {
    const report = await verify({ dir: bundles[0].dir })
    return { kind: 'single', dir, reports: [report], ok: report.ok }
  }
  const reports = []
  for (const bundle of bundles) reports.push(await verify({ dir: bundle.dir }))
  const ok = reports.every(report => report.ok) && bundles.length === all.length
  return { kind: 'many', dir, reports, ok, skipped: all.length - bundles.length }
}

/** Human-readable result of `verifyAny`. */
export function renderAnyReport(result) {
  if (result.kind === 'single') return renderReport(result.reports[0])
  if (result.kind === 'none') {
    return [
      `Plugin Kit · ${result.dir}`,
      '',
      'Здесь нет бандла: ни в этом каталоге, ни в его подкаталогах нет package.json с dsh.bundle.patch.',
      'Укажи каталог бандла: /verify-plugin <имя> — например /verify-plugin dsh-workbench.',
    ].join('\n')
  }
  const lines = [`Plugin Kit · проверено бандлов: ${result.reports.length}`, `  ${result.dir}`, '']
  for (const report of result.reports) {
    const mark = report.ok ? '✓' : '✗'
    lines.push(`${mark} ${report.name} · ${report.summary.passed} passed · ${report.summary.warnings} warnings · ${report.summary.errors} errors`)
  }
  const failed = result.reports.filter(report => !report.ok)
  if (failed.length === 0) {
    lines.push('', 'Все бандлы готовы к установке.')
    return lines.join('\n')
  }
  lines.push('')
  for (const report of failed) {
    lines.push(renderReport(report))
    lines.push('')
  }
  return lines.join('\n').trimEnd()
}

/** Human-readable checklist result. */
export function renderReport(report) {
  const marks = { pass: '✓', warn: '!', fail: '✗', info: '·' }
  const lines = [`Plugin Kit · ${report.name}`, `  ${report.dir}`, '']
  for (const check of report.checks) {
    lines.push(`${marks[check.level] ?? '·'} ${check.id}: ${check.label}`)
    if (check.detail !== undefined && check.level !== 'pass' && check.level !== 'info') {
      lines.push(`   ${check.detail}`)
    }
  }
  lines.push('')
  lines.push(`${report.summary.passed} passed · ${report.summary.warnings} warnings · ${report.summary.errors} errors`)
  lines.push(report.ok ? 'Bundle is ready to install.' : 'Fix the errors above before installing.')
  return lines.join('\n')
}

/** Package name -> Loader row id, used by the CLI preview. */
export { pluginId, bareName, commandSlug, titleFromName }
