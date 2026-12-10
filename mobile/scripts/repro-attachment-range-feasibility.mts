import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { createMediaRangeResponse } from '../../src/main/media/media-range-response'

declare global {
  interface Window {
    bytesSent: () => Promise<number>
  }
}

// A loopback feasibility probe, not the mobile route, authentication, or a proposed HTTP endpoint.
const [sample, chrome] = process.argv.slice(2)
if (!sample || !chrome) {
  throw new Error('Pass the synthetic-video.swift MP4 and Chrome executable')
}
const original = await readFile(sample)
let moovOffset = 0
while (
  moovOffset < original.length &&
  original.toString('ascii', moovOffset + 4, moovOffset + 8) !== 'moov'
) {
  const shortLength = original.readUInt32BE(moovOffset)
  const length = shortLength === 1 ? Number(original.readBigUInt64BE(moovOffset + 8)) : shortLength
  if (!Number.isSafeInteger(length) || length < 8) {
    throw new Error('Invalid MP4 box length')
  }
  moovOffset += length
}
if (moovOffset >= original.length) {
  throw new Error('Missing moov')
}
const padding = randomBytes(20 * 1024 * 1024 - original.length)
padding.writeUInt32BE(padding.length, 0)
padding.write('free', 4)
// Inserting free after mdat leaves its sample offsets unchanged; only moov location differs.
const samples = {
  near: Buffer.concat([original, padding]),
  tail: Buffer.concat([original.subarray(0, moovOffset), padding, original.subarray(moovOffset)])
}
let sentBytes = 0
let paceTail = Promise.resolve()
const ranges: string[] = []
const server = createServer((incoming, outgoing) => {
  void (async () => {
    const key = incoming.url?.slice(1)
    if (key !== 'near' && key !== 'tail') {
      outgoing.setHeader('Content-Type', 'text/html')
      outgoing.end(
        '<meta name="viewport" content="width=device-width"><body>Range feasibility probe</body>'
      )
      return
    }
    const bytes = samples[key]
    const abort = new AbortController()
    outgoing.on('close', () => abort.abort())
    ranges.push(incoming.headers.range ?? 'none')
    await delay(100)
    if (abort.signal.aborted) {
      return
    }
    const response = await createMediaRangeResponse(
      new Request(`http://127.0.0.1/${key}`, {
        headers: incoming.headers.range ? { range: incoming.headers.range } : {},
        signal: abort.signal
      }),
      'video/mp4',
      {
        size: bytes.length,
        read: async (offset, length) => bytes.subarray(offset, offset + Math.min(length, 8192)),
        close: async () => {}
      }
    )
    outgoing.writeHead(response.status, Object.fromEntries(response.headers))
    const reader = response.body!.getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done || abort.signal.aborted) {
          break
        }
        paceTail = paceTail.then(async () => {
          if (!abort.signal.aborted) {
            await delay((value.length * 1000) / 125_000)
          }
        })
        await paceTail
        if (abort.signal.aborted) {
          break
        }
        sentBytes += value.length
        if (!outgoing.write(value)) {
          await once(outgoing, 'drain', { signal: abort.signal })
        }
      }
      outgoing.end()
    } catch (error) {
      if (!abort.signal.aborted) {
        throw error
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
  })().catch((error) => {
    console.error(error)
    outgoing.destroy()
  })
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const address = server.address()
if (!address || typeof address === 'string') {
  throw new Error('Missing server address')
}
const origin = `http://127.0.0.1:${address.port}`
const browser = await chromium.launch({ executablePath: chrome, headless: true })
try {
  for (const key of ['near', 'tail'] as const) {
    sentBytes = 0
    ranges.length = 0
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    await page.goto(origin)
    await page.exposeFunction('bytesSent', () => sentBytes)
    const result = await page.evaluate(async (url) => {
      const video = document.createElement('video')
      Object.assign(video, { controls: true, playsInline: true, preload: 'metadata', muted: true })
      document.body.append(video)
      const start = performance.now()
      const frame = new Promise<number>((resolve) =>
        video.requestVideoFrameCallback(() => resolve(performance.now()))
      )
      video.src = url
      await video.play()
      const firstFrameMs = (await frame) - start
      const firstFrameSentBytes = await window.bytesSent()
      const stalled: number[] = []
      video.addEventListener('waiting', () => stalled.push(video.currentTime))
      await new Promise<void>((resolve) =>
        video.addEventListener('ended', () => resolve(), { once: true })
      )
      const endedMs = performance.now() - start
      const seekStart = performance.now()
      const seeked = new Promise<void>((resolve) =>
        video.addEventListener('seeked', () => resolve(), { once: true })
      )
      video.currentTime = 1
      await seeked
      const seekMs = performance.now() - seekStart
      const result = {
        firstFrameMs,
        firstFrameSentBytes,
        endedMs,
        duration: video.duration,
        stalled,
        seekMs,
        seekTime: video.currentTime
      }
      video.removeAttribute('src')
      video.load()
      return result
    }, `${origin}/${key}`)
    console.log(
      JSON.stringify({
        key,
        size: samples[key].length,
        sha256: createHash('sha256').update(samples[key]).digest('hex'),
        ...result,
        ranges,
        sentBytes
      })
    )
    await page.close()
  }
  const page = await browser.newPage()
  await page.goto(origin)
  const plainMp4 = await page.evaluate(async (base64) => {
    const video = document.createElement('video')
    document.body.append(video)
    const media = new MediaSource()
    video.src = URL.createObjectURL(media)
    await new Promise<void>((resolve) =>
      media.addEventListener('sourceopen', () => resolve(), { once: true })
    )
    const buffer = media.addSourceBuffer('video/mp4; codecs="avc1.64001e"')
    const settled = new Promise<string>((resolve) => {
      buffer.addEventListener('error', () => resolve('SourceBuffer error'), { once: true })
      buffer.addEventListener('updateend', () => resolve('updateend'), { once: true })
    })
    buffer.appendBuffer(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)))
    const result = await settled
    return {
      result,
      sourceBuffers: media.sourceBuffers.length,
      videoError: video.error?.code ?? null
    }
  }, original.toString('base64'))
  console.log(JSON.stringify({ plainMp4Mse: plainMp4 }))
  await page.close()
  const isolated = await browser.newPage()
  await isolated.goto(origin)
  const blocked = await isolated.evaluate(async (url) => {
    const policy = document.createElement('meta')
    policy.httpEquiv = 'Content-Security-Policy'
    policy.content = 'media-src blob:'
    document.head.append(policy)
    const violation = new Promise<string>((resolve) =>
      document.addEventListener(
        'securitypolicyviolation',
        (event) => resolve(event.effectiveDirective),
        { once: true }
      )
    )
    const video = document.createElement('video')
    video.src = url
    document.body.append(video)
    video.load()
    return await violation
  }, `${origin}/near`)
  console.log(JSON.stringify({ shellMediaPolicyBlocked: blocked }))
  await isolated.close()
} finally {
  await browser.close()
  server.closeAllConnections()
  server.close()
}
