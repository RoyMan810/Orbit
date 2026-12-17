// Подмена Xray для тестов пробы: socks5 на порту из конфигурации; CONNECT всегда уходит на 127.0.0.1:FAKE_XRAY_TARGET_PORT.
// FAKE_XRAY_MODE: hang (не отвечает на CONNECT), exit (завершается с кодом 3), stubborn (игнорирует SIGTERM, как зависший Xray).
// FAKE_XRAY_PIDFILE: куда записать pid.
import { Buffer } from 'node:buffer';
import { readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import process from 'node:process';

const cfg = JSON.parse(readFileSync(process.argv[4], 'utf8'));
if (process.env.FAKE_XRAY_MODE === 'exit') process.exit(3);
if (process.env.FAKE_XRAY_MODE === 'stubborn') process.on('SIGTERM', () => {});
if (process.env.FAKE_XRAY_PIDFILE) writeFileSync(process.env.FAKE_XRAY_PIDFILE, String(process.pid));
const port = cfg.inbounds[0].port;
createServer((c) => {
  let stage = 0;
  c.on('data', () => {
    if (stage === 0) { stage = 1; c.write(Buffer.from([5, 0])); return; }
    if (stage === 1) {
      stage = 2;
      if (process.env.FAKE_XRAY_MODE === 'hang') return;
      const up = connect(Number(process.env.FAKE_XRAY_TARGET_PORT), '127.0.0.1', () => {
        c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        c.pipe(up);
        up.pipe(c);
      });
      up.on('error', () => c.destroy());
    }
  });
  c.on('error', () => {});
}).listen(port, '127.0.0.1');
