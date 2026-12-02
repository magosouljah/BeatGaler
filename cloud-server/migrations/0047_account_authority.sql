BEGIN;
SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s';
ALTER TABLE users ADD COLUMN auth_generation bigint NOT NULL DEFAULT 1 CHECK (auth_generation > 0),
  ADD COLUMN auth_bump_xid xid8, ADD COLUMN provisional_id text,
  ADD CONSTRAINT users_provisional_check CHECK (provisional_id IS NULL OR (provisional_id ~ '^(signup:[A-Za-z0-9_-]+|oauth:(google|x):[0-9a-f]{64})$' AND num_nonnulls(username, username_source, email, password_hash, password_hash_algorithm, password_salt) = 0));
CREATE UNIQUE INDEX users_provisional_id_unique_idx ON users(provisional_id) WHERE provisional_id IS NOT NULL;
CREATE UNIQUE INDEX provider_identities_user_provider_idx ON provider_identities(user_id, provider);
ALTER TABLE auth_sessions ADD COLUMN client_kind text, ADD COLUMN last_seen_at timestamptz;
ALTER TABLE auth_email_changes ADD COLUMN session_key_hash text CHECK (session_key_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE pending_signups DROP CONSTRAINT pending_signups_email_normalized_key,
  ALTER COLUMN challenge_expires_at DROP NOT NULL, ALTER COLUMN password_hash DROP NOT NULL, ALTER COLUMN password_salt DROP NOT NULL,
  ALTER COLUMN link_token_hash DROP NOT NULL, ALTER COLUMN manual_code_hash DROP NOT NULL, ALTER COLUMN continuation_hash DROP NOT NULL,
  ADD COLUMN activation_id uuid, ADD COLUMN activation_until timestamptz, ADD COLUMN archived_at timestamptz,
  ADD COLUMN activation_error text CHECK (char_length(activation_error) <= 120),
  ADD CONSTRAINT pending_signups_archive_check CHECK (archived_at IS NULL OR status = 'ACTIVE'),
  ADD CONSTRAINT pending_signups_activation_check CHECK ((activation_id IS NULL) = (activation_until IS NULL)
    AND (activation_id IS NULL OR (status = 'PROVISIONING' AND verified_at IS NOT NULL))),
  ADD CONSTRAINT pending_signups_secrets_check CHECK (status IN ('ACTIVE','EXPIRED','CANCELLED')
    OR num_nonnulls(password_hash, password_salt, link_token_hash, manual_code_hash, continuation_hash, challenge_expires_at) = 6);
CREATE UNIQUE INDEX pending_signups_email_live_idx ON pending_signups(email_normalized) WHERE archived_at IS NULL;
CREATE INDEX pending_signups_user_idx ON pending_signups(activated_user_id) WHERE activated_user_id IS NOT NULL;
CREATE FUNCTION guard_signup_identity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id <> OLD.id OR NEW.email_normalized <> OLD.email_normalized OR (OLD.status = 'ACTIVE' AND
       (NEW.status <> 'ACTIVE' OR NEW.verified_at IS DISTINCT FROM OLD.verified_at
        OR NEW.activated_user_id IS DISTINCT FROM OLD.activated_user_id
        OR (OLD.archived_at IS NOT NULL AND NEW.archived_at IS DISTINCT FROM OLD.archived_at)))
    THEN RAISE EXCEPTION 'SIGNUP_IDENTITY_IMMUTABLE' USING ERRCODE = '23514'; END IF;
    IF OLD.status = 'ACTIVE' AND (OLD.archived_at IS NOT NULL OR NEW.archived_at IS NULL) THEN RETURN NEW; END IF;
  END IF;
  IF NEW.status = 'ACTIVE' AND num_nonnulls(NEW.activated_user_id, NEW.verified_at) < 2
  THEN RAISE EXCEPTION 'SIGNUP_ACTIVATION_INCOMPLETE' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER pending_signups_identity BEFORE INSERT OR UPDATE ON pending_signups FOR EACH ROW EXECUTE FUNCTION guard_signup_identity();
CREATE FUNCTION forbid_signup_evidence_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  RAISE EXCEPTION 'SIGNUP_EVIDENCE_REQUIRED' USING ERRCODE = '23514'; END; $$;
CREATE TRIGGER pending_signups_no_delete BEFORE DELETE OR TRUNCATE ON pending_signups
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_signup_evidence_delete();
CREATE TRIGGER auth_ledger_no_delete BEFORE DELETE OR TRUNCATE ON auth_provisioning_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_signup_evidence_delete();
CREATE TRIGGER auth_delivery_signup_no_delete BEFORE DELETE ON auth_delivery_outbox FOR EACH ROW WHEN (OLD.signup_id IS NOT NULL) EXECUTE FUNCTION forbid_signup_evidence_delete();
CREATE TRIGGER auth_delivery_no_truncate BEFORE TRUNCATE ON auth_delivery_outbox FOR EACH STATEMENT EXECUTE FUNCTION forbid_signup_evidence_delete();
CREATE FUNCTION protect_user_evidence() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF OLD.provisional_id IS NOT NULL OR EXISTS (SELECT 1 FROM pending_signups WHERE activated_user_id = OLD.id)
    OR EXISTS (SELECT 1 FROM provider_identities WHERE user_id = OLD.id) THEN RAISE EXCEPTION 'USER_EVIDENCE_REQUIRED' USING ERRCODE = '23514'; END IF;
  RETURN OLD;
END; $$;
CREATE TRIGGER users_signup_evidence BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION protect_user_evidence();
ALTER TABLE auth_delivery_outbox ADD COLUMN user_id text REFERENCES users(id) ON DELETE CASCADE, ADD COLUMN subject_ref text,
  ADD COLUMN expires_at timestamptz, ADD COLUMN claim_id uuid, ADD COLUMN claim_until timestamptz,
  ADD CONSTRAINT auth_delivery_claim_check CHECK ((claim_id IS NULL) = (claim_until IS NULL) AND (claim_id IS NULL OR state = 'SENDING')),
  ADD CONSTRAINT auth_delivery_kind_check CHECK ((kind = 'signup_verification' AND signup_id IS NOT NULL AND user_id IS NULL AND expires_at IS NULL)
    OR (kind IN ('email_verification','password_reset','email_change_confirmation','email_changed_notice')
      AND signup_id IS NULL AND num_nonnulls(user_id, subject_ref, expires_at) = 3));
CREATE INDEX auth_delivery_outbox_claim_idx ON auth_delivery_outbox(claim_until) WHERE state = 'SENDING';
CREATE TABLE account_tokens (token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'), user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('email_verification','password_reset','reauth')), session_key_hash text CHECK (session_key_hash ~ '^[0-9a-f]{64}$'),
  method text CHECK (method IN ('password','password+totp','password+recovery','oauth:google','oauth:x')),
  request_hash text CHECK (request_hash ~ '^[0-9a-f]{64}$'), issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > issued_at), consumed_at timestamptz,
  receipt_ciphertext bytea, receipt_nonce bytea, receipt_key_version integer CHECK (receipt_key_version > 0),
  CHECK (num_nonnulls(session_key_hash, method) = CASE WHEN kind = 'reauth' THEN 2 ELSE 0 END),
  CHECK (num_nonnulls(receipt_ciphertext, receipt_nonce, receipt_key_version) IN (0, 3) AND (kind = 'reauth' OR receipt_ciphertext IS NULL)),
  CHECK ((request_hash IS NOT NULL) = (method IS NOT DISTINCT FROM 'password+recovery')),
  CHECK ((receipt_ciphertext IS NOT NULL) = (request_hash IS NOT NULL OR consumed_at IS NOT NULL)), CHECK (consumed_at IS NULL OR kind = 'reauth'));
CREATE INDEX account_tokens_user_idx ON account_tokens(user_id, kind);
CREATE INDEX account_tokens_expiry_idx ON account_tokens(expires_at);
CREATE UNIQUE INDEX account_tokens_request_idx ON account_tokens(user_id, session_key_hash, request_hash) WHERE request_hash IS NOT NULL;
CREATE TABLE mfa_recovery_codes (user_id text REFERENCES users(id) ON DELETE CASCADE,
  code_hash text CHECK (code_hash ~ '^[0-9a-f]{64}$'), PRIMARY KEY (user_id, code_hash));
CREATE TABLE account_notices (id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE, type text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(details) = 'object'), created_at timestamptz NOT NULL);
CREATE INDEX account_notices_user_idx ON account_notices(user_id, created_at DESC);
COMMIT;
