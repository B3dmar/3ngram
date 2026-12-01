-- issue #551: align auth_reset_password's oauth_tokens revocation with the
-- id-ordered token lock order used by account erasure (0049) and client
-- disconnect (revokeClientForUser), so a password reset racing either path
-- acquires its token locks in the same order and cannot deadlock.
--
-- Keeps the entire 0025 contract verbatim (one transaction, per-user
-- auth_reset_password advisory lock, tombstone refusal, SECURITY DEFINER with
-- pinned search_path, explicit user_id scoping) and adds the id-ordered
-- FOR UPDATE acquisition immediately before revoking oauth_tokens.
CREATE OR REPLACE FUNCTION auth_reset_password(p_token_hash text, p_new_password_hash text)
RETURNS TABLE (user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_user_id uuid;
BEGIN
  -- Peek (no consume) to learn the owner of a still-valid token. Racy by
  -- design: used only to choose the advisory key — the authority is the
  -- post-lock re-check+consume below.
  SELECT t.user_id INTO v_user_id
  FROM password_reset_tokens t
  WHERE t.token_hash = p_token_hash AND t.consumed_at IS NULL AND t.expires_at > now();
  IF v_user_id IS NULL THEN
    RETURN; -- no row -> caller raises InvalidResetTokenError
  END IF;

  -- Serialize every reset for this user. Held to commit (xact lock).
  PERFORM pg_advisory_xact_lock(hashtext('auth_reset_password'), hashtext(v_user_id::text));

  -- Re-check + consume the presented token UNDER the lock (expiry filter MUST
  -- stay aligned with the peek above). A concurrent reset that already won will
  -- have burned this token, so this matches zero rows and we bail.
  UPDATE password_reset_tokens
  SET consumed_at = now()
  WHERE token_hash = p_token_hash AND consumed_at IS NULL AND expires_at > now();
  IF NOT FOUND THEN
    RETURN; -- raced and lost -> InvalidResetTokenError
  END IF;

  -- Refuse to set a password on a tombstoned account. Deletion takes
  -- this SAME advisory lock, so this read cannot race a not-yet-committed
  -- deletion; the token is already consumed above, so a deleted account simply
  -- yields no password change (caller raises InvalidResetTokenError, no oracle).
  PERFORM 1 FROM users u
  WHERE u.id = v_user_id
    AND (u.email = 'deleted-' || v_user_id::text || '@deleted.invalid'
         OR u.password_hash = '!erased');
  IF FOUND THEN
    RETURN;
  END IF;

  -- Explicit user_id / id scoping: the definer bypasses RLS and sets no
  -- app.user_id, so these predicates are the SOLE tenant boundary.
  UPDATE users SET password_hash = p_new_password_hash WHERE id = v_user_id;
  DELETE FROM user_sessions s WHERE s.user_id = v_user_id; -- revoke ALL sessions
  -- Revoke ALL issued agent credentials — lock oauth_tokens in id order first
  -- (matching auth_revoke_actor_oauth_tokens and revokeClientForUser).
  PERFORM 1 FROM oauth_tokens t
  WHERE t.user_id = v_user_id AND t.revoked_at IS NULL
  ORDER BY t.id
  FOR UPDATE;
  UPDATE oauth_tokens t SET revoked_at = now()
  WHERE t.user_id = v_user_id AND t.revoked_at IS NULL; -- OAuth access + refresh
  UPDATE api_keys k SET revoked_at = now()
  WHERE k.user_id = v_user_id AND k.revoked_at IS NULL; -- headless API keys
  UPDATE password_reset_tokens t
  SET consumed_at = now()
  WHERE t.user_id = v_user_id AND t.consumed_at IS NULL; -- burn ALL sibling tokens

  RETURN QUERY SELECT v_user_id;
END;
$$;
