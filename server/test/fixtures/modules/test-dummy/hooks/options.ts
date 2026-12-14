// Заглушка хука options (CR-18): допустимые значения поля config_schema.
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
JSON.parse(input);
console.log(JSON.stringify({ status: 'ok', options: { region: ['eu', 'us'] } }));
