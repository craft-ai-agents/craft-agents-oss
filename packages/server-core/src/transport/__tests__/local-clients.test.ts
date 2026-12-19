/**
 * The listener for this machine's clients (`localWsClients`, OSS #1201): the desktop windows
 * connect with plain ws://127.0.0.1, which a TLS listener (certificate for a host name) can't take.
 */

import { describe, it, expect, afterEach, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:net'
import WebSocket from 'ws'
import { WsRpcServer, mainListenerServesLocalWs, type WsRpcServerOptions } from '../server'
import { handshake } from './handshake'
import { hasOpenssl, makeCertPair } from './certs'

const TOKEN = 'test-token-with-enough-entropy-to-pass'

/** Accepts the self-signed test certificate: `rejectUnauthorized` for the ws package, `tls` for Bun's ws shim. */
const SELF_SIGNED = { rejectUnauthorized: false, tls: { rejectUnauthorized: false } } as WebSocket.ClientOptions

describe('mainListenerServesLocalWs', () => {
  it('is true only for 127.0.0.1 or 0.0.0.0 without TLS', () => {
    expect(mainListenerServesLocalWs('127.0.0.1', false)).toBe(true)
    expect(mainListenerServesLocalWs('0.0.0.0', false)).toBe(true)
    expect(mainListenerServesLocalWs('127.0.0.1', true)).toBe(false)
    expect(mainListenerServesLocalWs('0.0.0.0', true)).toBe(false)
    expect(mainListenerServesLocalWs('100.64.0.7', false)).toBe(false)
    expect(mainListenerServesLocalWs('::', false)).toBe(false)
    expect(mainListenerServesLocalWs('::1', false)).toBe(false)
    expect(mainListenerServesLocalWs('localhost', false)).toBe(false)
  })
})

describe('WsRpcServer local clients', () => {
  let server: WsRpcServer | null = null
  const sockets: WebSocket[] = []
  let certDir = ''
  let tls: { cert: Buffer; key: Buffer } | undefined

  beforeAll(() => {
    if (!hasOpenssl) return
    certDir = mkdtempSync(join(tmpdir(), 'craft-ws-tls-'))
    const { certPath, keyPath } = makeCertPair(certDir, 'craft-host')
    tls = { cert: readFileSync(certPath), key: readFileSync(keyPath) }
  })

  afterAll(() => {
    if (certDir) rmSync(certDir, { recursive: true, force: true })
  })

  afterEach(() => {
    for (const ws of sockets) ws.terminate()
    sockets.length = 0
    server?.close()
    server = null
  })

  async function start(opts: Partial<WsRpcServerOptions>): Promise<WsRpcServer> {
    server = new WsRpcServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: true,
      validateToken: async (t) => t === TOKEN,
      serverId: 'test',
      ...opts,
    })
    await server.listen()
    return server
  }

  function nextEvent(ws: WebSocket, channel: string): Promise<unknown[]> {
    return new Promise((resolve) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString())
        if (msg.type === 'event' && msg.channel === channel) resolve(msg.args)
      })
    })
  }

  it('uses the main listener when it takes plain ws://127.0.0.1', async () => {
    const s = await start({ localWsClients: true })
    expect(s.localPort).toBe(s.port)
    const { ws } = await handshake(`ws://127.0.0.1:${s.localPort}`, TOKEN)
    sockets.push(ws)
  })

  it('opens a loopback listener for a host other than 127.0.0.1 / 0.0.0.0', async () => {
    const s = await start({ host: 'localhost', localWsClients: true })
    expect(s.localPort).not.toBe(s.port)
    const { ws } = await handshake(`ws://127.0.0.1:${s.localPort}`, TOKEN)
    sockets.push(ws)
  })

  describe.skipIf(!hasOpenssl)('with TLS', () => {
    it('lets this machine connect with plain ws://127.0.0.1 while the network gets wss://', async () => {
      const s = await start({ tls, localWsClients: true })
      expect(s.protocol).toBe('wss')
      expect(s.localPort).not.toBe(s.port)

      const local = await handshake(`ws://127.0.0.1:${s.localPort}`, TOKEN)
      const remote = await handshake(`wss://127.0.0.1:${s.port}`, TOKEN, SELF_SIGNED)
      sockets.push(local.ws, remote.ws)
      expect(s.getConnectedClientCount()).toBe(2)

      // One server: a push reaches the clients of both listeners
      const received = Promise.all([nextEvent(local.ws, 'test:ping'), nextEvent(remote.ws, 'test:ping')])
      s.push('test:ping', { to: 'all' }, 42)
      expect(await received).toEqual([[42], [42]])
    })

    it('keeps refusing plain ws:// on the TLS listener', async () => {
      const s = await start({ tls, localWsClients: true })
      await expect(handshake(`ws://127.0.0.1:${s.port}`, TOKEN)).rejects.toThrow()
    })

    it('takes only the token on the loopback listener, never a session cookie', async () => {
      const s = await start({
        tls,
        localWsClients: true,
        validateSessionCookie: async (cookie) => cookie === 'session=valid',
      })
      // The WebUI's cookie works on the main listener...
      const viaCookie = await handshake(`wss://127.0.0.1:${s.port}`, undefined, {
        ...SELF_SIGNED,
        headers: { cookie: 'session=valid' },
      })
      sockets.push(viaCookie.ws)
      // ...not on the loopback one, and neither does a wrong token
      await expect(handshake(`ws://127.0.0.1:${s.localPort}`, undefined, { headers: { cookie: 'session=valid' } }))
        .rejects.toThrow()
      await expect(handshake(`ws://127.0.0.1:${s.localPort}`, 'wrong-token')).rejects.toThrow()
    })

    it('opens no loopback listener unless asked to', async () => {
      const s = await start({ tls })
      expect(s.localPort).toBe(s.port)
    })

    it('stops the loopback listener on close()', async () => {
      const s = await start({ tls, localWsClients: true })
      const port = s.localPort
      const local = await handshake(`ws://127.0.0.1:${port}`, TOKEN)
      const closed = new Promise((resolve) => local.ws.on('close', resolve))
      s.close()
      server = null
      await closed
      // node:net, not a ws client: Bun 1.3's ws client segfaults when a reconnect to a port whose
      // server closed it is refused (also without the loopback listener)
      const outcome = await new Promise<string>((resolve) => {
        const socket = connect(port, '127.0.0.1')
        socket.on('connect', () => { socket.destroy(); resolve('connected') })
        socket.on('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? err.message))
      })
      expect(outcome).toBe('ECONNREFUSED')
    })
  })
})
