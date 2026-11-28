/**
 * dsh-plugin-kit — Host half.
 *
 * Two human slash commands and one model tool over the same core:
 *
 *   /new-plugin <package-name> [--title "…"] [--description "…"] [--client]
 *               [--dir <parent>] [--command <name>] [--force]
 *   /verify-plugin [path]
 *   plugin_kit { action: "scaffold" | "verify", … }
 *
 * A scaffold and a packaging checklist are operations on ordinary files, not
 * conversation, so the commands create no model message. The bundle is written
 * with Node file I/O into the session's own working directory.
 */
import { resolve, sep } from 'node:path'
import { KitError, renderAnyReport, renderScaffold, scaffold, verifyAny } from './lib/kit.mjs'

/** Stable Loader row id. */
export const name = 'plugin-kit'

/** `commands` is required; the tool half mounts only where a tools registry exists. */
export const inject = ['commands']

const NEW_USAGE = 'Usage: /new-plugin <package-name> [--title "…"] [--description "…"] [--client] [--dir <parent>] [--command <name>] [--force]'

const VERIFY_USAGE = 'Usage: /verify-plugin [path]'

/** Command-line tokens with plain-quote grouping: `--title "Two words"`. */
function tokenize(input) {
  const tokens = []
  let current = ''
  let quote
  for (const char of String(input)) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current !== '') {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (current !== '') tokens.push(current)
  return tokens
}

/** The directory the session works in; newest sessions may not have one yet. */
function sessionDirectory(ctx, agent) {
  try {
    const service = ctx.workingDirectory
    if (service !== undefined && typeof service.get === 'function') {
      const directory = service.get(agent.session)
      if (typeof directory === 'string' && directory !== '') return directory
    }
  } catch {
    // Service absent or the session has no directory: fall back below.
  }
  const header = agent?.session?.header?.cwd
  if (typeof header === 'string' && header !== '') return header
  return process.cwd()
}

/** Flags and the positional package name of `/new-plugin`. */
function parseNewArguments(rawInput) {
  const tokens = tokenize(rawInput)
  const options = { client: false, force: false }
  const positional = []
  const valueFlags = {
    '--title': 'title',
    '--description': 'description',
    '--dir': 'parentDir',
    '--command': 'commandName',
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '--client') {
      options.client = true
      continue
    }
    if (token === '--force') {
      options.force = true
      continue
    }
    if (valueFlags[token] !== undefined) {
      const value = tokens[index + 1]
      if (value === undefined) throw new KitError(`${token} needs a value. ${NEW_USAGE}`)
      options[valueFlags[token]] = value
      index += 1
      continue
    }
    if (token.startsWith('--')) throw new KitError(`Unknown option ${token}. ${NEW_USAGE}`)
    positional.push(token)
  }
  if (positional.length === 0) throw new KitError(NEW_USAGE)
  if (positional.length > 1) throw new KitError(`One package name per call. ${NEW_USAGE}`)
  options.name = positional[0]
  return options
}

/** Message for a failed command or tool call; a defect keeps its stack in the log. */
function describeError(error, ctx) {
  if (error instanceof KitError) return error.message
  ctx.logger?.warn?.(`plugin-kit: ${String(error?.stack ?? error)}`)
  return `Unexpected failure: ${String(error?.message ?? error)}`
}

/**
 * The model-facing tool: one definition, two actions, same core as the commands.
 * A failed operation returns `ok: false` with the reason instead of throwing, so
 * the model reads a result rather than an error string.
 * @param ctx - Host context used to resolve the session directory.
 * @returns a registry-ready tool definition.
 */
