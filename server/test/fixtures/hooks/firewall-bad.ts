// Фикстура: хук firewall с правилом неверной формы (порт 0)
console.log(JSON.stringify({ status: 'ok', firewall: { rules: [{ port: 0, proto: 'tcp', from: 'any' }] } }));
