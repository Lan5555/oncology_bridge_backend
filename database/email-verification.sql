-- Apply after email-service.sql and before deploying the updated API.
BEGIN;

-- Preserve sign-in eligibility for accounts that predate email verification.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verification_pending boolean NOT NULL DEFAULT false;
ALTER TABLE users ALTER COLUMN email_verification_pending SET DEFAULT true;

CREATE TABLE IF NOT EXISTS email_verification_codes (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email_hash varchar(64) NOT NULL,
  code_hash varchar(64) NOT NULL,
  failed_attempts integer NOT NULL DEFAULT 0,
  resend_after timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

COMMIT;
