import { startAttachmentFairnessHost } from './repro-attachment-fairness-host.mts'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { createPairedE2EEClientHandshake } from '../../src/shared/remote-runtime/e2ee/paired-e2ee-client-handshake'
import { NODE_PAIRED_E2EE_PRIMITIVES } from '../../src/shared/remote-runtime/e2ee/node/paired-e2ee-node-primitives'
import { PairedE2EEV2PhysicalChannel } from '../../src/shared/remote-runtime/relay/client/paired-e2ee-v2-physical-channel'
import {
  COMPRESSED_FRAMES_CLIENT_CAPABILITY,
  inflateCompressedFrame
} from '../../src/shared/remote-runtime/e2ee/paired-e2ee-compressed-frame'
import { attachmentBase64Ranges } from '../../src/shared/agent-session/agent-session-attachment-paged-read'
import { createMobileChatAttachmentReader } from '../src/files/attachments/mobile-chat-attachment-read'
import { RpcClientRequestTracker } from '../src/transport/rpc/rpc-client-request-tracker'
import { startPacedAttachmentProxy } from './repro-attachment-paced-proxy'

async function measure(
  root: string,
  path: string,
  bytesPerSecond: number,
  concurrency: number,
  maxPrefetchReadMs?: number
) {
  const errors: string[] = []
  const host = await startAttachmentFairnessHost(root, errors)
  const proxy = await startPacedAttachmentProxy(host.port, bytesPerSecond, (error) =>
    errors.push(String(error))
  )
  const socket = new WebSocket(`ws://127.0.0.1:${proxy.port}`)
  await once(socket, 'open')
  let requestId = 0
  let authenticated = false
  let ready!: () => void
  const readyPromise = new Promise<void>((resolve) => {
    ready = resolve
  })
  const handshake = createPairedE2EEClientHandshake({
    primitives: NODE_PAIRED_E2EE_PRIMITIVES,
    hostPublicKeyB64: host.publicKeyB64,
    framing: 'v2',
    transport: 'direct',
    v2TokenCapabilities: true
  })
  const channel = new PairedE2EEV2PhysicalChannel({
    socket,
    handshake,
    credential: { kind: 'token', deviceToken: 'synthetic-token' },
    clientCapabilities: [COMPRESSED_FRAMES_CLIENT_CAPABILITY],
    decodeBinary: (raw) => (raw instanceof Uint8Array ? raw : null),
    inflateFrame: (frame) =>
      inflateCompressedFrame(frame, {
        gunzip: (bytes, limit) => gunzipSync(bytes, { maxOutputLength: limit }),
        decodeUtf8: (bytes) => Buffer.from(bytes).toString('utf8')
      }),
    onAuthenticated: () => {
      authenticated = true
      ready()
    },
    onText: (plaintext) => tracker.resolve(JSON.parse(plaintext)),
    onBinary: () => {
      throw new Error('Unexpected binary payload')
    },
    onError: (error) => {
      errors.push(String(error))
      socket.close()
    }
  })
  const tracker = new RpcClientRequestTracker({
    nextId: () => String(++requestId),
    getState: () => (authenticated ? 'connected' : 'connecting'),
    waitForConnected: () => readyPromise,
    sendFrame: (frame) => channel.sendText(JSON.stringify(frame))
  })
  socket.on('message', (data, binary) => {
    void channel.handleMessage(binary ? data : data.toString())
  })
  channel.start()
  await Promise.race([
    readyPromise,
    once(socket, 'close').then(() => {
      throw new Error('Socket closed before authentication')
    })
  ])
  const client = {
    getState: () => 'connected' as const,
    getGeneration: () => 1,
    getLastConnectedAt: () => 1,
    sendRequest: tracker.sendRequest.bind(tracker)
  }
  const read = createMobileChatAttachmentReader(client)
  const controller = new AbortController()
  const samples = new Map<string, number[]>()
  const pending = new Set<Promise<void>>()
  let failures = 0
  let maximumForegroundPending = 0
  const methods = ['status.get', 'terminal.send', 'worktree.ps']
  let probe = 0
  const timer = setInterval(() => {
    const method = methods[probe++ % methods.length]!
    const sent = performance.now()
    const request = client
      .sendRequest(method, {}, { signal: controller.signal, timeoutMs: 30_000 })
      .then(() => {
        const times = samples.get(method) ?? []
        times.push(performance.now() - sent)
        samples.set(method, times)
      })
      .catch(() => {
        failures++
      })
      .finally(() => pending.delete(request))
    pending.add(request)
    maximumForegroundPending = Math.max(maximumForegroundPending, pending.size)
  }, 200)
  const started = performance.now()
  const digest = createHash('sha256')
  let size = 0
  try {
    for await (const part of attachmentBase64Ranges(
      (request) => read(request, controller.signal),
      path,
      50 * 1024 * 1024,
      { concurrency, maxPrefetchReadMs }
    )) {
      digest.update(Buffer.from(part.base64, 'base64'))
      size = part.offset
    }
    const downloadMs = performance.now() - started
    clearInterval(timer)
    await Promise.all(pending)
    const foreground = Object.fromEntries(
      [...samples].map(([method, times]) => {
        times.sort((a, b) => a - b)
        return [
          method,
          {
            count: times.length,
            p50: times[Math.floor(times.length * 0.5)],
            p95: times[Math.floor(times.length * 0.95)],
            p99: times[Math.floor(times.length * 0.99)],
            max: times.at(-1)
          }
        ]
      })
    )
    return {
      bytesPerSecond,
      concurrency,
      maxPrefetchReadMs,
      size,
      downloadMs,
      sha256: digest.digest('hex'),
      wireBytes: proxy.wireBytes(),
      ...host.metrics(),
      maximumForegroundPending,
      failures,
      errors,
      foreground
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'measurement-failed',
        bytesPerSecond,
        concurrency,
        maxPrefetchReadMs,
        size,
        elapsedMs: performance.now() - started,
        wireBytes: proxy.wireBytes(),
        ...host.metrics(),
        maximumForegroundPending,
        failures,
        errors
      })
    )
    throw error
  } finally {
    clearInterval(timer)
    controller.abort()
    channel.dispose()
    socket.terminate()
    host.close()
    proxy.close()
  }
}

