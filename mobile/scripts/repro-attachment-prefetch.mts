import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { WebSocketServer } from 'ws'
import { readAttachmentTextChunk } from '../../src/main/native-chat/agent-session-attachments/agent-session-attachment-text-read'
import { remoteFileContentBudget } from '../../src/main/runtime/rpc/methods/files/files-remote-content-budget'

async function main() {
  const [sample, chrome] = process.argv.slice(2)
  if (!sample || !chrome) {
    throw new Error('Pass a synthetic H.264 MP4 and a Chrome executable')
  }
  const root = await mkdtemp(join(tmpdir(), 'orca-attachment-prefetch-'))
  const upload = join(root, '00000000-0000-0000-0000-000000000001')
  await mkdir(upload)
  const original = await readFile(sample)
  const padding = randomBytes(20 * 1024 * 1024 - original.length)
  padding.writeUInt32BE(padding.length, 0)
  padding.write('free', 4)
  const bytes = Buffer.concat([original, padding])
  const path = join(upload, 'synthetic.mp4')
  await writeFile(path, bytes)
  const expected = createHash('sha256').update(bytes).digest('hex')
  const bundle = await build({
    entryPoints: [resolve('mobile/scripts/repro-attachment-prefetch-browser.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'repro',
    platform: 'browser',
    nodePaths: process.env.NODE_PATH?.split(delimiter)
  })
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end(
      `<meta name="viewport" content="width=device-width"><script>${bundle.outputFiles[0]!.text}</script>`
    )
  })
  const wss = new WebSocketServer({ server, perMessageDeflate: false })
  let latency = 0
  let active = 0
  let maxActive = 0
  let bytesPerSecond = Infinity
  wss.on('connection', (socket) => {
    let sendTail = Promise.resolve()
    socket.on('message', (raw) => {
      void (async () => {
        const request = JSON.parse(raw.toString())
        const range = request.method !== 'status.get'
        if (range) {
          maxActive = Math.max(maxActive, ++active)
        }
        try {
          await delay(latency)
          const result = range
            ? await readAttachmentTextChunk(
                root,
                request.params,
                remoteFileContentBudget('mobile', request.id)
              )
            : { capabilities: ['native-chat.text-attachment-read.v1'] }
          const frame = JSON.stringify({
            id: request.id,
            ok: true,
            result,
            _meta: { runtimeId: 'synthetic' }
          })
          sendTail = sendTail.then(async () => {
            if (Number.isFinite(bytesPerSecond)) {
              await delay((Buffer.byteLength(frame) / bytesPerSecond) * 1000)
            }
            socket.send(frame)
          })
          await sendTail
        } finally {
          if (range) {
            active--
          }
        }
      })()
    })
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Missing server address')
  }
  const browser = await chromium.launch({ executablePath: chrome, headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    await page.goto(`http://127.0.0.1:${address.port}`)
    for (const condition of [
      { latency: 0, bytesPerSecond: Infinity },
      { latency: 100, bytesPerSecond: Infinity },
      { latency: 100, bytesPerSecond: 2_500_000 }
    ]) {
      latency = condition.latency
      bytesPerSecond = condition.bytesPerSecond
      for (const concurrency of [1, 3]) {
        maxActive = 0
        const result = await page.evaluate(
          async ({ url, path, concurrency }) => {
            return await (
              window as unknown as {
                repro: { measure: (...args: unknown[]) => Promise<{ sha256: string }> }
              }
            ).repro.measure(url, path, concurrency)
          },
          { url: `ws://127.0.0.1:${address.port}`, path, concurrency }
        )
        if (result.sha256 !== expected) {
          throw new Error('Downloaded content differs')
        }
        console.log(JSON.stringify({ latency, bytesPerSecond, maxActive, ...result }))
      }
    }
    latency = 100
    bytesPerSecond = Infinity
    console.log(
      await page.evaluate(
        async ({ url, path }) => {
          return await (
            window as unknown as {
              repro: { verifyCancellation: (...args: string[]) => Promise<string> }
            }
          ).repro.verifyCancellation(url, path)
        },
        { url: `ws://127.0.0.1:${address.port}`, path }
      )
    )
  } finally {
    await browser.close()
    wss.close()
    server.close()
    await rm(root, { recursive: true, force: true })
  }
}
void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
