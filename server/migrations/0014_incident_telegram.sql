-- Последнее сообщение об открытии инцидента в Telegram: закрытие отправляется ответом на него (CR-39).
-- Ответ возможен только в том же чате и той же теме, поэтому хранятся и они.
ALTER TABLE incidents ADD COLUMN tg_message_id INTEGER;
ALTER TABLE incidents ADD COLUMN tg_chat_id TEXT;
ALTER TABLE incidents ADD COLUMN tg_topic_id INTEGER;
