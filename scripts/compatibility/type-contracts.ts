import {
	type makeEventBuffer as upstreamMakeEventBuffer,
	type makeWASocket as upstreamMakeWASocket,
	type handleIdentityChange as upstreamHandleIdentityChange,
	type proto as upstreamProto,
	type BaileysEventEmitter as UpstreamEventEmitter,
	type BaileysEventMap as UpstreamEventMap,
	type AlbumMessageOptions as UpstreamAlbumMessageOptions,
	type CatalogCollection as UpstreamCatalogCollection,
	type GroupMetadata as UpstreamGroupMetadata,
	type GroupParticipant as UpstreamGroupParticipant,
	type IdentityChangeContext as UpstreamIdentityChangeContext,
	type MediaDecryptionKeyInfo as UpstreamMediaDecryptionKeyInfo,
	type PossiblyExtendedCacheStore as UpstreamPossiblyExtendedCacheStore,
	type Product as UpstreamProduct,
	type SignalRepository as UpstreamSignalRepository,
	type SocketConfig as UpstreamSocketConfig,
	type WAMediaUploadFunction as UpstreamWAMediaUploadFunction,
	type WAMessage as UpstreamWAMessage
} from 'baileys'
import {
	type makeWASocket as localMakeWASocket,
	type handleIdentityChange as localHandleIdentityChange,
	type proto as localProto,
	type BaileysEventMap as LocalEventMap,
	type BaileysEventEmitter as LocalEventEmitter,
	type AlbumMessageOptions as LocalAlbumMessageOptions,
	type CatalogCollection as LocalCatalogCollection,
	type GroupMetadata as LocalGroupMetadata,
	type GroupParticipant as LocalGroupParticipant,
	type IdentityChangeContext as LocalIdentityChangeContext,
	type MediaDecryptionKeyInfo as LocalMediaDecryptionKeyInfo,
	type PossiblyExtendedCacheStore as LocalPossiblyExtendedCacheStore,
	type Product as LocalProduct,
	type SignalRepository as LocalSignalRepository,
	type SocketConfig as LocalSocketConfig,
	type WAMediaUploadFunction as LocalWAMediaUploadFunction,
	type WAMessage as LocalWAMessage
} from '../../lib/index.js'
import type { makeEventBuffer as localMakeEventBuffer } from '../../lib/Utils/event-buffer.js'

type Assert<T extends true> = T
type Assignable<From, To> = [From] extends [To] ? true : false
type Exact<Left, Right> =
	Assignable<Left, Right> extends true ? (Assignable<Right, Left> extends true ? true : false) : false

// Core group contracts used by metadata caches and permission systems.
type GroupParticipantExact = Assert<Exact<LocalGroupParticipant, UpstreamGroupParticipant>>
type GroupMetadataLocalToUpstream = Assert<Assignable<LocalGroupMetadata, UpstreamGroupMetadata>>
type GroupMetadataUpstreamToLocal = Assert<Assignable<UpstreamGroupMetadata, LocalGroupMetadata>>

// The generated declaration facade extends the upstream WAProto contract with
// additive whatsapp-rust messages, optional fields, and enum members while
// preserving every upstream member and type signature for Baileys consumers
// (full structural member parity across all 498 classes/namespaces/enums is
// also enforced by `waproto-drift.test.ts` via `audit-core`).
type ProtoNamespaceKeysBackwardCompat = Assert<Assignable<keyof typeof upstreamProto, keyof typeof localProto>>
type WAMessageBackwardCompat = Assert<Assignable<UpstreamWAMessage, LocalWAMessage>>
type ProtoCoreInterfacesBackwardCompat = Assert<
	Assignable<
		{
			context: upstreamProto.IContextInfo
			conversation: upstreamProto.IConversation
			historySync: upstreamProto.IHistorySync
			sticker: upstreamProto.Message.IStickerMessage
			webMessageInfo: upstreamProto.IWebMessageInfo
		},
		{
			context: localProto.IContextInfo
			conversation: localProto.IConversation
			historySync: localProto.IHistorySync
			sticker: localProto.Message.IStickerMessage
			webMessageInfo: localProto.IWebMessageInfo
		}
	>