async function main() {
  const [sample, megabytes = '20', rates = 'Infinity,2500000,125000', windows = '1,3,adaptive'] =
    process.argv.slice(2)
  if (!sample) {
    throw new Error(
      'Pass a synthetic MP4, optional MiB, bytes/sec CSV, and window CSV (1,3,adaptive)'
    )
  }
  const root = await mkdtemp(join(tmpdir(), 'orca-fairness-'))
  const store = join(root, '00000000-0000-0000-0000-000000000001')
  await mkdir(store)
  const original = await readFile(sample)
  const padding = randomBytes(Number(megabytes) * 1024 * 1024 - original.length)
  if (padding.length) {
    padding.writeUInt32BE(padding.length, 0)
    padding.write('free', 4)
  }
  const bytes = Buffer.concat([original, padding])
  const path = join(store, 'synthetic.mp4')
  await writeFile(path, bytes)
  const expected = createHash('sha256').update(bytes).digest('hex')
  try {
    for (const rate of rates.split(',').map(Number)) {
      for (const window of windows.split(',')) {
        console.error(
          JSON.stringify({ event: 'measurement-start', rate, window, at: new Date().toISOString() })
        )
        const result = await measure(
          root,
          path,
          rate,
          window === 'adaptive' ? 2 : Number(window),
          window === 'adaptive' ? 500 : undefined
        )
        if (result.sha256 !== expected || result.failures || result.errors.length) {
          throw new Error(JSON.stringify(result))
        }
        console.log(JSON.stringify(result))
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
