// Фикстура: хук checks верной формы
console.log(JSON.stringify({ status: 'ok', checks: { probe_targets: [{ link: 'l1', subscription_url: 'https://s/x', entry_address: '203.0.113.1', expected_exit_ip: '203.0.113.2' }], signals: [{ id: 'c3.l1', object: 'link:l1', title: 'C3', ok: true, message: 'ok' }] } }));
