// Фикстура: options отдаёт id сервера из контекста (проверка запасного контекста)
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const { context } = JSON.parse(input) as { context: { server: { id: string } } | null };
console.log(JSON.stringify({ status: 'ok', options: { ctx_server: context ? [context.server.id] : [] } }));
