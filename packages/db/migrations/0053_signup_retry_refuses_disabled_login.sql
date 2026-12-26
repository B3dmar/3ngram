-- issue #580 (follow-up to #529): a signup retry must not replace the password
-- or mint a verification link for an account whose sign-in is disabled.
--
-- Core reads `login_disabled_at` before it calls this function, but that read
-- is outside this transaction: a retry that read the flag just before a
-- concurrent disableLogin could still run afterwards and leave a fresh link
-- behind. The flag is now part of the UPDATE's predicate, under the
-- `auth_verify_email` lock that disableLogin takes too (login-disabled.ts), so
-- the two are ordered: a retry that runs after the disable changes nothing and
-- returns false, and a retry that ran before it has its link deleted by the
-- disable.
--
-- Everything else is the 0019 body unchanged: same signature, same lock, same
-- compare-and-swap on the expected hash, same unverified-only gate, SECURITY
-- DEFINER with a pinned search_path. CREATE OR REPLACE keeps the function's
-- owner and grants. Function-body only: no table is rewritten or locked.
CREATE OR REPLACE FUNCTION auth_retry_unverified_signup(
  p_user_id uuid,
  p_expected_password_hash text,
  p_new_password_hash text,
  p_token_hash text,
  p_client_proof_hash text,
  p_expires_at timestamp with time zone
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('auth_verify_email'), hashtext(p_user_id::text));

  UPDATE users u
  SET password_hash = p_new_password_hash, updated_at = now()
  WHERE u.id = p_user_id
    AND u.password_hash = p_expected_password_hash
    AND u.email_verified_at IS NULL
    AND u.login_disabled_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE email_verification_tokens t
  SET consumed_at = now()
  WHERE t.user_id = p_user_id AND t.consumed_at IS NULL;

  INSERT INTO email_verification_tokens (user_id, token_hash, client_proof_hash, expires_at)
  VALUES (p_user_id, p_token_hash, p_client_proof_hash, p_expires_at);

  RETURN true;
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION auth_retry_unverified_signup(uuid, text, text, text, text, timestamp with time zone) FROM PUBLIC;
