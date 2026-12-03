---
"@3ngram/db": minor
"@3ngram/schema": minor
"@3ngram/core": minor
"@3ngram/server": minor
---

The consent page now has an account picker (#506). A login that the act-as hook grants other accounts, and that submits correct credentials without an `account`, gets no code yet: `POST /oauth/authorize` answers `200` with a page listing its own account first and then the granted ones, nothing preselected. Choosing one posts the form again with the chosen `account` and a `login_proof` in place of the credentials, and the code is minted through the existing path, with the choice re-resolved through the hook. The proof is the five-minute signed token from `signLoginProof`; a proof that does not hold (forged, expired, signed for another request, or older than a password reset or change) gets the wrong-password answer and no code. It is not single use within its five minutes.

Behaviour change for a deployment with a `resolveActAs` hook: such a login used to get a code for itself straight away, and the hook is now also asked once on every credentials POST that names no account (a throw there fails that consent). A consent POST that already names an `account`, a login the hook grants nothing, and a deployment with no hook are unchanged.

`consentSubmissionSchema` in `@3ngram/schema` is now a union: credentials (as before), or `login_proof` with a required `account`. `@3ngram/core/auth` adds `redeemLoginProof`, which verifies a proof and returns the login for the mint only while the stored password hash is still the verified one and sign-in is not disabled, plus `resolvePickerTargets` and `pickerChoiceAccount`, the picker's two account rules. `@3ngram/db` adds `getSignInPasswordHashById`. No migration.
