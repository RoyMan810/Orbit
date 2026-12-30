// Хук firewall роли ingress: правила общие для всех ingress.
import { ingressFirewall } from '../../../server/src/hooks/ingress-firewall.ts';

if (import.meta.main) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  process.stdout.write(`${JSON.stringify(ingressFirewall(JSON.parse(raw)))}\n`);
}
