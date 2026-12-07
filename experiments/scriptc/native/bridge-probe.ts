import { sha256 } from '@oxidezap/whatsapp-rust-bridge'

const digest = Buffer.from(sha256(new Uint8Array([1, 2, 3]))).toString('hex')
if (digest !== '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81') {
	throw new Error('Unexpected SHA-256 digest')
}
console.log('BRIDGE_SHA256_OK')
