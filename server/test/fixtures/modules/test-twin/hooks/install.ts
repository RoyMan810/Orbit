// Фикстура: каждая роль выдаёт своё значение общего секрета; Variable должна получить значение первой роли.
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const { role } = JSON.parse(input) as { role: string };
console.log(JSON.stringify({ status: 'ok', secrets: { SHARED: `from-${role}` } }));
