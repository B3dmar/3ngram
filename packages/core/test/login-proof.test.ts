// SPDX-License-Identifier: Apache-2.0
// The consent login proof (issue #506): sign/verify round trip, the lifetime,
// every bound request parameter, and the separation from access tokens. Real
// RS256 keys (jose); the db module is mocked because oauth.ts imports it.
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { LoginProofRequest } from '../src/auth/login-proof.js'
import type { OAuthJwk, OAuthVerifyConfig } from '../src/auth/oauth.js'

const resolveOauthToken = vi.fn(async () => ({
  userId: LOGIN.userId,
  clientId: 'client-x',
  kind: 'access',
  scope: 'memory:read',
  expiresAt: new Date(Date.now() + 3_600_000),
}))
const getSignInPasswordHashById = vi.fn<(id: string) => Promise<string | undefined>>()
vi.mock('@3ngram/db', () => ({ resolveOauthToken, getSignInPasswordHashById }))

const {
  LOGIN_PROOF_TTL_SECONDS,
  passwordFingerprint,
  redeemLoginProof,
  signLoginProof,
  verifyLoginProof,
} = await import('../src/auth/login-proof.js')
const { signAccessToken, verifyAccessToken } = await import('../src/auth/oauth.js')
const { openLogin, sealLogin } = await import('../src/auth/login-handle.js')

const ISSUER = 'https://api.3ngram.test/'
const RESOURCE = 'https://api.3ngram.test/mcp'
const PROOF_AUDIENCE = 'https://api.3ngram.test/oauth/authorize#login-proof'
const PROOF_TYP = '3ngram-login-proof+jwt'
const LOGIN = {
  userId: '11111111-1111-1111-1111-111111111111',
  passwordHash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA',
}
/** LOGIN as the credential check hands it on: the handle a transport holds. */
const HANDLE = sealLogin(LOGIN)
const REQUEST: LoginProofRequest = {
  clientId: 'client-x',
  redirectUri: 'https://client.test/callback',
  redirectUriSupplied: true,
  codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  scope: 'memory:read memory:write',
  state: 'state-1',
}
const NOW = new Date('2026-12-03T12:00:00Z')

interface TestKey {
  jwk: OAuthJwk
  privateKey: CryptoKey
}

async function makeKey(kid: string): Promise<TestKey> {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true })
  const jwk = {
    ...(await exportJWK(privateKey)),
    ...(await exportJWK(publicKey)),
    kty: 'RSA',
    alg: 'RS256',
    kid,
  } as OAuthJwk
  return { jwk, privateKey }
}

let current: TestKey
let old: TestKey
let foreign: TestKey
let config: OAuthVerifyConfig

beforeAll(async () => {
  current = await makeKey('current-kid')
  old = await makeKey('old-kid')
  foreign = await makeKey('foreign-kid')
  config = { issuer: ISSUER, resource: RESOURCE, keys: [current.jwk, old.jwk] }
})

function secondsLater(seconds: number): Date {
  return new Date(NOW.getTime() + seconds * 1000)
}

/** A hand-built proof: everything a real one has unless overridden. */
async function forge(
  overrides: {
    key?: TestKey
    typ?: string | undefined
    aud?: string
    iss?: string
    sub?: string | undefined
    claims?: Record<string, unknown>
    iat?: number
    exp?: number
  } = {},
): Promise<string> {
  const real = decodeJwt(await signLoginProof(HANDLE, REQUEST, config, NOW))
  const key = overrides.key ?? current
  const iat = overrides.iat ?? Math.floor(NOW.getTime() / 1000)
  const signer = new SignJWT({ pwf: real.pwf, req: real.req, ...overrides.claims })
    .setProtectedHeader({
      alg: 'RS256',
      kid: key.jwk.kid,
      ...('typ' in overrides
        ? overrides.typ === undefined
          ? {}
          : { typ: overrides.typ }
        : { typ: PROOF_TYP }),
    })
    .setIssuer(overrides.iss ?? ISSUER)
    .setAudience(overrides.aud ?? PROOF_AUDIENCE)
    .setIssuedAt(iat)
    .setExpirationTime(overrides.exp ?? iat + LOGIN_PROOF_TTL_SECONDS)
  if (!('sub' in overrides)) signer.setSubject(LOGIN.userId)
  else if (overrides.sub !== undefined) signer.setSubject(overrides.sub)
  return signer.sign(key.privateKey)
}

