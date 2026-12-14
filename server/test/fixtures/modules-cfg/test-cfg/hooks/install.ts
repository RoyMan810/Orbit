// Фикстура: install выдаёт секрет для .env
console.log(JSON.stringify({ status: 'ok', secrets: { ENV_SECRET: 'env-value' } }));
