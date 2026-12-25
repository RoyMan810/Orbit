// Фикстура хука grant (CR-22, CR-48): значение показывает, что вход дошёл (message повторяет его: проверка маскирования);
// перевыпуск различает действия и возвращает uuid, удаляет только перечисленные в grant.revoke.
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const { grant } = JSON.parse(input) as { grant: { consumer: { module: string }; scopes: string[]; revoke?: string[]; rotate?: { action: string; id: string } } };
const { rotate } = grant;
if (rotate?.action === 'revoke' || rotate?.action === 'discard') {
  console.log(JSON.stringify({ status: 'ok', message: `отозвано: ${grant.revoke?.length ?? 0}`, revoked: grant.revoke ?? [] }));
} else {
  const tail = rotate ? `-${rotate.id}` : '';
  const secret = `tok-${grant.consumer.module}-${grant.scopes.join('+')}${tail}`;
  const name = `orbit-${grant.consumer.module}${tail}`;
  console.log(JSON.stringify({ status: 'ok', message: `выдан ${secret}`, secret, token: { id: `u-${name}`, name }, revoked: grant.revoke ?? [] }));
}
