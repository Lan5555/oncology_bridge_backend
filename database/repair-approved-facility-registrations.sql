-- Reconcile facilities whose founder approval committed before facility status was persisted.
-- Run after deploying the fixed review transaction. Safe to run again.
BEGIN;

UPDATE hospitals AS facility
SET status = 'ACTIVE', updated_at = now()
WHERE facility.status = 'PENDING'
  AND facility.deleted_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM users AS founder
    JOIN roles AS role ON role.id = founder.role_id
    JOIN LATERAL (
      SELECT status, reviewer_id, reviewed_at, registry, license_number
      FROM verification_applications
      WHERE user_id = founder.id
      ORDER BY submitted_at DESC, id DESC
      LIMIT 1
    ) AS application ON true
    WHERE founder.hospital_id = facility.id
      AND role.name = 'FACILITY_ADMIN'
      AND founder.active = true
      AND founder.verification_status = 'VERIFIED'
      AND application.status = 'VERIFIED'
      AND application.reviewer_id IS NOT NULL
      AND application.reviewed_at IS NOT NULL
      AND application.registry = founder.license_registry
      AND application.license_number = founder.license_number
      AND EXISTS (
        SELECT 1 FROM audit_logs AS onboarding
        WHERE onboarding.user_id = founder.id
          AND onboarding.action = 'FACILITY_ONBOARDED'
          AND onboarding.object_type = 'facility'
          AND onboarding.object_id = facility.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM facility_membership_requests AS membership
        WHERE membership.user_id = founder.id
      )
  )
RETURNING facility.id;

COMMIT;
