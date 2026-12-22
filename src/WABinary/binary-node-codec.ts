import * as bridgeHost from '@oxidezap/whatsapp-rust-bridge/host'
import type { BinaryNode } from '../Types/BinaryNode.ts'
import { Boom } from '../Utils/boom.ts'

type BridgeBinaryCodec = {
	encodeBinaryNode?: (node: BinaryNode) => Uint8Array
	decodeBinaryNode?: (bytes: Uint8Array) => unknown
}

const bridgeCodec = (): BridgeBinaryCodec => bridgeHost as BridgeBinaryCodec

const missingCodec = () =>
	new Boom('binary node codec is not available yet: the installed bridge does not expose it', { statusCode: 501 })

/**
 * Encode a binary node into its packed frame bytes through the bridge
 * binary codec. Upstream returns a Node `Buffer`; this package returns
 * the equivalent `Uint8Array` the bridge hands back.
 */
export const encodeBinaryNode = (node: BinaryNode): Uint8Array => {
	const codec = bridgeCodec()
	if (typeof codec.encodeBinaryNode !== 'function') throw missingCodec()
	return codec.encodeBinaryNode(node)
}

/**
 * Decode packed binary node frame bytes, compressed or plain, through
 * the bridge binary codec.
 */
export const decodeBinaryNode = async (buffer: Uint8Array): Promise<BinaryNode> => {
	const codec = bridgeCodec()
	if (typeof codec.decodeBinaryNode !== 'function') throw missingCodec()
	return (await codec.decodeBinaryNode(buffer)) as BinaryNode
}
