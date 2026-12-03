import { startBot } from './socket.mjs'

await startBot(text => (text.trim().toLowerCase() === 'ping' ? 'pong' : ''))
