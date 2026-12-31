-- Когда Orbit действительно знал состояние объекта: полоса сбоев за 14 дней не должна показывать день без данных зелёным.
CREATE TABLE observed (
  object TEXT NOT NULL,
  since  TEXT NOT NULL,
  until  TEXT NOT NULL,
  PRIMARY KEY (object, since)
);