>

// Wire schemas intentionally model presence, not every contextual invariant.
// A raw payment request may omit its receiver in both public proto surfaces.
// Without outer receiver metadata, however, a group-payment request needs a
// non-null receiver for the captured client parser. This refinement models
// only that receiver invariant; it does not claim that every payment field is
// valid. Keep it development-only so relayMessage retains the exact upstream
// signature, while schema renames/nullability drift fail this typecheck.
type RequirePresent<T, Keys extends keyof T> = Omit<T, Keys> & {
	[Key in Keys]-?: Exclude<T[Key], null | undefined>
}
type IsOptional<T, Key extends keyof T> = {} extends Pick<T, Key> ? true : false
type LocalRawPaymentRequest = localProto.Message.IRequestPaymentMessage
type UpstreamRawPaymentRequest = upstreamProto.Message.IRequestPaymentMessage
type RawPaymentRequestBackwardCompat = Assert<Assignable<UpstreamRawPaymentRequest, LocalRawPaymentRequest>>
type RawPaymentReceiverOptionalExact = Assert<
	Exact<IsOptional<LocalRawPaymentRequest, 'requestFrom'>, IsOptional<UpstreamRawPaymentRequest, 'requestFrom'>>
>
type RawPaymentReceiverRemainsOptional = Assert<IsOptional<LocalRawPaymentRequest, 'requestFrom'>>
type LocalGroupPaymentRequestWithReceiver = RequirePresent<LocalRawPaymentRequest, 'requestFrom'>
type UpstreamGroupPaymentRequestWithReceiver = RequirePresent<UpstreamRawPaymentRequest, 'requestFrom'>
type GroupPaymentRequestWithReceiverBackwardCompat = Assert<
	Assignable<UpstreamGroupPaymentRequestWithReceiver, LocalGroupPaymentRequestWithReceiver>
>
type GroupPaymentReceiverRequired = Assert<
	IsOptional<LocalGroupPaymentRequestWithReceiver, 'requestFrom'> extends false ? true : false
>
type GroupPaymentReceiverType = Assert<Exact<LocalGroupPaymentRequestWithReceiver['requestFrom'], string>>

// Public type-only contracts should remain exact even when their behavior is
// implemented by a different runtime layer.
type AlbumMessageOptionsExact = Assert<Exact<LocalAlbumMessageOptions, UpstreamAlbumMessageOptions>>
type CatalogCollectionExact = Assert<Exact<LocalCatalogCollection, UpstreamCatalogCollection>>
type ProductExact = Assert<Exact<LocalProduct, UpstreamProduct>>
type MediaDecryptionKeyInfoExact = Assert<Exact<LocalMediaDecryptionKeyInfo, UpstreamMediaDecryptionKeyInfo>>
type PossiblyExtendedCacheStoreExact = Assert<
	Exact<LocalPossiblyExtendedCacheStore, UpstreamPossiblyExtendedCacheStore>
>
type SignalRepositoryExact = Assert<Exact<LocalSignalRepository, UpstreamSignalRepository>>
type LocalSignalRepositoryWithLIDStore = ReturnType<LocalSocketConfig['makeSignalRepository']>
type UpstreamSignalRepositoryWithLIDStore = ReturnType<UpstreamSocketConfig['makeSignalRepository']>
type LocalPublicLIDMappingStore = Pick<
	LocalSignalRepositoryWithLIDStore['lidMapping'],
	keyof LocalSignalRepositoryWithLIDStore['lidMapping']
>
type UpstreamPublicLIDMappingStore = Pick<
	UpstreamSignalRepositoryWithLIDStore['lidMapping'],
	keyof UpstreamSignalRepositoryWithLIDStore['lidMapping']
>
type MakeSignalRepositoryParametersExact = Assert<
	Exact<Parameters<LocalSocketConfig['makeSignalRepository']>, Parameters<UpstreamSocketConfig['makeSignalRepository']>>