describe('login proof', () => {
  it('round-trips the login and the fingerprint of its password hash', async () => {
    const proof = await signLoginProof(HANDLE, REQUEST, config, NOW)
    expect(await verifyLoginProof(proof, REQUEST, config, NOW)).toEqual({
      userId: LOGIN.userId,
      passwordFingerprint: passwordFingerprint(LOGIN.passwordHash),
    })
  })

  it('the hand-built control proof verifies, so each forged variant fails for its one change', async () => {
    expect(await verifyLoginProof(await forge(), REQUEST, config, NOW)).toBeDefined()
  })

  it('never carries the password hash, and the fingerprint follows the hash', async () => {
    const proof = await signLoginProof(HANDLE, REQUEST, config, NOW)
    expect(JSON.stringify(decodeJwt(proof))).not.toContain(LOGIN.passwordHash)
    expect(passwordFingerprint(LOGIN.passwordHash)).not.toBe(
      passwordFingerprint(`${LOGIN.passwordHash}x`),
    )
    expect(passwordFingerprint(LOGIN.passwordHash)).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('lives five minutes: accepted in its last second, refused at expiry', async () => {
    expect(LOGIN_PROOF_TTL_SECONDS).toBe(300)
    const proof = await signLoginProof(HANDLE, REQUEST, config, NOW)
    expect(await verifyLoginProof(proof, REQUEST, config, secondsLater(299))).toBeDefined()
    expect(await verifyLoginProof(proof, REQUEST, config, secondsLater(300))).toBeUndefined()
  })

  it('refuses a proof issued in the future', async () => {
    const proof = await signLoginProof(HANDLE, REQUEST, config, secondsLater(60))
    expect(await verifyLoginProof(proof, REQUEST, config, NOW)).toBeUndefined()
  })

  it('refuses a proof older than the lifetime even when its exp says otherwise', async () => {
    const iat = Math.floor(NOW.getTime() / 1000)
    const proof = await forge({ iat, exp: iat + 86_400 })
    expect(await verifyLoginProof(proof, REQUEST, config, secondsLater(299))).toBeDefined()
    expect(await verifyLoginProof(proof, REQUEST, config, secondsLater(301))).toBeUndefined()
  })

  const moved: [string, LoginProofRequest][] = [
    ['client_id', { ...REQUEST, clientId: 'client-y' }],
    ['redirect_uri', { ...REQUEST, redirectUri: 'https://evil.test/callback' }],
    ['redirect_uri supplied flag', { ...REQUEST, redirectUriSupplied: false }],
    ['code_challenge', { ...REQUEST, codeChallenge: 'another-challenge' }],
    ['scope', { ...REQUEST, scope: 'memory:read' }],
    ['scope dropped', { ...REQUEST, scope: undefined }],
    ['state', { ...REQUEST, state: 'state-2' }],
    ['state dropped', { ...REQUEST, state: undefined }],
  ]
  it.each(moved)('refuses a proof presented with another %s', async (_name, other) => {
    const proof = await signLoginProof(HANDLE, REQUEST, config, NOW)
    expect(await verifyLoginProof(proof, other, config, NOW)).toBeUndefined()
  })

  it('keeps an absent scope or state apart from an empty one, and fields apart from each other', async () => {
    const bare = { ...REQUEST, scope: undefined, state: undefined }
    const proof = await signLoginProof(HANDLE, bare, config, NOW)
    expect(await verifyLoginProof(proof, bare, config, NOW)).toBeDefined()
    expect(await verifyLoginProof(proof, { ...bare, scope: '' }, config, NOW)).toBeUndefined()
    expect(await verifyLoginProof(proof, { ...bare, state: '' }, config, NOW)).toBeUndefined()
    // The same characters split differently across two fields.
    const shifted = { ...bare, clientId: 'client-xhttps', redirectUri: '://client.test/callback' }
    expect(await verifyLoginProof(proof, shifted, config, NOW)).toBeUndefined()
  })

  it('verifies a proof signed with a key that has since rotated to second place', async () => {
    const proof = await signLoginProof(HANDLE, REQUEST, config, NOW)
    const rotated = { ...config, keys: [foreign.jwk, current.jwk] }
    expect(await verifyLoginProof(proof, REQUEST, rotated, NOW)).toBeDefined()
  })

  it('refuses a proof from a key outside the set, a tampered one and garbage', async () => {
    expect(
      await verifyLoginProof(await forge({ key: foreign }), REQUEST, config, NOW),
    ).toBeUndefined()
    const proof = await signLoginProof(HANDLE, REQUEST, config, NOW)
    const [header, payload, signature] = proof.split('.') as [string, string, string]
    const other = Buffer.from(
      JSON.stringify({ ...decodeJwt(proof), sub: '22222222-2222-2222-2222-222222222222' }),
    ).toString('base64url')
    expect(payload).not.toBe(other)
    const tampered = `${header}.${other}.${signature}`
    expect(await verifyLoginProof(tampered, REQUEST, config, NOW)).toBeUndefined()
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', typ: PROOF_TYP })).toString('base64url')}.${payload}.`
    expect(await verifyLoginProof(unsigned, REQUEST, config, NOW)).toBeUndefined()
    expect(await verifyLoginProof('not-a-jwt', REQUEST, config, NOW)).toBeUndefined()
    expect(await verifyLoginProof('', REQUEST, config, NOW)).toBeUndefined()
  })

  it.each([
    ['another typ', { typ: 'at+jwt' }],
    ['no typ', { typ: undefined }],
    ['the resource audience', { aud: RESOURCE }],
    ['another issuer', { iss: 'https://other.test/' }],
    ['no subject', { sub: undefined }],
    ['an empty subject', { sub: '' }],
    ['no password fingerprint', { claims: { pwf: undefined } }],
    ['a non-string password fingerprint', { claims: { pwf: 7 } }],
    ['no request digest', { claims: { req: undefined } }],
  ])('refuses a correctly signed token with %s', async (_name, overrides) => {
    expect(await verifyLoginProof(await forge(overrides), REQUEST, config, NOW)).toBeUndefined()
  })

  it("refuses as an access token one with the access audience but the proof's typ", async () => {
    // Issue #583: defence in depth, should the proof's audience ever match.
    const now = Math.floor(Date.now() / 1000)
    const asAccess = { aud: RESOURCE, iat: now, exp: now + 60 }
    // The same token without the typ passes, so the typ alone is refused.
    expect((await verifyAccessToken(await forge({ ...asAccess, typ: undefined }), config)).ok).toBe(
      true,
    )
    expect(await verifyAccessToken(await forge(asAccess), config)).toEqual({
      ok: false,
      reason: 'invalid_token',
    })
  })

  it('an access token is not a proof, and a proof is not an access token', async () => {
    const access = await signAccessToken(
      { userId: LOGIN.userId, scope: 'memory:read', expiresAt: new Date(Date.now() + 60_000) },
      config,
    )
    expect(await verifyLoginProof(access, REQUEST, config)).toBeUndefined()
    // The resolver is stubbed to say "live access grant", so only the JWT
    // checks stand between a proof and the resource server.
    const proof = await signLoginProof(HANDLE, REQUEST, config)
    expect(await verifyLoginProof(proof, REQUEST, config)).toBeDefined()
    expect(await verifyAccessToken(proof, config)).toEqual({ ok: false, reason: 'invalid_token' })
    expect((await verifyAccessToken(access, config)).ok).toBe(true)
  })

  it('refuses to sign without a key', async () => {
    await expect(signLoginProof(HANDLE, REQUEST, { ...config, keys: [] }, NOW)).rejects.toThrow(
      'OAUTH_JWKS has no signing key',
    )
  })

  describe('redeemLoginProof', () => {
    it('returns the login with its stored hash while that hash is the verified one', async () => {
      getSignInPasswordHashById.mockResolvedValue(LOGIN.passwordHash)
      const proof = await signLoginProof(HANDLE, REQUEST, config, NOW)
      const redeemed = await redeemLoginProof(proof, REQUEST, config, NOW)
      // A handle: it shows the id only, and core opens it to the stored hash.
      expect(redeemed).toEqual({ userId: LOGIN.userId })
      expect(openLogin(redeemed as NonNullable<typeof redeemed>)).toEqual(LOGIN)
      expect(getSignInPasswordHashById).toHaveBeenCalledWith(LOGIN.userId)
    })

    it('redeems to nothing once the password hash has moved', async () => {
      getSignInPasswordHashById.mockResolvedValue(`${LOGIN.passwordHash}-changed`)
      const proof = await signLoginProof(HANDLE, REQUEST, config, NOW)
      expect(await redeemLoginProof(proof, REQUEST, config, NOW)).toBeUndefined()
    })

    it('redeems to nothing when the login no longer exists or may not sign in', async () => {
      getSignInPasswordHashById.mockResolvedValue(undefined)
      const proof = await signLoginProof(HANDLE, REQUEST, config, NOW)
      expect(await redeemLoginProof(proof, REQUEST, config, NOW)).toBeUndefined()
    })

    it('does not read the user for a proof that fails verification', async () => {
      getSignInPasswordHashById.mockClear()
      getSignInPasswordHashById.mockResolvedValue(LOGIN.passwordHash)
      const proof = await signLoginProof(HANDLE, REQUEST, config, NOW)
      const other = { ...REQUEST, clientId: 'client-y' }
      expect(await redeemLoginProof(proof, other, config, NOW)).toBeUndefined()
      expect(await redeemLoginProof(proof, REQUEST, config, secondsLater(300))).toBeUndefined()
      expect(getSignInPasswordHashById).not.toHaveBeenCalled()
    })
  })
})
