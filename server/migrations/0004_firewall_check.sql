-- Последний результат проверки портов снаружи по серверу (json: CheckSummary).
CREATE TABLE firewall_check (
  server TEXT PRIMARY KEY,
  body   TEXT NOT NULL
);
