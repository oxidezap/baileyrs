/**
 * Bridge field spellings already mapped to upstream public field names by
 * `src/Compatibility/proto-runtime.ts`. Shared with `waproto-facade.ts` so the
 * generated facade and runtime never drift out of sync.
 */
export const FIELD_ALIASES: Readonly<Record<string, readonly [publicName: string, bridgeName: string]>> = {
	'SyncActionValue.AgentAction': ['deviceID', 'deviceId'],
	'SyncActionValue.ChatAssignmentAction': ['deviceAgentID', 'deviceAgentId'],
	'Message.ExtendedTextMessage': ['faviconMMSMetadata', 'faviconMmsMetadata'],
	'Message.MessageHistoryMetadata': ['oldestMessageTimestamp', 'oldestMessageTimestampInWindow']
}
