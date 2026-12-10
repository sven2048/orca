import nacl from 'tweetnacl'
import { WebSocketServer } from 'ws'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { E2EEChannel } from '../../src/main/runtime/rpc/mobile/e2ee/e2ee-channel'
import { readAttachmentTextChunk } from '../../src/main/native-chat/agent-session-attachments/agent-session-attachment-text-read'
import { remoteFileContentBudget } from '../../src/main/runtime/rpc/methods/files/files-remote-content-budget'

export async function startAttachmentFairnessHost(root: string, errors: string[]) {
  const key = nacl.box.keyPair()
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false })
  let maxBufferedBytes = 0
  let active = 0
  let maxActive = 0
  server.on('connection', (ws) => {
    const monitor = setInterval(() => {
      maxBufferedBytes = Math.max(maxBufferedBytes, ws.bufferedAmount)
    }, 5)
    const channel = new E2EEChannel(ws, {
      serverSecretKey: key.secretKey,
      resolveAuthenticatedDevice: (token) =>
        token === 'synthetic-token'
          ? {
              deviceId: 'synthetic-device',
              scope: 'mobile',
              clientId: token,
              callerFingerprint: 'synthetic',
              credentialRevision: 0,
              deviceToken: token
            }
          : null,
      onReady: () => {},
      onError: (code, reason) => {
        errors.push(reason)
        ws.close(code, reason)
      }
    })
    channel.onMessage((plaintext, reply) => {
      const request = JSON.parse(plaintext)
      const range = request.method === 'agentSessionAttachment.readTextChunk'
      if (range) {
        maxActive = Math.max(maxActive, ++active)
      }
      void (async () => {
        try {
          await delay(100)
          const result = range
            ? await readAttachmentTextChunk(
                root,
                request.params,
                remoteFileContentBudget('mobile', request.id)
              )
            : request.method === 'status.get'
              ? { capabilities: ['native-chat.text-attachment-read.v1'] }
              : { accepted: true }
          reply(
            JSON.stringify({ id: request.id, ok: true, result, _meta: { runtimeId: 'synthetic' } })
          )
        } catch (error) {
          errors.push(String(error))
        } finally {
          if (range) {
            active--
          }
        }
      })()
    })
    ws.on('message', (data, binary) => channel.handleRawMessage(binary ? data : data.toString()))
    ws.on('close', () => {
      clearInterval(monitor)
      channel.destroy()
    })
  })
  await once(server, 'listening')
  const serverAddress = server.address()
  if (!serverAddress || typeof serverAddress === 'string') {
    throw new Error('Missing host address')
  }
  return {
    port: serverAddress.port,
    publicKeyB64: Buffer.from(key.publicKey).toString('base64'),
    metrics: () => ({ maxBufferedBytes, maxActive }),
    close: () => {
      for (const ws of server.clients) {
        ws.terminate()
      }
      server.close()
    }
  }
}
