/** Temporary probe sink. Removed with the probe commits. */
export const probeReceipts: Array<Record<string, unknown>> = []

export const recordProbeReceipt = (entry: Record<string, unknown>): void => {
	if (probeReceipts.length < 1000) probeReceipts.push(entry)
}
