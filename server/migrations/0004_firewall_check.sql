-- Последний результат проверки портов снаружи по серверу (json: CheckSummary), ТЗ 11.
CREATE TABLE firewall_check (
  server TEXT PRIMARY KEY,
  body   TEXT NOT NULL
);
