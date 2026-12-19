/**
 * The one host-surface export the calling plugin needs that this package
 * can already provide honestly: serializing a signed device identity the
 * caller holds. Expected bytes are pinned from the wire format field by
 * field, independent of the codec under test.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { encodeSignedDeviceIdentity } from '../index.ts'

const account = {
	details: new Uint8Array([1, 2, 3]),
	accountSignatureKey: new Uint8Array([9]),
	accountSignature: new Uint8Array([8]),
	deviceSignature: new Uint8Array([7])
}

describe('encodeSignedDeviceIdentity', () => {
	it('encodes every field with the signature key when included', () => {
		assert.equal(Buffer.from(encodeSignedDeviceIdentity(account, true)).toString('hex'), '0a030102031201091a0108220107')
	})

	it('omits the signature key when not included or empty', () => {
		assert.equal(Buffer.from(encodeSignedDeviceIdentity(account, false)).toString('hex'), '0a030102031a0108220107')
		assert.equal(
			Buffer.from(encodeSignedDeviceIdentity({ ...account, accountSignatureKey: new Uint8Array() }, true)).toString(
				'hex'
			),
			'0a030102031a0108220107'
		)
		// The caller's account object is not mutated.
		assert.deepEqual([...(account.accountSignatureKey ?? [])], [9])
	})
})
