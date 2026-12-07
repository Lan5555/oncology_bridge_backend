// Applies to marketplace order queries aliased as "o". Unpaid reservations do not consume prescription units.
export const PRESCRIPTION_UNITS_USED =
  "((o.reservation_state='CONSUMED' AND o.payment_status IN ('PAID','REFUNDED','PARTIALLY_REFUNDED')) OR o.payment_status='PAID_REVIEW')";
