/**
 * loadServerTls: a certificate pair the server can't use comes back as an error with the reason,
 * never as an exception (OSS #1201: the caller keeps the server off the network instead).
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadServerTls } from '../tls'
import { hasOpenssl, makeCertPair } from './certs'

describe('loadServerTls', () => {
  it('is off without paths', () => {
    expect(loadServerTls()).toEqual({ status: 'off' })
    expect(loadServerTls('', '')).toEqual({ status: 'off' })
  })

  it('needs both files', () => {
    expect(loadServerTls('/x/cert.pem', undefined)).toEqual({
      status: 'error',
      error: 'A TLS certificate is set without its private key',
    })
    expect(loadServerTls('', '/x/key.pem')).toEqual({
      status: 'error',
      error: 'A TLS private key is set without its certificate',
    })
  })

  it('reports a file it cannot read', () => {
    const result = loadServerTls('/nonexistent/craft/cert.pem', '/nonexistent/craft/key.pem')
    expect(result.status).toBe('error')
    expect(result.status === 'error' && result.error).toContain('ENOENT')
  })

  describe.skipIf(!hasOpenssl)('with certificate files', () => {
    let dir = ''
    let host: { certPath: string; keyPath: string }
    let other: { certPath: string; keyPath: string }

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'craft-tls-load-'))
      host = makeCertPair(dir, 'craft-host')
      other = makeCertPair(dir, 'other-host')
    })

    afterAll(() => {
      if (dir) rmSync(dir, { recursive: true, force: true })
    })

    it('loads a matching pair', () => {
      const result = loadServerTls(host.certPath, host.keyPath)
      expect(result.status).toBe('ok')
      if (result.status !== 'ok') return
      expect(result.tls.cert).toEqual(readFileSync(host.certPath))
      expect(result.tls.key).toEqual(readFileSync(host.keyPath))
    })

    it('loads a chain file whose first certificate matches the key', () => {
      const chainPath = join(dir, 'chain.crt')
      writeFileSync(chainPath, Buffer.concat([readFileSync(host.certPath), readFileSync(other.certPath)]))
      expect(loadServerTls(chainPath, host.keyPath).status).toBe('ok')
    })

    it('refuses a key that belongs to another certificate', () => {
      expect(loadServerTls(host.certPath, other.keyPath)).toEqual({
        status: 'error',
        error: `${other.keyPath} is not the private key of ${host.certPath}`,
      })
    })

    it('says which file is not what it should be', () => {
      const asCert = loadServerTls(host.keyPath, host.keyPath)
      expect(asCert.status === 'error' && asCert.error).toStartWith(`${host.keyPath} is not a PEM certificate`)
      const asKey = loadServerTls(host.certPath, host.certPath)
      expect(asKey.status === 'error' && asKey.error).toStartWith(`${host.certPath} is not a usable private key`)
    })
  })
})
