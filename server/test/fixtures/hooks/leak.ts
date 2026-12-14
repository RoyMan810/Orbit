// Фикстура runner: выдаёт секрет и пишет его же в message.
console.log(JSON.stringify({ status: 'fail', message: 'сбой, токен tok-123456', secrets: { X: 'tok-123456' } }));
