/**
 * Throwaway TLS certificates for transport tests, made with the openssl CLI in a temp folder, so no
 * key material lives in the repo (it is exported to the open-source mirror).
 */

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

/** False where the openssl CLI is missing (Windows without Git's); the TLS tests skip there. */
export const hasOpenssl = spawnSync('openssl', ['version']).status === 0

/** A self-signed certificate for the host name `<name>.test` (like a Tailscale certificate) and its key. */
export function makeCertPair(dir: string, name: string): { certPath: string; keyPath: string } {
  const certPath = join(dir, `${name}.crt`)
  const keyPath = join(dir, `${name}.key`)
  const result = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-subj', `/CN=${name}.test`,
  ], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`openssl failed: ${result.error?.message ?? result.stderr}`)
  return { certPath, keyPath }
}
