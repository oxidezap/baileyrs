import type { BinaryNode } from './BinaryNode.ts'

/**
 * What a {@link CallStanzaHandler} decided about acknowledging a `<call>` stanza.
 *
 * - `'baileys'`: the usual generic ack goes out once the stanza is processed.
 * - `'handled'`: the handler sends its own typed ack.
 *
 * In this implementation the engine owns call stanza acks, so a handler is
 * invoked for observation and plugin coordination. A `'handled'` decision
 * does not suppress the engine ack.
 */
export type CallStanzaAck = 'baileys' | 'handled'

export type CallStanzaDecision = {
	ack: CallStanzaAck
}

/**
 * Sees every `<call>` stanza before it is processed. Register one with
 * `sock.setCallStanzaHandler(handler)`. The `call` event still fires as
 * before. A handler that throws is logged and otherwise ignored.
 */
export type CallStanzaHandler = (
	node: BinaryNode
) => CallStanzaDecision | undefined | void | Promise<CallStanzaDecision | undefined | void>

export type WACallUpdateType =
	| 'offer'
	| 'ringing'
	| 'preaccept'
	| 'transport'
	| 'relaylatency'
	| 'timeout'
	| 'reject'
	| 'accept'
	| 'terminate'

export type WACallEvent = {
	chatId: string
	from: string
	/** Action-level call creator; may differ from `chatId` for companion-device signaling. */
	callCreator?: string
	callerPn?: string
	isGroup?: boolean
	groupJid?: string
	id: string
	date: Date
	isVideo?: boolean
	status: WACallUpdateType
	offline: boolean
	latencyMs?: number
	// ── baileyrs additions: bridge surfaces these fields, upstream Baileys
	// today only carries the subset above. Kept optional + named after the
	// bridge fields so consumers using upstream's type don't break.

	/** ISO country code on `offer` (e.g. `"BR"`, `"US"`). */
	callerCountryCode?: string
	/** Device class string from the offer (e.g. `"web"`, `"mobile"`). */
	deviceClass?: string
	/** `true` for group-call invites the recipient can join late. */
	joinable?: boolean
	/** Codec names advertised on the offer (e.g. `["opus", "g722"]`). */
	audio?: string[]
	/** Total call duration in **seconds** — only on `terminate`. */
	duration?: number
	/** Active audio-stream duration in **seconds** — only on `terminate`. */
	audioDuration?: number
	/** Stanza-level `id` (distinct from `id`/`callId`). */
	stanzaId?: string
	/** Pushname on the call offer. */
	notify?: string
	/** Platform string from the offer (e.g. `"web"`, `"smbi"`). */
	platform?: string
	/** WhatsApp client version on the caller side. */
	version?: string
}
