/**
 * Binary node codec exports over the bridge surface. Older bridges
 * without the codec refuse explicitly; bridges with it round-trip
 * through the real Rust codec, compressed frames included.
 */

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { describe, it } from 'node:test'
import * as bridgeHost from '@oxidezap/whatsapp-rust-bridge/host'
import { decodeBinaryNode, encodeBinaryNode } from '../index.ts'
import { isBoom } from '../Utils/boom.ts'

const bridgeHasCodec = typeof (bridgeHost as { encodeBinaryNode?: unknown }).encodeBinaryNode === 'function'

const node = {
	tag: 'message',
	attrs: { to: '15550000001@s.whatsapp.net', type: 'text', id: 'B1' },
	content: [
		{ tag: 'body', attrs: {}, content: 'hello' },
		{ tag: 'bytes', attrs: {}, content: new Uint8Array([1, 2, 3]) }
	]
}

describe('binary node codec exports', () => {
	it('round-trips nested nodes through the bridge codec when exposed', async () => {
		if (!bridgeHasCodec) return
		const packed = encodeBinaryNode(node)
		assert.equal(packed[0], 0)
		const back = await decodeBinaryNode(packed)
		assert.equal(back.tag, 'message')
		assert.deepEqual(back.attrs, node.attrs)
		const children = back.content as Array<{ tag: string; content: unknown }>
		const first = children[0]
		const second = children[1]
		assert.ok(first && second)
		assert.equal(first.content, 'hello')
		assert.deepEqual([...(second.content as Uint8Array)], [1, 2, 3])
	})

	it('decodes a compressed frame built independently of the codec', async () => {
		if (!bridgeHasCodec) return
		const plain = encodeBinaryNode({ tag: 'iq', attrs: { id: 'C1' }, content: 'x'.repeat(64) })
		const compressed = Buffer.concat([Buffer.from([2]), deflateSync(Buffer.from(plain.subarray(1)))])
		const back = await decodeBinaryNode(compressed)
		assert.equal(back.tag, 'iq')
		assert.equal(back.content, 'x'.repeat(64))
	})

	it('refuses explicitly when the installed bridge lacks the codec', async () => {
		if (bridgeHasCodec) return
		assert.throws(
			() => encodeBinaryNode(node),
			error => {
				assert.ok(isBoom(error))
				assert.equal(error.output.statusCode, 501)
				return true
			}
		)
		await assert.rejects(decodeBinaryNode(new Uint8Array([0, 1])), error => {
			assert.ok(isBoom(error))
			assert.equal(error.output.statusCode, 501)
			return true
		})
	})
})
