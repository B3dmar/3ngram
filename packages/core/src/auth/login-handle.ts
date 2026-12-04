// SPDX-License-Identifier: Apache-2.0
// The login a consent authenticated, as a transport may hold it (issue #574).
//
// The consent has to carry the password hash it verified from the credential
// check to the code mint, which refuses when the hash has moved since (issue
// #567). The transport sits between the two, but it has no use for the hash:
// a route that can read it can log it or put it in a response. So core hands
// the transport a handle that shows only the login's id, and keeps the hash in
// a module-private map that only core can read.
//
// sealLogin and openLogin are for core's own modules. They are NOT exported
// from the package: a transport can neither make a handle nor open one. The
// handle is frozen and carries no hash, so serializing it, spreading it or
// logging it shows the id and nothing else.
import type { VerifiedLogin } from '@3ngram/db'

declare const sealed: unique symbol

/**
 * A login that passed the credential check (verifyLogin) or whose login proof
 * was redeemed (redeemLoginProof). Opaque: it shows the login's id; the
 * password hash that was verified stays inside core. Pass it on to
 * signLoginProof or to the code grant's `login`. A handle is only valid in
 * the loaded copy of this package that made it (so: one process, and one
 * copy of core in it; a handle from another copy is refused). It cannot be
 * built from, or turned into, data.
 *
 * This keeps the hash out of a transport's reach by accident: it cannot end
 * up in a log line or a response. It is not a boundary against hostile code
 * in the same process, which JavaScript does not offer.
 */
export interface LoginHandle {
  readonly userId: string
  readonly [sealed]: true
}

const hashes = new WeakMap<LoginHandle, string>()

/** Core only: wrap a verified login. The hash is kept here, not on the handle. */
export function sealLogin(login: VerifiedLogin): LoginHandle {
  const handle = Object.freeze({ userId: login.userId }) as LoginHandle
  hashes.set(handle, login.passwordHash)
  return handle
}

/**
 * Core only: the verified login behind a handle, for the code mint, the
 * login proof and a password sign-in's session insert.
 *
 * @throws TypeError the value is not a handle this loaded copy of core made. A look-alike
 *   object (`{ userId }`, or the old `{ userId, passwordHash }` shape) is
 *   refused, so nothing a caller assembles can stand in for a credential check.
 */
export function openLogin(handle: LoginHandle): VerifiedLogin {
  const passwordHash =
    typeof handle === 'object' && handle !== null ? hashes.get(handle) : undefined
  if (passwordHash === undefined) throw new TypeError('not a verified login')
  return { userId: handle.userId, passwordHash }
}
