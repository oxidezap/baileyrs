import {
	BinaryReader,
	calculateSignature,
	generateKeyPair,
	sha256,
	verifySignature
} from '@oxidezap/whatsapp-rust-bridge'

const message = new Uint8Array([1, 2, 3])
const digest = Buffer.from(sha256(message)).toString('hex')
if (digest !== '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81') {
	throw new Error('Unexpected SHA-256 digest')
}
console.log('BRIDGE_SHA256_OK')

const key = generateKeyPair()
const signature = calculateSignature(key.privKey, message)
if (!verifySignature(key.pubKey, message, signature)) throw new Error('Bridge signature verification failed')
console.log('BRIDGE_SIGNATURE_OK')

const reader = new BinaryReader(new Uint8Array([8, 42]))
const [field, wireType] = reader.tag()
if (field !== 1 || wireType !== 0 || reader.uint32() !== 42) throw new Error('Unexpected protobuf field')
console.log('BRIDGE_PROTOBUF_OK')