>
type MakeSignalRepositoryPublicReturnExact = Assert<
	Exact<
		Omit<LocalSignalRepositoryWithLIDStore, 'lidMapping'> & { lidMapping: LocalPublicLIDMappingStore },
		Omit<UpstreamSignalRepositoryWithLIDStore, 'lidMapping'> & { lidMapping: UpstreamPublicLIDMappingStore }
	>
>
// Integration branch only: the local MediaType domain is widened to the
// upstream 7.2.4 set (sticker-pack, thumbnail-sticker-pack) that the pinned
// main-preview bridge uploads, while the rc14 upstream type lacks both
// tokens. Exactness against rc14 is therefore intentionally relinquished
// here in favour of the surviving direction, and returns with the pin bump.
type WAMediaUploadFunctionExact = Assert<Assignable<LocalWAMediaUploadFunction, UpstreamWAMediaUploadFunction>>

// The local identity helper intentionally accepts the narrow cache behavior it
// consumes instead of naming a concrete cache package. Existing upstream
// contexts remain accepted, and the local handler remains substitutable where
// the upstream handler type is expected.
type IdentityChangeContextUpstreamToLocal = Assert<
	Assignable<UpstreamIdentityChangeContext, LocalIdentityChangeContext>
>
type IdentityChangeHandlerLocalToUpstream = Assert<
	Assignable<typeof localHandleIdentityChange, typeof upstreamHandleIdentityChange>
>

// Event payloads touched by the compatibility translation layer.
type GroupParticipantsEventExact = Assert<
	Exact<LocalEventMap['group-participants.update'], UpstreamEventMap['group-participants.update']>
>
type GroupsUpsertEventExact = Assert<Exact<LocalEventMap['groups.upsert'], UpstreamEventMap['groups.upsert']>>
type GroupsUpdateEventExact = Assert<Exact<LocalEventMap['groups.update'], UpstreamEventMap['groups.update']>>
type JoinRequestEventExact = Assert<Exact<LocalEventMap['group.join-request'], UpstreamEventMap['group.join-request']>>

// The base emitter and the richer buffer return contract must remain usable in
// both directions. This catches accidental additions to the base interface as
// well as missing buffer lifecycle methods.
//
// Upstream's map is not copied verbatim: `app-state-sync.failed` (bridge 0.10.0, #55)
// and the stub fields pinned below are deliberate, so a new addition still fails.
const INTENDED_EVENT_ADDITIONS = [
	'app-state-sync.failed',
	'labels.sublist',
	// Upstream 7.2 business events. They have no counterpart in the pinned
	// rc14 map, so they are local additions against this pin.
	'agent.update',
	'chat-assignment.update'
] as const
// Bridge main adds a distinct sublist event; keep its extension contract exact.
type LabelSublistEventExact = Assert<
	Exact<
		LocalEventMap['labels.sublist'],
		{
			predefinedId: number
			chatJid: string
			change: 'upsert' | 'remove'
			subListId?: number
			actionTimestamp?: string
			fromFullSync: boolean
		}
	>
>
type IntendedEventAdditions = (typeof INTENDED_EVENT_ADDITIONS)[number]
type EventNamesExact = Assert<Exact<Exclude<keyof LocalEventMap, IntendedEventAdditions>, keyof UpstreamEventMap>>
type AdditiveProtoEventKeys =
	| 'messaging-history.set'
	| 'messaging-history.status'
	| 'chats.upsert'
	| 'chats.update'
	| 'messages.update'
	| 'messages.upsert'
	| 'settings.update'
// Consumer handler compatibility: emitted payloads stay assignable to upstream
// handlers (including `call` and all non-proto-enum-widened events). The 7
// proto-enum-widened events preserve upstream-to-local payload shape here and
// are verified member-by-member by `audit-core`.
type EventMapLocalToUpstream = Assert<
	Assignable<
		Pick<LocalEventMap, Exclude<keyof UpstreamEventMap, AdditiveProtoEventKeys>>,
		Pick<UpstreamEventMap, Exclude<keyof UpstreamEventMap, AdditiveProtoEventKeys>>
	>
