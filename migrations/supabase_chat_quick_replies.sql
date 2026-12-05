-- Quick replies for the chat box (like WhatsApp Business): type "/" + the shortcut, or pick from the ⚡ list.
CREATE TABLE IF NOT EXISTS chat_quick_reply (
  id SERIAL PRIMARY KEY,
  company_id INTEGER NOT NULL,
  shortcut VARCHAR(40) NOT NULL,
  text TEXT NOT NULL,
  created_by INTEGER NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_quick_reply_shortcut ON chat_quick_reply (company_id, lower(shortcut));
