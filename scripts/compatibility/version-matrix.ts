#!/usr/bin/env node

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runVersionMatrix } from './version-matrix-core.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const usage = `Baileyrs upstream version matrix

Usage:
  node scripts/compatibility/version-matrix.ts --installs <dir> [options]

Options:
  --installs <dir>     Directory holding one isolated install per version,
                       laid out as <dir>/<version>/package/package.json
  --tarballs <dir>     Directory holding baileys-<version>.tgz files whose
                       integrity and shasum are verified before auditing
  --local <file>       Local declaration entry (default: lib/index.d.ts)
  --details            Include missing, mismatch and extra items per version
  --max-depth <number> Recursive field depth (default: 3)
  --output <file>      Write the JSON snapshot to a file instead of stdout
  --help               Show this help
`

interface CliOptions {
	installs?: string
	tarballs?: string
	local?: string
	details?: boolean
	maxDepth?: number
	output?: string
	help?: boolean
}

const parseCliArguments = (arguments_: string[]): CliOptions => {
	const options: CliOptions = {}
	for (let index = 0; index < arguments_.length; index++) {
		const option = arguments_[index]!
		if (option === '--help' || option === '-h') {
			options.help = true
			continue
		}
		if (option === '--details') {
			options.details = true
			continue
		}
		const name = option.split('=', 1)[0]
		if (!name || !['--installs', '--tarballs', '--local', '--max-depth', '--output'].includes(name)) {
			throw new Error(`unknown option: ${option}`)
		}
		const inline = option.indexOf('=')
		const value = inline >= 0 ? option.slice(inline + 1) : arguments_[++index]
		if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`)
		switch (name) {
			case '--installs':
				options.installs = value
				break
			case '--tarballs':
				options.tarballs = value
				break
			case '--local':
				options.local = value
				break
			case '--output':
				options.output = value
				break
			case '--max-depth': {
				const depth = Number(value)
				if (!Number.isInteger(depth) || depth < 0) throw new Error(`--max-depth must be a non-negative integer`)
				options.maxDepth = depth
				break
			}
		}
	}
	return options
}

const resolveFromRoot = (value: string) => (value.startsWith('/') ? value : resolve(root, value))

export const runCli = (arguments_: string[]): number => {
	const options = parseCliArguments(arguments_)
	if (options.help) {
		process.stdout.write(usage)
		return 0
	}
	if (!options.installs) throw new Error('--installs is required')
	const snapshot = runVersionMatrix({
		localEntry: resolveFromRoot(options.local ?? 'lib/index.d.ts'),
		installsDir: resolveFromRoot(options.installs),
		...(options.tarballs ? { tarballsDir: resolveFromRoot(options.tarballs) } : {}),
		includeItems: options.details ?? false,
		...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {})
	})
	const rendered = `${JSON.stringify(snapshot, null, 2)}\n`
	if (options.output) {
		const output = resolveFromRoot(options.output)
		mkdirSync(dirname(output), { recursive: true })
		writeFileSync(output, rendered)
		process.stdout.write(`version matrix snapshot written to ${output}\n`)
	} else {
		process.stdout.write(rendered)
	}
	return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		process.exitCode = runCli(process.argv.slice(2))
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
		process.exitCode = 2
	}
}
