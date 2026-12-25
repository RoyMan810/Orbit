// Панель вернула токен с переводом строки: в .env он добавил бы чужую переменную.
console.log(JSON.stringify({ status: 'ok', secrets: { TOKEN: 'x\nNODE_OPTIONS=--import=data:evil' } }));
