import { withProcessFileLock } from '@oxidezap/baileyrs/lib/Utils/process-file-lock'

const folder = process.argv[2]
if (!folder) throw new Error('Pass a directory for the lock')
console.log('WAITING')
await withProcessFileLock(folder, 'session.lock', async () => {
	console.log('LOCKED')
	if (process.argv[3] === 'hold')
		await new Promise<void>(resolve => {
			setTimeout(resolve, 30_000)
		})
})