export function createPluginKitTool(ctx) {
  return {
    name: 'plugin_kit',
    description:
      'Scaffold or verify a DeepSeek Harness plugin bundle in the workspace. action "scaffold" writes a new bundle directory (manifest, Loader patch, Host entry with one working slash command, icon, locales, README); action "verify" runs the packaging checklist: manifest and exports, patch row ids, inject form, icon format and size limit, locale title and description, files coverage, detail document, Client-half declaration and ES-module syntax. Directories come from the session working directory unless dir is given. Nothing is installed into the profile: adding a bundle stays an explicit Plugins action, and verification cannot prove the plugin works until a session exercises it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['scaffold', 'verify'],
          description: 'scaffold creates a bundle; verify checks an existing one',
        },
        name: {
          type: 'string',
          description: 'Package name for scaffold, e.g. dsh-my-plugin or @local/my-plugin. Required for scaffold.',
        },
        dir: {
          type: 'string',
          description: 'For scaffold: the parent directory to create the bundle in. For verify: the bundle directory itself. Relative paths resolve against the session directory; omit for the session directory.',
        },
        title: {
          type: 'string',
          description: 'Display title for scaffold; defaults to a sentence-case title derived from the name',
        },
        description: {
          type: 'string',
          description: 'Plugin Manager description for scaffold: what it does, where it is triggered, what changes when it is off',
        },
        command: {
          type: 'string',
          description: 'Slash-command name the scaffolded Host half registers; defaults to the name without a dsh- prefix',
        },
        client: {
          type: 'boolean',
          description: 'Scaffold a Client (browser) half with one composer-dock slot stub',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' }, ok: { type: 'boolean' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const base = sessionDirectory(ctx, exec?.agent)
      const action = args?.action
      try {
        if (action === 'scaffold') {
          if (typeof args.name !== 'string' || args.name.trim() === '') {
            throw new KitError('name is required for action "scaffold"')
          }
          const parentDir = confinedDirectory(base, args.dir)
          const result = await scaffold({
            parentDir,
            name: args.name,
            title: args.title,
            description: args.description,
            commandName: args.command,
            client: args.client === true,
            // The model-facing tool never overwrites an existing directory: the
            // human CLI keeps `--force` for that deliberate action.
            force: false,
          })
          return { text: renderScaffold(result), ok: true }
        }
        if (action === 'verify') {
          const dir = confinedDirectory(base, args.dir)
          const result = await verifyAny({ dir })
          return { text: renderAnyReport(result), ok: result.ok }
        }
        throw new KitError(`Unknown action ${JSON.stringify(action)} — use "scaffold" or "verify"`)
      } catch (error) {
        return { text: describeError(error, ctx), ok: false }
      }
    },
  }
}

/**
 * Register both commands plus the tool; unloading the plugin removes them.
 * @param ctx - Host context.
 */
/**
 * Resolve a model-supplied `dir` inside the session directory. The scaffold
 * writes files, so an absolute path or `..` escape must not win: the tool is a
 * workspace-local action, not a filesystem tool.
 * @param base - The session directory.
 * @param value - The caller's `dir`, when present.
 * @returns The resolved directory.
 */
function confinedDirectory(base, value) {
  if (value === undefined) return base
  const root = resolve(base)
  const target = resolve(root, value)
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new KitError('dir must stay inside the session directory')
  }
  return target
}

export function apply(ctx) {
  // Registration is owned by this plugin's context: the registry disposes it on
  // unload, so no explicit effect wrapper is needed (same shape as shipped
  // command producers such as dsh-command-goal).
  ctx.commands.register({
    name: 'new-plugin',
    description: 'Scaffold a DeepSeek Harness plugin bundle in the session directory',
    input: { hint: '<package-name> [--title "…"] [--client]' },
    handler: async invocation => {
      const base = sessionDirectory(ctx, invocation.agent)
      try {
        const options = parseNewArguments(invocation.rawInput)
        const parentDir = options.parentDir === undefined ? base : resolve(base, options.parentDir)
        const result = await scaffold({ ...options, parentDir })
        return { kind: 'success', text: renderScaffold(result) }
      } catch (error) {
        return { kind: 'error', text: describeError(error, ctx) }
      }
    },
  })

  ctx.commands.register({
    name: 'verify-plugin',
    description: 'Check a plugin bundle against the packaging checklist',
    input: { hint: '[path]' },
    handler: async invocation => {
      const base = sessionDirectory(ctx, invocation.agent)
      const tokens = tokenize(invocation.rawInput)
      if (tokens.length > 1) return { kind: 'error', text: VERIFY_USAGE }
      const dir = tokens[0] === undefined ? base : resolve(base, tokens[0])
      try {
        const result = await verifyAny({ dir })
        return { kind: result.ok ? 'success' : 'error', text: renderAnyReport(result) }
      } catch (error) {
        return { kind: 'error', text: describeError(error, ctx) }
      }
    },
  })

  // The tool half is optional: a composition without a tools registry still
  // gets the commands.
  ctx.inject(['tools'], toolCtx => {
    toolCtx.tools.register(createPluginKitTool(toolCtx))
  })
}
