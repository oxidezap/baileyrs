import type { WASocket } from '../../src/index.ts'

type ReplyTo = (text: string) => string

export function attachPingPong(sock: WASocket, replyTo: ReplyTo): void
export function startBot(replyTo: ReplyTo): Promise<void>
