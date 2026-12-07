BEGIN;

CREATE TABLE IF NOT EXISTS marketplace_patient_links (
  order_id uuid PRIMARY KEY REFERENCES marketplace_orders(id) ON DELETE CASCADE,
  credential_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL
);

COMMIT;
