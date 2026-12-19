import { createBoom, isBoom } from './boom-native.mjs'

const error = createBoom('All encryptions failed', { statusCode: 500, data: { attempted: 3 } })
if (!isBoom(error, 500) || error.message !== 'All encryptions failed' || error.data.attempted !== 3) {
	throw new Error('Unexpected Boom error shape')
}
if (error.output.payload.message !== 'An internal server error occurred')
	throw new Error('Server error leaked its message')
console.log('NATIVE_BOOM_OK')
