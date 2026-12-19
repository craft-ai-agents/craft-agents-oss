/**
 * TLS certificate files for the RPC server's network listener.
 */

import { readFileSync } from 'node:fs'
import { X509Certificate, createPrivateKey, type KeyObject } from 'node:crypto'
import { createSecureContext } from 'node:tls'
import type { WsRpcTlsOptions } from './server.ts'

export type ServerTlsLoad =
  | { status: 'off' }
  | { status: 'ok'; tls: WsRpcTlsOptions }
  | { status: 'error'; error: string }

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Reads a PEM certificate and private key and checks that a TLS server can use them. Never throws:
 * a pair that can't be used comes back as `error` with the reason, so the caller can keep the
 * server off the network instead of failing to start or listening in cleartext (OSS #1201).
 */
export function loadServerTls(certPath?: string, keyPath?: string): ServerTlsLoad {
  if (!certPath && !keyPath) return { status: 'off' }
  if (!certPath) return { status: 'error', error: 'A TLS private key is set without its certificate' }
  if (!keyPath) return { status: 'error', error: 'A TLS certificate is set without its private key' }

  let cert: Buffer
  let key: Buffer
  try {
    cert = readFileSync(certPath)
    key = readFileSync(keyPath)
  } catch (err) {
    return { status: 'error', error: errorMessage(err) }
  }

  let certificate: X509Certificate
  try {
    certificate = new X509Certificate(cert)
  } catch (err) {
    return { status: 'error', error: `${certPath} is not a PEM certificate (${errorMessage(err)})` }
  }
  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(key)
  } catch (err) {
    return { status: 'error', error: `${keyPath} is not a usable private key (${errorMessage(err)})` }
  }
  if (!certificate.checkPrivateKey(privateKey)) {
    return { status: 'error', error: `${keyPath} is not the private key of ${certPath}` }
  }

  try {
    // What https.createServer runs: Node's (Electron) refuses whatever the server would; Bun's checks
    // nothing, which is why the checks above come first.
    createSecureContext({ cert, key })
  } catch (err) {
    return { status: 'error', error: errorMessage(err) }
  }
  return { status: 'ok', tls: { cert, key } }
}
