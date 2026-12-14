// Заглушка хука options (CR-18): допустимые значения поля config_schema.
// server === 'degraded-srv': ответ degraded с сообщением (проверка маршрута).
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const { server } = JSON.parse(input) as { server?: string };
const degraded = server === 'degraded-srv';
console.log(JSON.stringify({ status: degraded ? 'degraded' : 'ok', ...(degraded ? { message: 'панель недоступна' } : {}), options: { region: ['eu', 'us'] } }));
