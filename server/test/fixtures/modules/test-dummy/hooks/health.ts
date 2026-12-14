// Заглушка хука health: читает JSON из stdin и печатает {"status":"ok"}.
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
if (input.trim()) JSON.parse(input);
console.log(JSON.stringify({ status: 'ok' }));
