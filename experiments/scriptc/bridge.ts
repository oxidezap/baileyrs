import { sha256 } from '@oxidezap/whatsapp-rust-bridge'

const digest = sha256(new Uint8Array([1, 2, 3]))
const expected = '039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81'
if (Buffer.from(digest).toString('hex') !== expected) throw new Error('Unexpected bridge SHA-256')
console.log('BRIDGE_SHA256_OK')
