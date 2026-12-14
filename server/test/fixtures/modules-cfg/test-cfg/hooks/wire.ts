// Фикстура: wire выпускает hook-секрет (как токен панели); значение зависит от того, был ли секрет на входе
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const { secrets } = JSON.parse(input) as { secrets: Record<string, string> };
console.log(JSON.stringify({ status: 'ok', secrets: { TOK: secrets.TOK ? 'second' : 'first' } }));