>
type AdditiveProtoNonConditionalKeys = Exclude<AdditiveProtoEventKeys, 'chats.update'>
type AdditiveProtoEventsBackwardCompat = Assert<
	Assignable<
		Pick<UpstreamEventMap, AdditiveProtoNonConditionalKeys> & {
			'chats.update': Array<Omit<UpstreamEventMap['chats.update'][number], 'conditional'>>
		},
		Pick<LocalEventMap, AdditiveProtoNonConditionalKeys> & {
			'chats.update': Array<Omit<LocalEventMap['chats.update'][number], 'conditional'>>
		}
	>
>
type CallPayloadAdditions = Assert<
	Exact<
		Exclude<keyof LocalEventMap['call'][number], keyof UpstreamEventMap['call'][number]>,
		| 'audio'
		| 'audioDuration'
		| 'callCreator'
		| 'callerCountryCode'
		| 'deviceClass'
		| 'duration'
		| 'joinable'
		| 'notify'
		| 'platform'
		| 'stanzaId'
		| 'version'
	>
>
type WebMessageInfoAddedKeys = Exclude<keyof localProto.IWebMessageInfo, keyof upstreamProto.IWebMessageInfo>
type UpsertMessageAdditions = Assert<
	Exact<
		Exclude<
			keyof LocalEventMap['messages.upsert']['messages'][number],
			keyof UpstreamEventMap['messages.upsert']['messages'][number] | WebMessageInfoAddedKeys
		>,
		'stanzaType'
	>
>
type HistoryMessageAdditions = Assert<
	Exact<
		Exclude<
			keyof LocalEventMap['messaging-history.set']['messages'][number],
			keyof UpstreamEventMap['messaging-history.set']['messages'][number] | WebMessageInfoAddedKeys
		>,
		'stanzaType'
	>
>
type UpdatePayloadAdditions = Assert<
	Exact<
		Exclude<
			keyof LocalEventMap['messages.update'][number]['update'],
			keyof UpstreamEventMap['messages.update'][number]['update'] | WebMessageInfoAddedKeys
		>,
		'stanzaType'
	>
>
// The four events above carry types this library shares with its own messages, so
// they are pinned member by member. Non-proto unpinned events stay strictly equal
// to upstream's, and proto-enum-bearing ones remain checked by `audit-core`.
type PinnedEventKeys = 'call' | 'messages.update' | 'messages.upsert' | 'messaging-history.set'
type UnpinnedEventKey = Exclude<keyof LocalEventMap, IntendedEventAdditions | PinnedEventKeys | AdditiveProtoEventKeys>
type UnpinnedEventsExact = Assert<
	{ [K in UnpinnedEventKey]: Exact<LocalEventMap[K], UpstreamEventMap[K]> }[UnpinnedEventKey] extends true
		? true
		: false
>
type EventEmitterMethodsExact = Assert<Exact<keyof LocalEventEmitter, keyof UpstreamEventEmitter>>
type BufferLifecycleMethods = 'buffer' | 'createBufferedFunction' | 'destroy' | 'flush' | 'isBuffering'
type EventBufferLifecycleExact = Assert<
	Exact<
		Pick<ReturnType<typeof localMakeEventBuffer>, BufferLifecycleMethods>,
		Pick<ReturnType<typeof upstreamMakeEventBuffer>, BufferLifecycleMethods>
	>
>

type LocalSocket = ReturnType<typeof localMakeWASocket>
type UpstreamSocket = ReturnType<typeof upstreamMakeWASocket>
type RelayMessageResultExact = Assert<
	Exact<ReturnType<LocalSocket['relayMessage']>, ReturnType<UpstreamSocket['relayMessage']>>
>
type RelayMessageOptionsExact = Assert<
	Exact<Parameters<LocalSocket['relayMessage']>[2], Parameters<UpstreamSocket['relayMessage']>[2]>
