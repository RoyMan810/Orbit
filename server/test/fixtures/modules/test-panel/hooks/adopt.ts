// Фикстура: adopt требует токен, выданный администратором
let raw = '';
for await (const c of process.stdin) raw += c;
const { secrets } = JSON.parse(raw) as { secrets: Record<string, string> };
console.log(JSON.stringify(secrets.APP_SECRET ? { status: 'ok', message: 'токен принят' } : { status: 'fail', message: 'нет токена' }));
