import { bridgeBlocklistToBaileys } from '../Compatibility/socket-results.ts'
import { assertArgumentDomain } from '../Utils/argument-domain.ts'
import type { SocketContext } from './types.ts'

export const BLOCK_ACTIONS = ['block', 'unblock'] as const

export type BlockAction = (typeof BLOCK_ACTIONS)[number]

export const makeBlockingMethods = (ctx: SocketContext) => {
	return {
		updateBlockStatus: async (jid: string, action: BlockAction) => {
			assertArgumentDomain('updateBlockStatus', 'action', action, BLOCK_ACTIONS)
			await ctx.withClient(client => client.updateBlockStatus(jid, action))
		},

		fetchBlocklist: async (): Promise<Array<string | undefined>> => {
			const blocklist = bridgeBlocklistToBaileys(await ctx.withClient(client => client.fetchBlocklist()))
			// The IQ returns the whole list, so upstream replaces its stored
			// blocklist with it and says so on `blocklist.set`.
			ctx.ev.emit('blocklist.set', { blocklist: blocklist.filter((jid): jid is string => !!jid) })
			return blocklist
		}
	}
}