>
type RelayMessageOptionsRequired = Assert<undefined extends Parameters<LocalSocket['relayMessage']>[2] ? false : true>
type StableGroupMethods =
	| 'groupMetadata'
	| 'groupCreate'
	| 'groupLeave'
	| 'groupUpdateSubject'
	| 'groupUpdateDescription'
	| 'groupFetchAllParticipating'
type StableLocalSocket = Pick<LocalSocket, StableGroupMethods>
type StableUpstreamSocket = Pick<UpstreamSocket, StableGroupMethods>
type StableSocketLocalToUpstream = Assert<Assignable<StableLocalSocket, StableUpstreamSocket>>
type StableSocketUpstreamToLocal = Assert<Assignable<StableUpstreamSocket, StableLocalSocket>>

type HighValueSocketMethods =
	| 'fetchBlocklist'
	| 'fetchMessageHistory'
	| 'getBusinessProfile'
	| 'digestKeyBundle'
	| 'groupLeave'
	| 'groupToggleEphemeral'
	| 'onWhatsApp'
	| 'presenceSubscribe'
	| 'requestPlaceholderResend'
	| 'rotateSignedPreKey'
	| 'sendPresenceUpdate'
	| 'uploadPreKeys'
	| 'uploadPreKeysToServerIfRequired'
type HighValueSocketMethodsExact = Assert<
	Exact<
		Pick<LocalSocket, Exclude<HighValueSocketMethods, 'requestPlaceholderResend'>>,
		Pick<UpstreamSocket, Exclude<HighValueSocketMethods, 'requestPlaceholderResend'>>
	>
>
type HighValueSocketMethodsDropIn = Assert<
	Assignable<Pick<LocalSocket, HighValueSocketMethods>, Pick<UpstreamSocket, HighValueSocketMethods>>
>

type GroupCompatibilityMethods =
	| 'groupAcceptInvite'
	| 'groupAcceptInviteV4'
	| 'groupCreate'
	| 'groupFetchAllParticipating'
	| 'groupGetInviteInfo'
	| 'groupInviteCode'
	| 'groupJoinApprovalMode'
	| 'groupLeave'
	| 'groupMemberAddMode'
	| 'groupMetadata'
	| 'groupParticipantsUpdate'
	| 'groupRequestParticipantsList'
	| 'groupRequestParticipantsUpdate'
	| 'groupRevokeInvite'
	| 'groupRevokeInviteV4'
	| 'groupSettingUpdate'
	| 'groupToggleEphemeral'
	| 'groupUpdateDescription'
	| 'groupUpdateSubject'
type GroupCompatibilityMethodsExact = Assert<
	Exact<
		Pick<LocalSocket, Exclude<GroupCompatibilityMethods, 'groupAcceptInviteV4'>>,
		Pick<UpstreamSocket, Exclude<GroupCompatibilityMethods, 'groupAcceptInviteV4'>>
	>
>
type GroupCompatibilityMethodsDropIn = Assert<
	Assignable<Pick<LocalSocket, GroupCompatibilityMethods>, Pick<UpstreamSocket, GroupCompatibilityMethods>>
>

type CommunityCompatibilityMethods =
	| 'communityAcceptInvite'
	| 'communityAcceptInviteV4'
	| 'communityCreate'
	| 'communityCreateGroup'
	| 'communityFetchAllParticipating'
	| 'communityFetchLinkedGroups'
	| 'communityGetInviteInfo'
	| 'communityInviteCode'
	| 'communityJoinApprovalMode'
	| 'communityLeave'
	| 'communityLinkGroup'
	| 'communityMemberAddMode'
	| 'communityMetadata'
	| 'communityParticipantsUpdate'
	| 'communityRequestParticipantsList'
	| 'communityRequestParticipantsUpdate'
	| 'communityRevokeInvite'
	| 'communityRevokeInviteV4'
	| 'communitySettingUpdate'
	| 'communityToggleEphemeral'
	| 'communityUnlinkGroup'
	| 'communityUpdateDescription'
	| 'communityUpdateSubject'
type CommunityCompatibilityMethodsExact = Assert<
	Exact<
		Pick<LocalSocket, Exclude<CommunityCompatibilityMethods, 'communityAcceptInviteV4'>>,
		Pick<UpstreamSocket, Exclude<CommunityCompatibilityMethods, 'communityAcceptInviteV4'>>
	>
