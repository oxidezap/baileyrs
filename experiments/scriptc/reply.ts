export function replyTo(text: string): string {
	return text.trim().toLowerCase() === 'ping' ? 'pong' : ''
}
