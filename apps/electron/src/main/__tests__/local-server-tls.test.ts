import { describe, it, expect } from 'bun:test'
import { X509Certificate } from 'crypto'
import {
  firstCertificateDer,
  isTrustedLocalServerCertificateError,
  normalizeOriginForCert,
} from '../local-server-tls'

// Synthetic test-only public certificates (no private keys); domain SANs only.
const LEAF_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIDEzCCAfugAwIBAgIUcwtlFf8Pd1nfnmWMFe0YcczArl8wDQYJKoZIhvcNAQEL
BQAwHDEaMBgGA1UEAwwRY3JhZnQtMTIwMS50cy5uZXQwHhcNMjYxMjE3MTUyMDEz
WhcNMzYxMjE0MTUyMDEzWjAcMRowGAYDVQQDDBFjcmFmdC0xMjAxLnRzLm5ldDCC
ASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBANVyKCAFUcDkGB0ZzeXRlqas
n9ZdBbHs/P78JXpjlAx732T6Trit4S7AgxU7GP+EfUy2A8/wd1AIAQ368pyDBjmw
bHUiz8K8XPDRtt9SHeD1uBXBObpFlE7t+0njAONpnyd/Conz5Jyux/7dEb1UkNvC
TD/nSXDKjyKJyU588M1tqgN2CI/6lRsLOFmGlPSU8rzF0gr4ENpZCQAmrtlDWqsT
7XEj1FhnPpn6grBtl8ERgal1u+19BA0PAAtdXbkF6TLsU8c0JWaGNox67F4g9e7I
RUbLsb8mG6cJNX9dinIhnSjqOCxUFL0r3uzpcdGBkLOw9DwzvHqRH80slDsE4cUC
AwEAAaNNMEswHAYDVR0RBBUwE4IRY3JhZnQtMTIwMS50cy5uZXQwCQYDVR0TBAIw
ADALBgNVHQ8EBAMCBaAwEwYDVR0lBAwwCgYIKwYBBQUHAwEwDQYJKoZIhvcNAQEL
BQADggEBAFPWH90bn6xJH8u/OUyfKGq3avrJB59OM7/MJ1dbizqo6CXEDnUTd4lR
QMEuHbeNsQZkdpXCCerBpIcAcAhpW7cnV53e6F9/u4AbN0ifB/0FTep9oI8hXmoa
C5zxocW8IXrmZbEuaH6r+tJNlv7TaOUHja7d8BJC7g/nT8SFe8DJHOHJLeGoSJC/
3YcgC7VQNgh/XbijNlRIc7hHyQIMKBBaXK/cSCx/I5titqgYEawHSZQVDag2LRRR
siVlE1bU2sSVhapnVMR1zpyiJxv8HXk6N+F3VLmesW3agAi3l7wJxQdEvGcjRvhI
qQZKk3DDpmCEpw1+SQyrRd5HCQbXZW0=
-----END CERTIFICATE-----`

const OTHER_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUfCK2n0q7Ni7OWO7gBMngJvmbHtUwDQYJKoZIhvcNAQEL
BQAwIjEgMB4GA1UEAwwXY3JhZnQtMTIwMS1vdGhlci50cy5uZXQwHhcNMjYxMjE3
MTUyMDEzWhcNMzYxMjE0MTUyMDEzWjAiMSAwHgYDVQQDDBdjcmFmdC0xMjAxLW90
aGVyLnRzLm5ldDCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAKxQINJq
dUcf+qhjmjPcz5kuAh1lSku4lxFpKz5XSL+iEzJ9lKxoeuEXKMp5ijc9jwdtTrvn
t3gVC/5ik0qnRpnimsmTnsJmaMN+hGnTpQbo56gt/drmzYAbfwMZNmnxPFrhL7Xr
w6FuB2SQAVTMIcL7NkM7nvJGahF3b3EkpsSp3oVvi+tdlJCeDFJ9sC8DcQMlqDCB
UXGwnHvp5pCOZSXL6MoWVa4KmxcAs1NiZMDySYNqDHly9QDF2t9NrSMqExSETvtZ
U3pEtjYIf7H3SlaQ/p1rLSKm97I2b6TQ5bSVzyOdXhxqGRCuMox9Bj5L73BIvRMm
+5zGd/+jm8ku4L0CAwEAAaNTMFEwIgYDVR0RBBswGYIXY3JhZnQtMTIwMS1vdGhl
ci50cy5uZXQwCQYDVR0TBAIwADALBgNVHQ8EBAMCBaAwEwYDVR0lBAwwCgYIKwYB
BQUHAwEwDQYJKoZIhvcNAQELBQADggEBAFAqebRKdNxDxuJsSJ2OC56AkXi/1Sdj
G7IXjW2V9M3PqvkBTCSwm+RjzRgLhe3zGlRhvP5cavKm6cd9ZS5PYjBDphjjifMz
G2Dqvi9mN4SXKlTbiY/34UCrQE4fjKjujr6BlkpYx2dhgWco5dOM0qv15ZKET3wT
4PxcCb7gBwPdUOJ05R0pa1fnRfYucr1kppTnhO7M8BpjV0dKaIZX2XMtzFJe5JI2
MEBjECPmpCBFM+4dhzy9y/39MoZaY68Zz1FRjumuVizA0OY6RG1AhiPXRqB7aS8h
d9Dqb7T0NCXy4BecVMzYLTEBb506KjWjHl3sgv4OV29n7+pdQuB9fWU=
-----END CERTIFICATE-----`

