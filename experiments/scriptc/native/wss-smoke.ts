const ws = new WebSocket('wss://127.0.0.1:8080/ws/chat')
await new Promise<void>((resolve, reject) => {
	ws.addEventListener(
		'open',
		() => {
			console.log('NATIVE_WSS_OK')
			ws.close()
			resolve()
		},
		{ once: true }
	)
	ws.addEventListener('error', () => reject(new Error('WebSocket connection failed')), { once: true })
})
