// Фикстура runner: печатает имена переменных окружения хука.
console.log(JSON.stringify({ status: 'ok', message: Object.keys(process.env).join(',') }));
