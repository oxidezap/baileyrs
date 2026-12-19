import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

// The 7.2.4 schema inputs for the WAProto facade generator. The npm
// tarballs ship neither file, so they are vendored from the v7.2.4 tag
// (packages/proto) with the packaged protococktail bytes tied to the same
// tag by blob hash equality, verified when these fixtures were vendored.
// The pins below turn any byte drift into a loud failure instead of a
// silently shifted schema.
const fixtureDir = resolve(fileURLToPath(new URL('.', import.meta.url)), '../fixtures/waproto-7.2.4')
const sha256 = (name: string) =>
	createHash('sha256')
		.update(readFileSync(join(fixtureDir, name)))
		.digest('hex')

describe('waproto 7.2.4 vendored schema inputs', () => {
	it('keeps the exact tag bytes', () => {
		assert.equal(sha256('WAProto.proto'), '176f8b75a801d86302430a33439e0584afb7e89b80039a9fa42355db2fd4bc6a')
		assert.equal(sha256('metadata.json'), '0fb7ece17a16a0a4771b5d84474ba2dacf2c7e5a7b1e3680e5b690ba6affe270')
	})

	it('binds the revision to the waVersion and the declaration counts', () => {
		const metadata = JSON.parse(readFileSync(join(fixtureDir, 'metadata.json'), 'utf8')) as {
			revision: number
			waVersion: number[]
		}
		assert.equal(metadata.waVersion[2], metadata.revision)

		const proto = readFileSync(join(fixtureDir, 'WAProto.proto'), 'utf8')
		assert.equal([...proto.matchAll(/^message [A-Za-z0-9_]+/gm)].length, 226)
		assert.equal([...proto.matchAll(/^[ \t]+message [A-Za-z0-9_]+/gm)].length, 416)
		assert.equal([...proto.matchAll(/^enum [A-Za-z0-9_]+/gm)].length, 16)
	})
})
