const workerBase = (process.env.HJ_STREAMING_WORKER_URL || 'https://hj-telegram-streaming.hilalaha1233203.workers.dev').replace(/\/+$/, '')
const sourcePeerId = process.env.HJ_SMOKE_SOURCE_PEER_ID || '-1004407564857'
const messageId = Number(process.env.HJ_SMOKE_MESSAGE_ID || '25')
const expectedSize = Number(process.env.HJ_SMOKE_FILE_SIZE || '20952828')
const origin = 'https://hj-groups-web.pages.dev'
const ranges = ['bytes=0-0', 'bytes=1048576-1048576']

if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new Error('HJ_SMOKE_MESSAGE_ID must be a positive integer.')
if (!/^-100\d+$/.test(sourcePeerId)) throw new Error('HJ_SMOKE_SOURCE_PEER_ID must be an immutable channel peer ID.')
if (!Number.isSafeInteger(expectedSize) || expectedSize <= 1048576) throw new Error('HJ_SMOKE_FILE_SIZE must exceed the seek offset.')

for (const range of ranges) {
  const url = new URL(`/audio/message/${messageId}`, workerBase)
  url.searchParams.set('source_peer_id', sourcePeerId)
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Range: range,
      Accept: 'audio/*',
    },
    signal: AbortSignal.timeout(45_000),
  })

  const bytes = new Uint8Array(await response.arrayBuffer())
  const contentRange = response.headers.get('content-range') || ''
  const source = response.headers.get('x-hj-telegram-source') || ''
  const cache = response.headers.get('x-hj-telegram-cache') || ''
  const requestId = response.headers.get('x-hj-request-id') || ''
  const serverTiming = response.headers.get('server-timing') || ''
  const expose = response.headers.get('access-control-expose-headers') || ''
  const expectedRange = range === 'bytes=0-0' ? `bytes 0-0/${expectedSize}` : `bytes 1048576-1048576/${expectedSize}`

  const summary = {
    messageId,
    sourcePeerId,
    range,
    status: response.status,
    contentRange,
    contentLength: response.headers.get('content-length'),
    bytesReceived: bytes.byteLength,
    source,
    cache,
    requestId: requestId || null,
    contentType: response.headers.get('content-type'),
  }
  console.log(JSON.stringify(summary))

  if (response.status !== 206) {
    throw new Error(`Production media range returned HTTP ${response.status}: ${new TextDecoder().decode(bytes).slice(0, 240)}`)
  }
  if (contentRange !== expectedRange) throw new Error(`Unexpected Content-Range: ${contentRange}`)
  const declaredLength = response.headers.get('content-length')
  if ((declaredLength !== null && declaredLength !== '1') || bytes.byteLength !== 1) {
    throw new Error(`Expected exactly one media byte; received ${bytes.byteLength} (Content-Length: ${declaredLength || 'not declared'}).`)
  }
  if (!['mtproto-channel', 'r2-cache'].includes(source)) {
    throw new Error(`Unexpected media source: ${source || 'missing'}`)
  }
  if (response.headers.get('access-control-allow-origin') !== origin) {
    throw new Error('Production media CORS origin did not match HJ GROUPS.')
  }
  if (source === 'mtproto-channel') {
    if (!requestId) throw new Error('Direct MTProto stream did not expose X-HJ-Request-ID.')
    if (!serverTiming.includes(requestId)) throw new Error('Server-Timing did not expose the direct stream correlation ID.')
    if (!/X-HJ-Request-ID/i.test(expose) || !/Server-Timing/i.test(expose)) {
      throw new Error('CORS did not expose the direct stream correlation headers.')
    }
  }
}

console.log('Production playback smoke passed: byte-range start and seek requests returned valid media responses.')
