const workerBase = (process.env.HJ_STREAMING_WORKER_URL || 'https://hj-telegram-streaming.hilalaha1233203.workers.dev').replace(/\/+$/, '')
const sourcePeerId = process.env.HJ_SMOKE_SOURCE_PEER_ID || '-1004407564857'
const origin = 'https://hj-groups-web.pages.dev'
const MAX_RANGE_BYTES = 1024 * 1024
const MAX_TOTAL_BYTES = 2.5 * 1024 * 1024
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

let totalBytesRead = 0
for (const fixture of fixtures) {
  const { messageId, fileSize, ranges } = fixture
  if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new Error('Smoke message ID must be a positive integer.')
  if (!Number.isSafeInteger(fileSize) || fileSize <= 1048576) throw new Error('Smoke file size must exceed the seek offset.')

  for (const range of ranges) {
    const parsedRange = range.match(/^bytes=(\d+)-(\d+)$/)
    if (!parsedRange) throw new Error(`Invalid smoke range: ${range}`)
    const start = Number(parsedRange[1])
    const end = Number(parsedRange[2])
    const expectedLength = end - start + 1
    if (start < 0 || end < start || end >= fileSize || expectedLength > MAX_RANGE_BYTES) {
      throw new Error(`Smoke range exceeds the per-request safety limit: ${range}`)
    }
    if (totalBytesRead + expectedLength > MAX_TOTAL_BYTES) {
      throw new Error('Smoke fixture ranges exceed the 2.5 MiB total response budget.')
    }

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

    const contentRange = response.headers.get('content-range') || ''
    const source = response.headers.get('x-hj-telegram-source') || ''
    const cache = response.headers.get('x-hj-telegram-cache') || ''
    const requestId = response.headers.get('x-hj-request-id') || ''
    const serverTiming = response.headers.get('server-timing') || ''
    const expose = response.headers.get('access-control-expose-headers') || ''
    const expectedRange = `bytes ${start}-${end}/${fileSize}`
    const declaredLength = response.headers.get('content-length')

    // Reject unexpected status/headers before consuming any response body.
    if (response.status !== 206) {
      await response.body?.cancel()
      throw new Error(`Production media range returned HTTP ${response.status}.`)
    }
    if (contentRange !== expectedRange) {
      await response.body?.cancel()
      throw new Error(`Unexpected Content-Range for message ${messageId}: ${contentRange}`)
    }
    if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) !== expectedLength)) {
      await response.body?.cancel()
      throw new Error(`Unexpected Content-Length for message ${messageId}: ${declaredLength}`)
    }
    if (source !== 'mtproto-channel') {
      await response.body?.cancel()
      throw new Error(`Expected a cold-cache MTProto direct stream for message ${messageId}; received ${source || 'no source header'}.`)
    }
    if (response.headers.get('access-control-allow-origin') !== origin) {
      await response.body?.cancel()
      throw new Error('Production media CORS origin did not match HJ GROUPS.')
    }
    if (!requestId) {
      await response.body?.cancel()
      throw new Error('Direct MTProto stream did not expose X-HJ-Request-ID.')
    }
    if (!serverTiming.includes(requestId)) {
      await response.body?.cancel()
      throw new Error('Server-Timing did not expose the direct stream correlation ID.')
    }
    if (!/X-HJ-Request-ID/i.test(expose) || !/Server-Timing/i.test(expose)) {
      await response.body?.cancel()
      throw new Error('CORS did not expose the direct stream correlation headers.')
    }

    // Stream into a bounded buffer; cancel immediately if the server exceeds the expected bytes.
    const reader = response.body?.getReader()
    if (!reader) throw new Error(`Response body is unavailable for message ${messageId}.`)
    let bytesReceived = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        bytesReceived += value.byteLength
        if (bytesReceived > expectedLength || totalBytesRead + bytesReceived > MAX_TOTAL_BYTES) {
          await reader.cancel('Smoke response exceeded its hard byte budget.')
          throw new Error(`Response exceeded the bounded byte budget for message ${messageId}.`)
        }
      }
    } finally {
      reader.releaseLock()
    }
    if (bytesReceived !== expectedLength) {
      throw new Error(`Expected ${expectedLength} media bytes for message ${messageId}; received ${bytesReceived}.`)
    }
    totalBytesRead += bytesReceived

    console.log(JSON.stringify({
      messageId,
      sourcePeerId,
      range,
      status: response.status,
      contentRange,
      contentLength: declaredLength,
      bytesReceived,
      totalBytesRead,
      source,
      cache,
      requestId,
      contentType: response.headers.get('content-type'),
    }))
  }
}

console.log(`Production cold-cache playback smoke passed for ${fixtures.length} episodes, ${fixtures.reduce((sum, fixture) => sum + fixture.ranges.length, 0)} byte ranges, and ${totalBytesRead} bytes.`)
