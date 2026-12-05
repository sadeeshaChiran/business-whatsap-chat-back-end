-- Webhook "order.updated" / "booking.updated": an order edited without a status change (items, address, total …)
-- is sent to the shop too. sent_updated_at = the updated_at of the order the shop has now.
ALTER TABLE open_api_sent ADD COLUMN IF NOT EXISTS sent_updated_at TIMESTAMP NULL;
UPDATE open_api_sent s SET sent_updated_at = o.updated_at::timestamp FROM bot_order o
 WHERE s.kind = 'order' AND s.ref_id = o.id AND s.sent_updated_at IS NULL AND s.sent_status IS NOT NULL;
UPDATE open_api_sent s SET sent_updated_at = b.updated_at::timestamp FROM bot_booking b
 WHERE s.kind = 'booking' AND s.ref_id = b.id AND s.sent_updated_at IS NULL AND s.sent_status IS NOT NULL;
