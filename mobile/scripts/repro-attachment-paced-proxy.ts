import { createServer, connect as connectTcp } from 'node:net'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

export async function startPacedAttachmentProxy(
  hostPort: number,
  bytesPerSecond: number,
  onError: (error: unknown) => void
) {
  let wireBytes = 0
  const proxy = createServer((downstream) => {
    const upstream = connectTcp(hostPort, '127.0.0.1')
    downstream.pipe(upstream)
    downstream.on('error', () => upstream.destroy())
    upstream.on('error', () => downstream.destroy())
    downstream.on('close', () => upstream.destroy())
    void (async () => {
      try {
        for await (const chunk of upstream) {
          // Bound proxy retention and pace real TCP bytes, leaving the production ws queues intact.
          for (let offset = 0; offset < chunk.length && !downstream.destroyed; offset += 8192) {
            const part = chunk.subarray(offset, offset + 8192)
            if (Number.isFinite(bytesPerSecond)) {
              await delay((part.length * 1000) / bytesPerSecond)
            }
            wireBytes += part.length
            if (!downstream.write(part)) {
              await once(downstream, 'drain')
            }
          }
        }
      } catch (error) {
        if (!downstream.destroyed) {
          onError(error)
        }
      } finally {
        downstream.destroy()
      }
    })()
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const address = proxy.address()
  if (!address || typeof address === 'string') {
    throw new Error('Missing proxy address')
  }
  return { port: address.port, wireBytes: () => wireBytes, close: () => proxy.close() }
}
