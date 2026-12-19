import { proto } from '../WAProto/runtime.ts'

/**
 * Encode an `ADVSignedDeviceIdentity` for the wire, dropping the account
 * signature key when it is not being included or carries no bytes. This
 * only serializes an identity the caller already holds; it creates no
 * keys and performs no signing.
 */
export const encodeSignedDeviceIdentity = (
	account: proto.IADVSignedDeviceIdentity,
	includeSignatureKey: boolean
): Uint8Array => {
	const copy = { ...account }
	if (!includeSignatureKey || !copy.accountSignatureKey?.length) {
		copy.accountSignatureKey = null
	}
	return proto.ADVSignedDeviceIdentity.encode(copy).finish()
}
