// Фикстура хука install: выдаёт значение секрета роли.
console.log(JSON.stringify({ status: 'ok', secrets: { DUMMY_TOKEN: 'dummy-token-value' } }));
