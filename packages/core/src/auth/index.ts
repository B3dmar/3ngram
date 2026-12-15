// SPDX-License-Identifier: Apache-2.0
// DuplicateEmailError: provisioning error surface; AuditLogEntry+insertAuditLog:
// re-exported to keep apps/* off @3ngram/db (layering hard rule 5).
// disableLogin/enableLogin (issue #529): the same, for a deployment's extension.

export {
  type AuditLogEntry,
  DuplicateEmailError,
  disableLogin,
  enableLogin,
  insertAuditLog,
  // The building block of a deployment's ActAsResolver (issue #639). Granting
  // and withdrawing stay on @3ngram/db: operator code, never a request path.
  listAccountGrants,
  ResourceLimitExceededError,
} from '@3ngram/db'
export {
  type ActAsResolver,
  type ActAsTarget,
  ActAsWithdrawnError,
  type ConsentSubject,
  pickerChoiceAccount,
  resolveConsentSubject,
  resolvePickerTargets,
} from './act-as.js'
export {
  type ApiKeyMetadata,
  authenticateApiKey,
  hashApiKey,
  type IssuedApiKey,
  issueApiKey,
  listApiKeys,
  revokeApiKey,
  touchApiKeyLastUsed,
} from './api-keys.js'
export {
  type ClientMetadataAddress,
  type ClientMetadataDocumentFetcher,
  ClientMetadataError,
  type ClientMetadataFailure,
  type ClientMetadataFetchOptions,
  type ClientMetadataFetchResult,
  type ClientMetadataHostnameResolver,
  type ClientMetadataHttpResponse,
  type ClientMetadataPinnedGet,
  ClientMetadataResolver,
  type ClientMetadataResolverOptions,
  fetchClientMetadataDocument,
  isPublicClientMetadataAddress,
} from './client-metadata.js'
export {
  InvalidEmailVerificationTokenError,
  requestEmailVerification,
  requestSignup,
  resendEmailVerification,
  verifyEmail,
} from './email-verification.js'
export {
  LOGIN_PROOF_TTL_SECONDS,
  type LoginProofRequest,
  passwordFingerprint,
  redeemLoginProof,
  signLoginProof,
  type VerifiedLoginProof,
} from './login-proof.js'
export {
  assertSigningKeysUsable,
  derivePublicJwks,
  MEMORY_READ_SCOPE,
  MEMORY_WRITE_SCOPE,
  type MemoryScope,
  type OAuthJwk,
  type OAuthVerifyConfig,
  parseScopes,
  rotateKeyArray,
  type SignAccessTokenParams,
  signAccessToken,
  type VerifiedAccessToken,
  type VerifyFailure,
  type VerifyResult,
  verifyAccessToken,
} from './oauth.js'
export {
  type AuthorizedClientView,
  authenticateClientCredentials,
  type ClientResolutionFailure,
  hashClientSecret,
  listAuthorizedClients,
  type OAuthClientInformation,
  type OAuthClientsStore,
  oauthClientsStore,
  type ResolveOAuthClientOptions,
  registerOAuthClient,
  resolveOAuthClient,
  revokeActorGrant,
  revokeAuthorizedClient,
  touchClientLastUsed,
} from './oauth-clients.js'
export {
  ACCESS_TOKEN_TTL_SECONDS,
  type AuthorizeCodeGrant,
  buildAuthorizationResponseUrl,
  createOAuthServerProvider,
  type IssuedOAuthGrant,
  OAuthGrantError,
  type OAuthGrantFailure,
  type OAuthServerProviderShape,
  type OAuthTokenResponse,
  type RedirectCapable,
  resolveRegisteredRedirectUri,
  supportsAuthorizationResponseIssuer,
  type VerifiedTokenInfo,
} from './oauth-provider.js'
export { getOnboardingStatus, type OnboardingStatus } from './onboarding.js'
export { hashPassword, verifyPassword } from './password.js'
export {
  assertPasswordNotBreached,
  type BreachCheckLogger,
  type PasswordBreachCheckOptions,
  PasswordBreachedError,
  type PwnedRangeFetcher,
} from './password-breach.js'
export { getUserProfile, setUserProfile } from './profile.js'
export { provisionVerifiedAccount } from './provisioning.js'
export {
  InvalidResetTokenError,
  requestPasswordReset,
  resetPassword,
} from './reset-tokens.js'
export {
  authenticateToken,
  type ChangePasswordOptions,
  CredentialChangedError,
  changePasswordAndRevokeOthers,
  EmailNotVerifiedError,
  issueSession,
  LoginDisabledError,
  type LoginHandle,
  login,
  type SessionGrant,
  verifyCredentials,
  verifyLogin,
} from './sessions.js'
export {
  changePassword,
  createUnverifiedUser,
  createUser,
  InvalidCurrentPasswordError,
  type ProvisionedUser,
  verifyCurrentPasswordHash,
} from './users.js'
