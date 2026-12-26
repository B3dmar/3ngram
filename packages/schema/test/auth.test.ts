// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  clientIdMetadataDocumentSchema,
  clientIdMetadataUrlSchema,
  clientRegistrationInputSchema,
  consentSubmissionSchema,
  oauthClientIdParamSchema,
  redirectUriSchema,
} from '../src/auth.js'

const clientId = 'https://client.example/oauth/client.json'

function document(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    client_id: clientId,
    client_name: 'Example MCP Client',
    redirect_uris: ['http://127.0.0.1:4321/callback'],
    ...overrides,
  }
}

describe('clientIdMetadataUrlSchema', () => {
  it('accepts an HTTPS document URL and preserves it byte-exactly', () => {
    expect(clientIdMetadataUrlSchema.parse(clientId)).toBe(clientId)
  })

  it.each([
    'http://client.example/oauth/client.json',
    'https://client.example/',
    'https://user:password@client.example/oauth/client.json',
    'https://client.example/oauth/client.json#fragment',
    'https://client.example/oauth/../client.json',
    'https://client.example/oauth/%2e%2e/client.json',
    'https://client.example/oauth/cliënt.json',
  ])('rejects an invalid client metadata URL: %s', (value) => {
    expect(clientIdMetadataUrlSchema.safeParse(value).success).toBe(false)
  })
})

describe('oauthClientIdParamSchema', () => {
  it('accepts both DCR UUIDs and CIMD URLs for grant revocation', () => {
    expect(oauthClientIdParamSchema.safeParse('00000000-0000-4000-8000-000000000000').success).toBe(
      true,
    )
    expect(oauthClientIdParamSchema.safeParse(clientId).success).toBe(true)
  })
})

