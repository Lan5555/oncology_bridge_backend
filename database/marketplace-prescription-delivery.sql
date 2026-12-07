-- Apply after purchase-orders.sql and prescription-review.sql.
BEGIN;

CREATE INDEX IF NOT EXISTS marketplace_prescription_delivered_idx
  ON marketplace_orders(prescription_id)
  WHERE prescription_id IS NOT NULL AND order_status='DELIVERED'
    AND reservation_state='CONSUMED' AND payment_status IN ('PAID','REFUNDED','PARTIALLY_REFUNDED');

CREATE OR REPLACE FUNCTION refresh_marketplace_prescription_delivery(target_prescription uuid)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  prescribed_units integer;
  delivered_units bigint;
  next_stage text;
BEGIN
  -- Serialize deliveries for different orders linked to the same prescription.
  SELECT qty INTO prescribed_units FROM prescriptions
  WHERE id=target_prescription AND auth_status IN ('Approved','Cleared')
    AND order_stage IN ('Waiting','Partially delivered')
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(SUM(quantity),0) INTO delivered_units
  FROM marketplace_orders
  WHERE prescription_id=target_prescription AND order_status='DELIVERED'
    AND reservation_state='CONSUMED' AND payment_status IN ('PAID','REFUNDED','PARTIALLY_REFUNDED');

  IF delivered_units > 0 THEN
    next_stage := CASE WHEN delivered_units >= prescribed_units THEN 'Delivered'
                       ELSE 'Partially delivered' END;

    UPDATE prescriptions SET order_stage=next_stage
    WHERE id=target_prescription AND order_stage IS DISTINCT FROM next_stage;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION sync_marketplace_prescription_delivery()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_marketplace_prescription_delivery(NEW.prescription_id);
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS marketplace_prescription_delivery ON marketplace_orders;
CREATE TRIGGER marketplace_prescription_delivery AFTER UPDATE OF order_status ON marketplace_orders
FOR EACH ROW WHEN (
  NEW.prescription_id IS NOT NULL AND OLD.order_status IS DISTINCT FROM NEW.order_status
  AND NEW.order_status='DELIVERED' AND NEW.payment_status='PAID' AND NEW.reservation_state='CONSUMED'
)
EXECUTE FUNCTION sync_marketplace_prescription_delivery();

-- Reconcile historical deliveries and preserve existing clinical terminal stages.
SELECT refresh_marketplace_prescription_delivery(deliveries.prescription_id)
FROM (
  SELECT DISTINCT prescription_id FROM marketplace_orders
  WHERE prescription_id IS NOT NULL AND order_status='DELIVERED'
    AND reservation_state='CONSUMED' AND payment_status IN ('PAID','REFUNDED','PARTIALLY_REFUNDED')
) deliveries
ORDER BY deliveries.prescription_id;

COMMIT;
