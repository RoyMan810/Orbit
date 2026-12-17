// Фикстура CR-30: записывает полученные секреты рядом с собой (тест читает out.json и удаляет его).
import { readFileSync, writeFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8')) as { secrets: Record<string, string> };
writeFileSync(new URL('./out.json', import.meta.url), JSON.stringify(input.secrets));
process.stdout.write(JSON.stringify({ status: 'ok' }));
