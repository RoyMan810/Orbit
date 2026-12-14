// Фикстура хука install: выдаёт значение секрета роли.
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const { hook } = JSON.parse(input) as { hook: string };
console.log(JSON.stringify({ status: 'ok', message: hook, secrets: { APP_SECRET: 'generated-secret', UNDECLARED: 'x' } }));
