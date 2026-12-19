import type { proto } from '../WAProto/runtime.ts'
import type { WALocationMessage, WAMediaUpload } from './Message.ts'

/**
 * Header of an interactive message or carousel card.
 * Set at most one of `image`, `video`, `document` or `location`.
 */
export type InteractiveHeader = {
	title?: string
	subtitle?: string
	/** JPEG thumbnail shown when the header has no media */
	jpegThumbnail?: Uint8Array
	image?: WAMediaUpload
	video?: WAMediaUpload
	document?: WAMediaUpload
	/** MIME type of `document` */
	mimetype?: string
	/** File name of `document` */
	fileName?: string
	/** WA Web ignores location headers; the phone apps show them */
	location?: WALocationMessage
}

/** One row of a `single_select` native flow button */
export type NativeFlowListRow = {
	id: string
	title: string
	description?: string
	header?: string
}

export type NativeFlowListSection = {
	title?: string
	highlightLabel?: string
	rows: NativeFlowListRow[]
}

/**
 * A native flow button. The typed variants build `buttonParamsJson` for
 * you. Use `{ name, buttonParamsJson }` (or `{ name, params }`) for any
 * other flow.
 */
export type NativeFlowButton =
	| {
			type: 'quick_reply'
			id: string
			text: string
	  }
	| {
			type: 'cta_url'
			text: string
			url: string
			merchantUrl?: string
	  }
	| {
			type: 'cta_call'
			text: string
			phoneNumber: string
	  }
	| {
			type: 'cta_copy'
			text: string
			code: string
	  }
	| {
			type: 'single_select'
			title: string
			sections: NativeFlowListSection[]
	  }
	| {
			type: 'send_location'
			text?: string
	  }
	| {
			name: string
			buttonParamsJson?: string
			params?: Record<string, unknown>
	  }

export type NativeFlowOptions = {
	buttons: NativeFlowButton[]
	messageParamsJson?: string
	/** WhatsApp renders only version 1. Defaults to 1. */
	messageVersion?: number
}

/** A card of a carousel. The header must carry an image or a video. */
export type InteractiveCarouselCard = {
	header: InteractiveHeader
	body?: string
	footer?: string
	buttons: NativeFlowButton[]
}

export type InteractiveCarouselOptions = {
	cards: InteractiveCarouselCard[]
	cardType?: proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType
	/** WhatsApp renders only version 1. Defaults to 1. */
	messageVersion?: number
}

/** An `interactiveMessage`. Set exactly one of `nativeFlow` or `carousel`. */
export type InteractiveMessageOptions = {
	body?: string
	footer?: string
	header?: InteractiveHeader
	nativeFlow?: NativeFlowOptions
	carousel?: InteractiveCarouselOptions
}

/**
 * Header of `replyButtons` or a `templateMessage`: a title or one media item.
 * `subtitle` and `jpegThumbnail` are not used.
 */
export type ButtonsHeader = Omit<InteractiveHeader, 'subtitle' | 'jpegThumbnail'>

/** A reply button of `replyButtons`, sent as a native flow quick reply. The proto shape is accepted too. */
export type ReplyButton = { id: string; text: string } | proto.Message.ButtonsMessage.IButton

export type ReplyButtonsOptions = {
	/** Main text, or the caption of the header media */
	body: string
	footer?: string
	header?: ButtonsHeader
	buttons: ReplyButton[]
}

/** A button of a `templateMessage`. The proto shape is accepted too. */
export type TemplateButton =
	| {
			type: 'quick_reply'
			id: string
			text: string
	  }
	| {
			type: 'url'
			text: string
			url: string
	  }
	| {
			type: 'call'
			text: string
			phoneNumber: string
	  }
	| proto.IHydratedTemplateButton

export type TemplateOptions = {
	/** Main text, or the caption of the header media */
	body: string
	footer?: string
	header?: ButtonsHeader
	buttons: TemplateButton[]
	templateId?: string
}

/** A row of a `listMessage`. The proto shape (`rowId`) is accepted too. */
export type ListRow = { id: string; title: string; description?: string } | proto.Message.ListMessage.IRow

export type ListSection = {
	title?: string
	rows: ListRow[]
}

export type ListOptions = {
	/** Main text */
	body: string
	/** Label of the button that opens the list */
	buttonText: string
	sections: ListSection[]
	title?: string
	footer?: string
}

/** Payload of an `interactiveResponseMessage` you send in reply to a native flow */
export type NativeFlowResponseOptions = {
	/** Native flow name, for example `galaxy_message` */
	name: string
	/** Serialised with `JSON.stringify` when `paramsJson` is not set */
	params?: Record<string, unknown>
	paramsJson?: string
	/** Defaults to 1 */
	version?: number
	/** Text shown in the reply bubble */
	body?: string
}
