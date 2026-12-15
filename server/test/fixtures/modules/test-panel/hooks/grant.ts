// Фикстура хука grant (CR-22): возвращает значение, по которому видно, что вход дошёл; message содержит его же (проверка маскирования).
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const { grant } = JSON.parse(input) as { grant: { consumer: { module: string }; scopes: string[] } };
const secret = `tok-${grant.consumer.module}-${grant.scopes.join('+')}`;
console.log(JSON.stringify({ status: 'ok', message: `выдан ${secret}`, secret }));
