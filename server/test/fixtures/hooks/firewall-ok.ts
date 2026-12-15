// Фикстура: хук firewall с верной формой (порт и диапазон)
console.log(JSON.stringify({ status: 'ok', firewall: { rules: [{ port: 80, proto: 'tcp', from: 'any' }, { port: [10000, 10100], proto: 'udp', from: 'role:panel' }] } }));
