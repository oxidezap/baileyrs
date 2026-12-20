/**
 * The parts of an open `node:fs/promises` `FileHandle` this helper
 * uses, declared structurally. Internal on purpose: the created file
 * is only ever inspected or tightened through the handle this call
 * opened, while it is still open. Nothing here touches a pathname, so
 * a refusal never chmods or deletes a file that may no longer be the
 * one this call created.
 */
export interface CreatedFileHandle {
	stat(): Promise<{ mode: number | bigint }>
	chmod(mode: number): Promise<void>
	close(): Promise<void>
}

const withCause = (message: string, cause: unknown): Error => Object.assign(new Error(message), { cause })

const permissive = (mode: number | bigint): boolean => (Number(mode) & 0o077) !== 0

/**
 * Make a just-created database file owner-only through its own open
 * handle, then always close it. Refuses with instructions to remove
 * the empty file when the filesystem cannot sustain `0600`; the file
 * itself is left untouched.
 */
export const restrictCreatedFile = async (handle: CreatedFileHandle, dbPath: string): Promise<void> => {
	// Capture the primary failure first: a close failure must never mask
	// it. The close error surfaces only when it is the sole failure.
	let failure: unknown
	let failed = false
	try {
		let created = await handle.stat()
		if (permissive(created.mode)) {
			try {
				await handle.chmod(0o600)
				created = await handle.stat()
			} catch (err) {
				throw withCause(
					`refusing to open SQLite auth database at ${dbPath}: the filesystem did not sustain owner-only (0600) ` +
						'permissions for the newly created file; remove the empty file it created and use a filesystem that supports 0600',
					err
				)
			}
			if (permissive(created.mode)) {
				throw new Error(
					`refusing to open SQLite auth database at ${dbPath}: the newly created file has permissive mode ` +
						`${(Number(created.mode) & 0o777).toString(8)} despite an owner-only create request; ` +
						'remove the empty file it created and use a filesystem that supports 0600'
				)
			}
		}
	} catch (err) {
		failure = err
		failed = true
	}
	try {
		await handle.close()
	} catch (err) {
		if (!failed) {
			failure = err
			failed = true
		}
	}
	if (failed) throw failure
}
