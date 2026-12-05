-- "Waiting" order status (between Pending and Confirmed: waiting for stock / payment / the customer's reply),
-- and who changed an order's status, with a note (a cancel needs a reason).
DO $$
DECLARE type_name TEXT;
BEGIN
  FOREACH type_name IN ARRAY ARRAY['bot_order_status_enum', 'bot_order_status_history_status_enum', 'bot_order_status_template_status_enum'] LOOP
    IF EXISTS (SELECT 1 FROM pg_type WHERE typname = type_name)
       AND NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = type_name AND e.enumlabel = 'Waiting') THEN
      EXECUTE format('ALTER TYPE %I ADD VALUE %L AFTER %L', type_name, 'Waiting', 'Pending');
    END IF;
  END LOOP;
END $$;
ALTER TABLE bot_order_status_history ADD COLUMN IF NOT EXISTS changed_by_user_id INTEGER NULL;
ALTER TABLE bot_order_status_history ADD COLUMN IF NOT EXISTS changed_by_name VARCHAR(120) NULL;
ALTER TABLE bot_order_status_history ADD COLUMN IF NOT EXISTS note TEXT NULL;
