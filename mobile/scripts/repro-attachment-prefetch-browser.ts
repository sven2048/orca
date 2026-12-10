import { attachmentBase64Ranges } from '../../src/shared/agent-session/agent-session-attachment-paged-read'
import { createMobileChatAttachmentReader } from '../src/files/attachments/mobile-chat-attachment-read'
import { createMobileMediaSink } from '../src/files/media/mobile-media-preview-cache'
import { decodeCanonicalBase64Bytes } from '../src/transport/encryption/base64-byte-codec'
import { RpcClientRequestTracker } from '../src/transport/rpc/rpc-client-request-tracker'
import { attachmentTextChunkSchema } from '../../src/shared/attachment-text/attachment-text-source'

async function connect(url: string) {
  const socket = new WebSocket(url)
  await new Promise<void>((resolve) =>
    socket.addEventListener('open', () => resolve(), { once: true })
  )
  let id = 0
  const tracker = new RpcClientRequestTracker({
    nextId: () => String(++id),
    getState: () => 'connected',
    waitForConnected: async () => {},
    sendFrame: (frame) => {
      socket.send(JSON.stringify(frame))
      return true
    }
  })
  socket.onmessage = (event) => tracker.resolve(JSON.parse(event.data))
  const client = {
    getState: () => 'connected' as const,
    getGeneration: () => 1,
    getLastConnectedAt: () => 1,
    sendRequest: tracker.sendRequest.bind(tracker)
  }
  return { socket, tracker, client }
}

export async function verifyCancellation(url: string, path: string) {
  for (const disconnect of [false, true]) {
    const { socket, tracker, client } = await connect(url)
    const read = createMobileChatAttachmentReader(client)
    const probe = attachmentTextChunkSchema.parse(await read({ path, offset: 0, length: 1 }))
    const controller = new AbortController()
    const pending = Promise.allSettled(
      [0, 262143, 524286].map((offset) =>
        read({ path, offset, length: 262143, expectedSnapshot: probe.snapshot }, controller.signal)
      )
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    if (tracker.size() !== 3) {
      throw new Error('Prefetch did not start')
    }
    if (disconnect) {
      client.getGeneration = () => 2
      tracker.rejectAll('Connection interrupted')
    } else {
      controller.abort()
    }
    const results = await pending
    await new Promise((resolve) => setTimeout(resolve, 200))
    if (results.some((result) => result.status !== 'rejected') || tracker.size() !== 0) {
      throw new Error('Cancelled or disconnected request survived its owner')
    }
    socket.close()
  }
  return 'abort and disconnect reject all three requests; late replies leave no tracked requests'
}

export async function measure(
  url: string,
  path: string,
  concurrency: number,
  maxPrefetchReadMs?: number
) {
  const { socket, client } = await connect(url)
  const read = createMobileChatAttachmentReader(client)
  const controller = new AbortController()
  const sink = createMobileMediaSink(path, 'video/mp4')
  const start = performance.now()
  const pings: number[] = []
  let pingRunning = false
  const timer = setInterval(() => {
    if (pingRunning) {
      return
    }
    pingRunning = true
    const sent = performance.now()
    void client
      .sendRequest('status.get', undefined, { signal: controller.signal })
      .then(() => {
        pings.push(performance.now() - sent)
      })
      .catch(() => {})
      .finally(() => {
        pingRunning = false
      })
  }, 200)
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.controls = true
  video.preload = 'metadata'
  video.style.width = '100%'
  document.body.append(video)
  try {
    let size = 0
    for await (const range of attachmentBase64Ranges(
      (request) => read(request, controller.signal),
      path,
      256 * 1024 * 1024,
      { concurrency, maxPrefetchReadMs }
    )) {
      sink.append(decodeCanonicalBase64Bytes(range.base64)!)
      size = range.offset
    }
    const downloadMs = performance.now() - start
    const uri = sink.finish()
    const frame = new Promise<number>((resolve, reject) => {
      video.onerror = () => reject(new Error('Video decode failed'))
      video.requestVideoFrameCallback(() => resolve(performance.now() - start))
    })
    video.src = `${uri}#t=0.001`
    await video.play()
    const firstFrameMs = await frame
    const seeked = new Promise<void>((resolve) =>
      video.addEventListener('seeked', () => resolve(), { once: true })
    )
    video.currentTime = 1
    await seeked
    const digest = await crypto.subtle.digest('SHA-256', await (await fetch(uri)).arrayBuffer())
    const sha256 = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('')
    pings.sort((a, b) => a - b)
    return {
      concurrency,
      maxPrefetchReadMs,
      size,
      downloadMs,
      firstFrameMs,
      sha256,
      seek: video.currentTime,
      pingP95Ms: pings[Math.floor(pings.length * 0.95)],
      pingMaxMs: pings.at(-1)
    }
  } finally {
    clearInterval(timer)
    controller.abort()
    video.pause()
    video.removeAttribute('src')
    video.load()
    video.remove()
    sink.dispose()
    socket.close()
  }
}
