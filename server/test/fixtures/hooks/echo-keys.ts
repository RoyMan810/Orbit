// Фикстура runner: печатает ключи секретов и поля stdin, значения не печатает.
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const j = JSON.parse(input) as { secrets: Record<string, string>; hook: string };
console.log(JSON.stringify({ status: 'ok', message: Object.keys(j.secrets).join(','), options: { fields: Object.keys(j) } }));