describe('clientIdMetadataDocumentSchema', () => {
  it('parses the required MCP fields and defaults a public authorization-code client', () => {
    expect(clientIdMetadataDocumentSchema.parse(document())).toEqual({
      client_id: clientId,
      client_name: 'Example MCP Client',
      redirect_uris: ['http://127.0.0.1:4321/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    })
  })

  it.each([
    { client_id: undefined },
    { client_name: undefined },
    { redirect_uris: [] },
    { redirect_uris: ['http://client.example/callback'] },
    { token_endpoint_auth_method: 'client_secret_post' },
    { client_secret: 'must-not-be-accepted' },
    { client_secret_expires_at: 0 },
  ])('rejects unsafe or incomplete metadata: %o', (override) => {
    expect(clientIdMetadataDocumentSchema.safeParse(document(override)).success).toBe(false)
  })

  // grant_types/response_types advertise what the client MAY use. MCP's CIMD
  // requirements for an AS are client_id-matches-URL, redirect_uri validation,
  // and valid JSON with the required fields — grant_types is not among them, so
  // an unsupported entry must NOT condemn the whole document. Rejecting it
  // locked out claude.ai, whose real document is the first case below.
  it('narrows unsupported grant types instead of rejecting the document', () => {
    const parsed = clientIdMetadataDocumentSchema.parse(
      document({
        grant_types: [
          'authorization_code',
          'refresh_token',
          'urn:ietf:params:oauth:grant-type:jwt-bearer',
        ],
      }),
    )
    expect(parsed.grant_types).toEqual(['authorization_code', 'refresh_token'])
  })

  it('narrows unsupported response types instead of rejecting the document', () => {
    const parsed = clientIdMetadataDocumentSchema.parse(
      document({ response_types: ['code', 'token', 'id_token'] }),
    )
    expect(parsed.response_types).toEqual(['code'])
  })

  // Narrowing to empty is deliberate: usability is a policy question the
  // /authorize path answers with a precise `unsupported_grant_type`, not a
  // blanket invalid_document from the structural boundary.
  it('narrows to an empty grant list rather than failing structurally', () => {
    const parsed = clientIdMetadataDocumentSchema.parse(
      document({ grant_types: ['client_credentials'] }),
    )
    expect(parsed.grant_types).toEqual([])
  })

  it.each([{ grant_types: [] }, { grant_types: 'authorization_code' }, { response_types: [] }])(
    'still rejects a structurally malformed advertisement: %o',
    (override) => {
      expect(clientIdMetadataDocumentSchema.safeParse(document(override)).success).toBe(false)
    },
  )

  // Asymmetric with grant_types ON PURPOSE: /authorize rejects a client lacking
  // authorization_code, but nothing downstream consults response_types, so a
  // document advertising only `token` would otherwise be issued an
  // authorization code it never advertised support for.
  it('rejects a document whose response types narrow to empty', () => {
    expect(
      clientIdMetadataDocumentSchema.safeParse(document({ response_types: ['token'] })).success,
    ).toBe(false)
  })

  // A per-element length cap would reject before the filter runs, so one long
  // vendor extension URI would condemn a document we can otherwise serve —
  // exactly what narrowing exists to prevent. Size is bounded upstream (the
  // resolver caps the fetched document at 5 KiB) and by the array length here.
  it('narrows a long unsupported extension grant instead of rejecting it', () => {
    const longGrant = `urn:example:params:oauth:grant-type:${'x'.repeat(200)}`
    const parsed = clientIdMetadataDocumentSchema.parse(
      document({ grant_types: ['authorization_code', longGrant] }),
    )
    expect(parsed.grant_types).toEqual(['authorization_code'])
  })

  it('narrows a long unsupported response type instead of rejecting it', () => {
    const parsed = clientIdMetadataDocumentSchema.parse(
      document({ response_types: ['code', 'y'.repeat(300)] }),
    )
    expect(parsed.response_types).toEqual(['code'])
  })
})

// token_endpoint_auth_method is the client's PREFERENCE. A document that also
// lists `none` as supported is a public client this AS can serve; rejecting it
// locked out ChatGPT, which prefers private_key_jwt and falls back to `none`.
describe('clientIdMetadataDocumentSchema token endpoint auth method', () => {
  it.each([
    { token_endpoint_auth_method: 'none' },
    {
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    },
    { token_endpoint_auth_methods_supported: ['none'] },
    // The supported list outranks the preference, whatever the preference is.
    {
      token_endpoint_auth_method: 'client_secret_basic',
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
    },
  ])('resolves a public client: %o', (override) => {
    const parsed = clientIdMetadataDocumentSchema.parse(document(override))
    expect(parsed.token_endpoint_auth_method).toBe('none')
    expect(parsed).not.toHaveProperty('token_endpoint_auth_methods_supported')
  })

  it.each([
    { token_endpoint_auth_method: 'private_key_jwt' },
    {
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: ['private_key_jwt'],
    },
    {
      token_endpoint_auth_method: 'client_secret_basic',
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    },
    { token_endpoint_auth_method: '' },
    { token_endpoint_auth_methods_supported: ['private_key_jwt'] },
    {
      token_endpoint_auth_method: 'none',
      token_endpoint_auth_methods_supported: ['private_key_jwt'],
    },
    { token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: [] },
    {
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: 'none',
    },
    {
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_methods_supported: [
        'none',
        ...Array.from({ length: 16 }, (_, i) => `m${i}`),
      ],
    },
  ])('rejects a client that cannot authenticate as none: %o', (override) => {
    expect(clientIdMetadataDocumentSchema.safeParse(document(override)).success).toBe(false)
  })
})

// Verbatim live documents of the clients users actually connect. Every CIMD
// outage so far came from a real client adding a field or value this schema
// rejected; these fail CI instead of production. Refresh by re-fetching each
// client_id URL (captured 2026-10-05).
describe('clientIdMetadataDocumentSchema real client documents', () => {
  const fixture = (name: string): unknown =>
    JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/cimd', `${name}.json`), 'utf8'))

  it.each([
    [
      'chatgpt',
      'https://chatgpt.com/oauth/client.json',
      ['https://chatgpt.com/connector_platform_oauth_redirect'],
    ],
    [
      'claude-ai',
      'https://claude.ai/oauth/mcp-oauth-client-metadata',
      ['https://claude.ai/api/mcp/auth_callback'],
    ],
    [
      'claude-code',
      'https://claude.ai/oauth/claude-code-client-metadata',
      ['http://localhost/callback', 'http://127.0.0.1/callback'],
    ],
  ])('parses %s as a public authorization-code client', (name, clientIdUrl, redirectUris) => {
    const parsed = clientIdMetadataDocumentSchema.parse(fixture(name))
    expect(parsed.client_id).toBe(clientIdUrl)
    expect(parsed.redirect_uris).toEqual(redirectUris)
    expect(parsed.token_endpoint_auth_method).toBe('none')
    expect(parsed.grant_types).toEqual(['authorization_code', 'refresh_token'])
    expect(parsed.response_types).toEqual(['code'])
  })
})

// RFC 8252 §7.3 names THREE loopback literals — `localhost`, `127.0.0.1` and
// the IPv6 `[::1]` — and an IPv6-only native client can bind no other. The
// http allowlist covered the first two, so core's loopback port matching could
// never see a registered `[::1]`: the registration (DCR) or the metadata
// document (CIMD) was rejected at this boundary first.
describe('redirectUriSchema (RFC 8252 loopback hosts)', () => {
  it.each([
    'http://localhost/callback',
    'http://localhost:4000/callback',
    'http://127.0.0.1/callback',
    'http://127.0.0.1:4000/callback',
    'http://[::1]/callback',
    'http://[::1]:4000/callback',
    'https://client.example/callback',
    'https://client.example:8443/callback',
  ])('accepts %s and preserves it byte-exactly', (uri) => {
    expect(redirectUriSchema.parse(uri)).toBe(uri)
  })

  // The pattern sees WHATWG `URL.hostname`, which is BRACKETED and already
  // canonicalized — so every spelling of the IPv6 loopback arrives as `[::1]`,
  // and the value is still STORED exactly as it was presented.
  it('accepts a non-canonical spelling of the IPv6 loopback, unmodified', () => {
    expect(redirectUriSchema.parse('http://[0:0:0:0:0:0:0:1]/callback')).toBe(
      'http://[0:0:0:0:0:0:0:1]/callback',
    )
  })

  it.each([
    // Another IPv6 address is not the loopback, however close it reads.
    'http://[::2]/callback',
    'http://[fe80::1]/callback',
    'http://[::ffff:127.0.0.1]/callback',
    // http stays loopback-only; everything else must be https.
    'http://client.example/callback',
    'http://127.0.0.2/callback',
    // A fragment is banned outright (RFC 6749 §3.1.2), loopback included.
    'http://[::1]/callback#fragment',
  ])('rejects %s', (uri) => {
    expect(redirectUriSchema.safeParse(uri).success).toBe(false)
  })

  // RFC 6749 §3.1.2 requires an absolute RFC 3986 URI, so anything outside that
  // grammar is percent-encoded by the client. Enforcing it HERE (rather than in
  // core, where the port matcher first needed it) keeps one validation boundary
  // and means every accepted redirect_uri gets the same port relaxation.
  it.each([
    ['a non-ASCII path', 'http://localhost/caf\u00e9'],
    ['a raw space', 'http://localhost/call back'],
    // The WHATWG parser reads `\` as `/`, so this URI MEANS /@evil.com/callback.
    ['a backslash', 'http://localhost\\@evil.com/callback'],
    ['a double quote', 'https://example.com/cb"x'],
    ['a caret', 'https://example.com/cb^x'],
    ['a brace', 'https://example.com/cb{x}'],
    ['a control character', 'https://example.com/cb\u0007'],
  ])('rejects %s', (_label, uri) => {
    expect(redirectUriSchema.safeParse(uri).success).toBe(false)
  })

  it.each([
    ['the percent-encoded form of the same path', 'http://localhost/caf%C3%A9'],
    ['a query of sub-delims and unreserved characters', 'http://localhost/cb?a+b=c&d~e=%20'],
    ['a port with a percent-encoded path', 'http://127.0.0.1:4000/caf%C3%A9'],
  ])('accepts %s', (_label, uri) => {
    expect(redirectUriSchema.parse(uri)).toBe(uri)
  })

  it('accepts an IPv6-loopback redirect through the DCR and CIMD boundaries', () => {
    const uri = 'http://[::1]/callback'
    expect(clientRegistrationInputSchema.parse({ redirect_uris: [uri] }).redirect_uris).toEqual([
      uri,
    ])
    expect(
      clientIdMetadataDocumentSchema.parse(document({ redirect_uris: [uri] })).redirect_uris,
    ).toEqual([uri])
  })

  // Both boundaries compose redirectUriSchema, so neither can register a URI
  // whose raw bytes and parsed meaning disagree.
  it('rejects a backslash redirect through the DCR and CIMD boundaries', () => {
    const uri = 'http://localhost\\@evil.com/callback'
    expect(clientRegistrationInputSchema.safeParse({ redirect_uris: [uri] }).success).toBe(false)
    expect(
      clientIdMetadataDocumentSchema.safeParse(document({ redirect_uris: [uri] })).success,
    ).toBe(false)
  })
})

describe('consentSubmissionSchema (issue #506: credentials or a login proof)', () => {
  const common = {
    client_id: 'client-x',
    redirect_uri: 'https://client.example/callback',
    response_type: 'code',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    code_challenge_method: 'S256',
    csrf_token: 'csrf',
  }
  const account = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'
  const credentials = { email: 'A@Example.com', password: 'pw' }

  it('accepts credentials, with or without an account', () => {
    const plain = consentSubmissionSchema.parse({ ...common, ...credentials })
    expect(plain).toMatchObject({ email: 'a@example.com', password: 'pw' })
    expect('login_proof' in plain).toBe(false)
    expect(consentSubmissionSchema.parse({ ...common, ...credentials, account }).account).toBe(
      account,
    )
  })

  it('accepts a login proof with an account, and no credentials', () => {
    const parsed = consentSubmissionSchema.parse({ ...common, login_proof: 'a.b.c', account })
    expect(parsed).toMatchObject({ login_proof: 'a.b.c', account })
    expect('email' in parsed).toBe(false)
  })

  it('reads a body with both as credentials and drops the proof', () => {
    const parsed = consentSubmissionSchema.parse({
      ...common,
      ...credentials,
      login_proof: 'a.b.c',
    })
    expect('login_proof' in parsed).toBe(false)
    expect(parsed).toMatchObject({ email: 'a@example.com' })
  })

  it.each([
    ['neither credentials nor a proof', { ...common }],
    ['neither, with an account', { ...common, account }],
    ['a proof without an account', { ...common, login_proof: 'a.b.c' }],
    ['a proof with a malformed account', { ...common, login_proof: 'a.b.c', account: 'me' }],
    ['an empty proof', { ...common, login_proof: '', account }],
    ['an oversized proof', { ...common, login_proof: 'x'.repeat(4097), account }],
    ['an email without a password', { ...common, email: 'a@example.com' }],
    [
      'a password and a proof but no email or account',
      { ...common, password: 'pw', login_proof: 'a.b.c' },
    ],
    [
      'a proof without the CSRF token',
      { ...common, csrf_token: undefined, login_proof: 'a.b.c', account },
    ],
  ])('rejects %s', (_name, body) => {
    expect(consentSubmissionSchema.safeParse(body).success).toBe(false)
  })
})