>
type CommunityCompatibilityMethodsDropIn = Assert<
	Assignable<Pick<LocalSocket, CommunityCompatibilityMethods>, Pick<UpstreamSocket, CommunityCompatibilityMethods>>
>

type USyncCompatibilityMethods = 'executeUSyncQuery' | 'fetchDisappearingDuration' | 'fetchStatus'
type USyncCompatibilityMethodsExact = Assert<
	Exact<Pick<LocalSocket, USyncCompatibilityMethods>, Pick<UpstreamSocket, USyncCompatibilityMethods>>
>

type SocketBoundaryCompatibilityMethods =
	| 'profilePictureUrl'
	| 'readMessages'
	| 'removeProfilePicture'
	| 'sendMessageAck'
	| 'sendRetryRequest'
	| 'updateMemberLabel'
	| 'updateProfilePicture'
type SocketBoundaryCompatibilityMethodsExact = Assert<
	Exact<Pick<LocalSocket, SocketBoundaryCompatibilityMethods>, Pick<UpstreamSocket, SocketBoundaryCompatibilityMethods>>
>

// Since 7.1 `waitForMessage` throws a 408 Boom on timeout instead of
// resolving `undefined`, so the local return type is narrower than the
// pinned rc14 shape. The narrower signature stays assignable to the
// rc14 one, which keeps existing callers source compatible.
type WaitForMessageLocalToUpstream = Assert<
	Assignable<Pick<LocalSocket, 'waitForMessage'>, Pick<UpstreamSocket, 'waitForMessage'>>
>

// Keep the aliases referenced so no-unused type analysis can prove every
// assertion was instantiated.
export type CompatibilityTypeAssertions = [
	GroupParticipantExact,
	GroupMetadataLocalToUpstream,
	GroupMetadataUpstreamToLocal,
	ProtoNamespaceKeysBackwardCompat,
	WAMessageBackwardCompat,
	ProtoCoreInterfacesBackwardCompat,
	RawPaymentRequestBackwardCompat,
	RawPaymentReceiverOptionalExact,
	RawPaymentReceiverRemainsOptional,
	GroupPaymentRequestWithReceiverBackwardCompat,
	GroupPaymentReceiverRequired,
	GroupPaymentReceiverType,
	AlbumMessageOptionsExact,
	CatalogCollectionExact,
	ProductExact,
	MediaDecryptionKeyInfoExact,
	PossiblyExtendedCacheStoreExact,
	SignalRepositoryExact,
	MakeSignalRepositoryParametersExact,
	MakeSignalRepositoryPublicReturnExact,
	WAMediaUploadFunctionExact,
	IdentityChangeContextUpstreamToLocal,
	IdentityChangeHandlerLocalToUpstream,
	GroupParticipantsEventExact,
	GroupsUpsertEventExact,
	GroupsUpdateEventExact,
	JoinRequestEventExact,
	EventNamesExact,
	LabelSublistEventExact,
	EventMapLocalToUpstream,
	AdditiveProtoEventsBackwardCompat,
	CallPayloadAdditions,
	UpsertMessageAdditions,
	HistoryMessageAdditions,
	UpdatePayloadAdditions,
	UnpinnedEventsExact,
	EventEmitterMethodsExact,
	EventBufferLifecycleExact,
	RelayMessageResultExact,
	RelayMessageOptionsExact,
	RelayMessageOptionsRequired,
	StableSocketLocalToUpstream,
	StableSocketUpstreamToLocal,
	HighValueSocketMethodsExact,
	HighValueSocketMethodsDropIn,
	GroupCompatibilityMethodsExact,
	GroupCompatibilityMethodsDropIn,
	CommunityCompatibilityMethodsExact,
	CommunityCompatibilityMethodsDropIn,
	USyncCompatibilityMethodsExact,
	SocketBoundaryCompatibilityMethodsExact,
	WaitForMessageLocalToUpstream
]
