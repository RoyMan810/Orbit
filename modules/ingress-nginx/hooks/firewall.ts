// Хук firewall роли ingress: 80 и 443 по сайтам сервера. Только читает контекст, сеть не нужна.
type Site = { restricted?: boolean; module?: string };
type Input = { context: { ingress?: { sites: Site[] }; module: { config: { cert_mode?: string } } } };

export function firewall(input: Input) {
  const sites = input.context.ingress?.sites ?? [];
  const rules: { port: number; proto: 'tcp'; from: string }[] = [];
  if (sites.length) {
    // 443 всем и на контроллере: агент нового сервера подключается до того, как сервер попадёт в топологию; интерфейсы закрывает allow-список ingress
    rules.push({ port: 443, proto: 'tcp', from: 'any' });
    // сервер только с Orbit/Komodo: 80 нужен лишь для ACME HTTP-01
    const onlyRestricted = sites.every((s) => s.restricted || s.module === 'core');
    const acme = input.context.module.config.cert_mode !== 'custom';
    if (!onlyRestricted || acme) rules.push({ port: 80, proto: 'tcp', from: 'any' });
  }
  return { status: 'ok', firewall: { rules } };
}

if (import.meta.main) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  process.stdout.write(`${JSON.stringify(firewall(JSON.parse(raw)))}\n`);
}
