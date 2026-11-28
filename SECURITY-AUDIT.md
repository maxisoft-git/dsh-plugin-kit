# Security audit — dsh-plugin-kit

**Version audited:** 0.1.0 · **Date:** 2026-11-28 · **Reviewed by:** the read-only
`security-audit` agent preset in DeepSeek Harness.

**Method:** static review of this repository's Host and Client code, manifest, patch and
packaging, followed by the plugin's own smoke tests after every fix. No code was executed
during the audit itself; nothing outside this repository was reviewed: DSH itself,
`node_modules`, and third-party services are out of scope.

## Data flow

The kit never touches the network. It writes a bundle directory inside the session workspace,
reads the directory it is asked to verify, and parses JavaScript by piping the source to
`node --check` on stdin. No install, no `npm`/`pnpm`, no lifecycle scripts.

## Findings and fixes

| id | severity | problem | fix |
|---|---|---|---|
| PK-1 | blocker | The model tool accepted an absolute or `..` `dir` and a `force` switch, so a prompt-injected session could write a bundle anywhere on disk and overwrite an existing one. | `dir` is confined to the session directory; the tool no longer exposes `force` (the human CLI keeps `--force`); files are created with the exclusive `wx` flag. |
| PK-2 | high | A `title` containing `*/` closed the generated `/** … */` comment and injected a statement into `index.js`; the file still parsed, so `verify` passed it. | `oneLine()` neutralises `*/`; `verify` now fails any Host entry whose first statement is not an `import`/`export`, which catches the whole class rather than the instance. |
| PK-3 | medium | `verify` joined `exports`, `icon`, `files` and `dsh.bundle.patch` onto the audited directory without containment, so a manifest could point outside it. | Every declared path is checked with a containment predicate and reported as "escapes the package directory". |
| PK-4 | low | Up to 40 syntax spawns per bundle with no timeout, and every discovered child bundle was verified. | `spawnSync` has a 10 s timeout; one folder run verifies at most 50 bundles and reports the rest as skipped. |
| PK-5 | low | `bareName()` was the only thing between a package name and a joined path. | The derived directory name is asserted to contain no `/`, `\\` or `..` and not to start with a dot. |

## Verified guarantees

- The only child process is `spawnSync(process.execPath, ['--check', '--input-type=module'])` with a fixed argv and the code on stdin — no shell, no interpolation.
- `verify` never imports, executes or installs the bundle it checks; it reads files and parses them.
- Generated bundles carry no `scripts` field, so scaffolding cannot introduce an install hook.
- Manifest and locale files are written with `JSON.stringify`, command names are validated by `COMMAND_NAME_RE`.
- Icons and detail documents are bounded (256 KiB / 1 MiB) and an SVG is rejected if it contains `script`, `foreignObject` or `image`.

## Residual risk

`verify` is a packaging checklist, not a security proof: it says a bundle is shaped the way
DSH expects, not that its code is safe. Read the code of any bundle you install.
