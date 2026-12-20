const workerBase = (process.env.HJ_STREAMING_WORKER_URL || 'https://hj-telegram-streaming.hilalaha1233203.workers.dev').replace(/\/+$/, '')
const sourcePeerId = process.env.HJ_SMOKE_SOURCE_PEER_ID || '-1004407564857'
const origin = 'https://hj-groups-web.pages.dev'
const defaultFixtures = [
  { messageId: 23, fileSize: 17873871, ranges: ['bytes=0-262143'] },
  { messageId: 25, fileSize: 20952828, ranges: ['bytes=0-1048575', 'bytes=1048576-2097151'] },
  { messageId: 29, fileSize: 18291161, ranges: ['bytes=0-262143'] },
]
const fixtures = process.env.HJ_SMOKE_MESSAGE_ID
  ? [{
      messageId: Number(process.env.HJ_SMOKE_MESSAGE_ID),
      fileSize: Number(process.env.HJ_SMOKE_FILE_SIZE),
      ranges: ['bytes=0-1048575', 'bytes=1048576-2097151'],
    }]
  : defaultFixtures

if (!/^-100\d+$/.test(sourcePeerId)) throw new Error('HJ_SMOKE_SOURCE_PEER_ID must be an immutable channel peer ID.')

for (const fixture of fixtures) {
  const { messageId, fileSize, ranges } = fixture
  if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new Error('Smoke message ID must be a positive integer.')
  if (!Number.isSafeInteger(fileSize) || fileSize <= 1048576) throw new Error('Smoke file size must exceed the seek offset.')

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
    const parsedRange = range.match(/^bytes=(\d+)-(\d+)$/)
    if (!parsedRange) throw new Error(`Invalid smoke range: ${range}`)
    const start = Number(parsedRange[1])
    const end = Number(parsedRange[2])
    const expectedLength = end - start + 1
    const expectedRange = `bytes ${start}-${end}/${fileSize}`
    const declaredLength = response.headers.get('content-length')

    console.log(JSON.stringify({
      messageId,
      sourcePeerId,
      range,
      status: response.status,
      contentRange,
      contentLength: declaredLength,
      bytesReceived: bytes.byteLength,
      source,
      cache,
      requestId: requestId || null,
      contentType: response.headers.get('content-type'),
    }))

    if (response.status !== 206) {
      throw new Error(`Production media range returned HTTP ${response.status}: ${new TextDecoder().decode(bytes).slice(0, 240)}`)
    }
    if (contentRange !== expectedRange) throw new Error(`Unexpected Content-Range for message ${messageId}: ${contentRange}`)
    if ((declaredLength !== null && Number(declaredLength) !== expectedLength) || bytes.byteLength !== expectedLength) {
      throw new Error(`Expected ${expectedLength} media bytes for message ${messageId}; received ${bytes.byteLength} (Content-Length: ${declaredLength || 'not declared'}).`)
    }
    if (source !== 'mtproto-channel') {
      throw new Error(`Expected a cold-cache MTProto direct stream for message ${messageId}; received ${source || 'no source header'}.`)
    }
    if (response.headers.get('access-control-allow-origin') !== origin) {
      throw new Error('Production media CORS origin did not match HJ GROUPS.')
    }
    if (!requestId) throw new Error('Direct MTProto stream did not expose X-HJ-Request-ID.')
    if (!serverTiming.includes(requestId)) throw new Error('Server-Timing did not expose the direct stream correlation ID.')
    if (!/X-HJ-Request-ID/i.test(expose) || !/Server-Timing/i.test(expose)) {
      throw new Error('CORS did not expose the direct stream correlation headers.')
    }
  }
}

console.log(`Production cold-cache playback smoke passed for ${fixtures.length} episodes and ${fixtures.reduce((sum, fixture) => sum + fixture.ranges.length, 0)} byte ranges.`)
