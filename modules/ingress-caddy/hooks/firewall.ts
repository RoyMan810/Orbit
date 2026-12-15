// Хук firewall роли ingress (ТЗ 11): 80 и 443 по сайтам сервера. Только читает контекст, сеть не нужна.
type Site = { restricted?: boolean };
type Input = { context: { ingress?: { sites: Site[] }; module: { config: { cert_mode?: string } } } };

export function firewall(input: Input) {
  const sites = input.context.ingress?.sites ?? [];
  const rules: { port: number; proto: 'tcp'; from: string }[] = [];
  if (sites.length) {
    // сервер только с Orbit/Komodo: 443 админу и агентам Komodo; 80 нужен лишь для ACME HTTP-01
    const onlyRestricted = sites.every((s) => s.restricted);
    const acme = input.context.module.config.cert_mode !== 'custom';
    if (!onlyRestricted) rules.push({ port: 443, proto: 'tcp', from: 'any' });
    else rules.push({ port: 443, proto: 'tcp', from: 'admin' }, { port: 443, proto: 'tcp', from: 'managed' });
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
