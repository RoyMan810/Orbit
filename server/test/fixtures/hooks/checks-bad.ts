// Фикстура: хук checks с id сигнала вне алфавита [a-z0-9.-]
console.log(JSON.stringify({ status: 'ok', checks: { signals: [{ id: 'C3_l1', object: 'link:l1', title: 'C3', ok: true, message: 'ok' }] } }));
