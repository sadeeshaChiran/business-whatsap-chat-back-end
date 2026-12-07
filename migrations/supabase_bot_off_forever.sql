-- Bot off for good for one customer (Dec 2026): a normal switch-off can come back on by itself (no reply for some hours,
-- the hand-over note checked, an accepted chat with auto-on for new customers). Off for good never comes back on
-- until a person switches the bot on again for that customer. Also no follow-ups.
ALTER TABLE bot_channel_user ADD COLUMN IF NOT EXISTS bot_off_forever BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE bot_channel_user ADD COLUMN IF NOT EXISTS bot_off_forever_at TIMESTAMPTZ NULL;
ALTER TABLE bot_channel_user ADD COLUMN IF NOT EXISTS bot_off_forever_by BIGINT NULL;
