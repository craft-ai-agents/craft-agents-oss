import { X509Certificate } from 'crypto'

const PEM_CERTIFICATE_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/

/**
 * Electron's certificate-error always reports URLs with https:// scheme, so we
 * normalize wss:// → https:// (and ws:// → http://) to ensure origins compare correctly.
 */
export function normalizeOriginForCert(urlStr: string): string {
  const u = new URL(urlStr)
  if (u.protocol === 'wss:') u.protocol = 'https:'
  else if (u.protocol === 'ws:') u.protocol = 'http:'
  return u.origin
}

/** DER encoding of the first (leaf) certificate in a PEM bundle. */
export function firstCertificateDer(pem: string | Buffer): Buffer {
  const text = typeof pem === 'string' ? pem : pem.toString('utf8')
  const match = PEM_CERTIFICATE_RE.exec(text)
  if (!match) throw new Error('No PEM certificate found')
  return new X509Certificate(match[0]).raw
}

export interface TrustedLocalServerCertificate {
  origin: string
  certificateDer: Buffer
}

/**
 * Whether a Chromium certificate error is for the embedded server's own loopback
 * listener presenting the exact certificate loaded at startup. A hostname cert
 * (e.g. *.ts.net) does not cover 127.0.0.1, so Chromium rejects it even though
 * it is the configured certificate; match origin and leaf cert instead of
 * trusting arbitrary loopback certificates.
 */
export function isTrustedLocalServerCertificateError(
  url: string,
  presentedCertificatePem: string,
  expected: TrustedLocalServerCertificate,
): boolean {
  try {
    if (normalizeOriginForCert(url) !== expected.origin) return false
    return firstCertificateDer(presentedCertificatePem).equals(expected.certificateDer)
  } catch {
    return false
  }
}