const EXPECTED_ORIGIN = 'https://127.0.0.1:9100'
const EXPECTED_CERT_DER = new X509Certificate(LEAF_CERT_PEM).raw
const OTHER_CERT_DER = new X509Certificate(OTHER_CERT_PEM).raw

describe('local embedded server certificate trust', () => {
  it('normalizes wss/ws URLs to https/http origins', () => {
    expect(normalizeOriginForCert('wss://127.0.0.1:9100')).toBe('https://127.0.0.1:9100')
    expect(normalizeOriginForCert('ws://127.0.0.1:9100')).toBe('http://127.0.0.1:9100')
    expect(normalizeOriginForCert('https://127.0.0.1:9100/')).toBe('https://127.0.0.1:9100')
  })

  it('extracts the leaf certificate DER from single and multi-cert PEM input', () => {
    expect(firstCertificateDer(LEAF_CERT_PEM).equals(EXPECTED_CERT_DER)).toBe(true)
    expect(firstCertificateDer(OTHER_CERT_PEM).equals(OTHER_CERT_DER)).toBe(true)
    expect(firstCertificateDer(`${LEAF_CERT_PEM}\n${OTHER_CERT_PEM}`).equals(EXPECTED_CERT_DER)).toBe(true)
    expect(firstCertificateDer(Buffer.from(`${LEAF_CERT_PEM}\n${OTHER_CERT_PEM}`)).equals(EXPECTED_CERT_DER)).toBe(true)
    expect(EXPECTED_CERT_DER.equals(OTHER_CERT_DER)).toBe(false)
  })

  it('throws when no PEM certificate is present', () => {
    expect(() => firstCertificateDer('not a certificate')).toThrow('No PEM certificate found')
  })

  it('trusts the matching leaf certificate on the exact loopback origin/port', () => {
    expect(isTrustedLocalServerCertificateError('https://127.0.0.1:9100/', LEAF_CERT_PEM, {
      origin: EXPECTED_ORIGIN,
      certificateDer: EXPECTED_CERT_DER,
    })).toBe(true)
  })

  it('rejects a different certificate on the exact origin/port', () => {
    expect(isTrustedLocalServerCertificateError('https://127.0.0.1:9100/', OTHER_CERT_PEM, {
      origin: EXPECTED_ORIGIN,
      certificateDer: EXPECTED_CERT_DER,
    })).toBe(false)
  })

  it('rejects other ports, hosts, schemes, malformed URLs, and missing PEM', () => {
    const expected = { origin: EXPECTED_ORIGIN, certificateDer: EXPECTED_CERT_DER }
    for (const url of [
      'https://127.0.0.1:9101/',
      'https://localhost:9100/',
      'https://192.168.1.10:9100/',
      'http://127.0.0.1:9100/',
      'ws://127.0.0.1:9100',
      'not a url',
    ]) {
      expect(isTrustedLocalServerCertificateError(url, LEAF_CERT_PEM, expected)).toBe(false)
    }
    expect(isTrustedLocalServerCertificateError('https://127.0.0.1:9100/', 'not a certificate', expected)).toBe(false)
    expect(isTrustedLocalServerCertificateError('https://127.0.0.1:9100/', '', expected)).toBe(false)
  })
})
