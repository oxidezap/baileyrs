export function attachPingPong(sock, replyTo) {
	sock.ev.on('messages.upsert', async ({ messages, type }) => {
		if (type !== 'notify') return
		for (const { key, message } of messages) {
			if (!key.remoteJid || key.fromMe || key.remoteJid === 'status@broadcast') continue
			const text = message?.conversation ?? message?.extendedTextMessage?.text
			if (!text) continue
			try {
				const reply = replyTo(text)
				if (reply) await sock.sendMessage(key.remoteJid, { text: reply })
			} catch (error) {
				console.error('Reply failed:', error)
			}
		}
	})
}

export async function startBot(replyTo, config) {
	const { makeWASocket, useMultiFileAuthState } = await import('@oxidezap/baileyrs')
	const { state } = await useMultiFileAuthState('auth')
	const phoneNumber = process.env.PHONE_NUMBER
	if (!state.creds.registered && !phoneNumber) throw new Error('Set PHONE_NUMBER to pair')

	const sock = makeWASocket({ ...config, auth: state })
	attachPingPong(sock, replyTo)
	let pairingRequested = false

	await new Promise(resolve => {
		sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
			if (qr && phoneNumber && !state.creds.registered && !pairingRequested) {
				pairingRequested = true
				sock.requestPairingCode(phoneNumber).then(
					code => console.log('Pairing code:', code),
					error => {
						pairingRequested = false
						console.error('Pairing failed:', error)
					}
				)
			}
			if (connection === 'open') console.log('Connected')
			if (connection === 'close') {
				console.error('Socket closed:', lastDisconnect?.error)
				process.exitCode = 1
				resolve()
			}
		})
	})
}
