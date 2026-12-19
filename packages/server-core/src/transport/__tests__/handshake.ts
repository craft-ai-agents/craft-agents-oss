/**
 * Test client side of the WsRpcServer handshake: connects, sends the handshake and resolves on
 * `handshake_ack`; rejects on an error envelope, a close or a socket error.
 */

import WebSocket from 'ws'
import { PROTOCOL_VERSION } from '@craft-agent/shared/protocol'

export function handshake(
  url: string,
  token: string | undefined,
  options?: WebSocket.ClientOptions,
): Promise<{ ws: WebSocket; clientId: string; ack: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options)
    const timeout = setTimeout(() => {
      ws.close()
      reject(new Error('Handshake timeout'))
    }, 5_000)

    ws.on('open', () => {
      ws.send(JSON.stringify({
        id: crypto.randomUUID(),
        type: 'handshake',
        protocolVersion: PROTOCOL_VERSION,
        token,
      }))
    })
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString())
      if (msg.type === 'handshake_ack') {
        clearTimeout(timeout)
        resolve({ ws, clientId: msg.clientId, ack: msg })
      } else if (msg.type === 'error') {
        clearTimeout(timeout)
        reject(new Error(`Auth error: ${msg.error?.message}`))
        ws.close()
      }
    })
    ws.on('close', (code, reason) => {
      clearTimeout(timeout)
      reject(new Error(`WS closed: ${code} ${reason}`))
    })
    ws.on('error', (err) => {
      clearTimeout(timeout)
      reject(err)
    })
  })
}
