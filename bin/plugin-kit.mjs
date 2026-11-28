#!/usr/bin/env node
/**
 * dsh-plugin-kit — command line.
 *
 *   plugin-kit new <package-name> [--dir <parent>] [--title "…"]
 *                                 [--description "…"] [--client] [--command <name>] [--force]
 *   plugin-kit verify [path]
 *   plugin-kit help
 *
 * `verify` exits 1 when the bundle has at least one error, so it also works as a
 * pre-publish gate in a script.
 */
import { resolve } from 'node:path'
import { KitError, renderAnyReport, renderScaffold, scaffold, verifyAny } from '../lib/kit.mjs'

const HELP = `dsh-plugin-kit — scaffold and verify DeepSeek Harness plugin bundles

  plugin-kit new <package-name> [options]
      Create a bundle directory with manifest, Loader patch, Host entry, icon,
      locales, and README.
      --dir <parent>        where the directory is created (default: current)
      --title "…"           display title (default: from the package name)
      --description "…"     Plugin Manager description
      --command <name>      slash command the Host half registers
      --client              add a Client (browser) half and its slot stub
      --force               write into an existing directory

  plugin-kit verify [path]
      Run the packaging checklist: manifest and exports, Loader patch rows,
      locale display metadata, icon format and size, files coverage, detail
      document, Client declaration, and ESM syntax. When the path is a folder of
      bundles rather than one bundle, every bundle inside it is checked.
      Exit code 1 on errors.

  plugin-kit help`

/** Value of `--flag value`, or undefined. */
function flagValue(argv, flag) {
  const index = argv.indexOf(flag)
  if (index === -1) return undefined
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) throw new KitError(`${flag} needs a value`)
  return value
}

/** One positional argument after removing flags and their values. */
function positional(argv) {
  const out = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--client' || token === '--force') continue
    if (token === '--dir' || token === '--title' || token === '--description' || token === '--command') {
      index += 1
      continue
    }
    if (token.startsWith('--')) throw new KitError(`Unknown option ${token}`)
    out.push(token)
  }
  return out
}

async function main(argv) {
  const [command, ...rest] = argv
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    console.log(HELP)
    return 0
  }
  try {
    if (command === 'new' || command === 'scaffold') {
      const names = positional(rest)
      if (names.length === 0) throw new KitError(`A package name is required.\n\n${HELP}`)
      if (names.length > 1) throw new KitError('One package name per call')
      const parentDir = resolve(flagValue(rest, '--dir') ?? process.cwd())
      const result = await scaffold({
        parentDir,
        name: names[0],
        title: flagValue(rest, '--title'),
        description: flagValue(rest, '--description'),
        commandName: flagValue(rest, '--command'),
        client: rest.includes('--client'),
        force: rest.includes('--force'),
      })
      console.log(renderScaffold(result))
      return 0
    }
    if (command === 'verify' || command === 'check') {
      const paths = positional(rest)
      if (paths.length > 1) throw new KitError('Verify one directory per call')
      const result = await verifyAny({ dir: resolve(paths[0] ?? process.cwd()) })
      console.log(renderAnyReport(result))
      return result.ok ? 0 : 1
    }
    console.error(`Unknown command: ${command}\n\n${HELP}`)
    return 2
  } catch (error) {
    if (error instanceof KitError) {
      console.error(`plugin-kit: ${error.message}`)
      return 2
    }
    console.error(error)
    return 2
  }
}

process.exit(await main(process.argv.slice(2)))
