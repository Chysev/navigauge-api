// End-to-end check against a running server started with DEV_LOGIN=1 (never in production).
// Usage: API_URL=http://localhost:3000 npm test
const API = process.env.API_URL ?? 'http://localhost:3000';
const assert = (c, m) => { if (!c) throw new Error('FAIL: ' + m); console.log('ok -', m); };
const call = async (method, path, token, body) => {
  const res = await fetch(API + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const RUN = process.hrtime.bigint().toString(36).slice(-5);
const login = async (name) => (await call('POST', '/auth/dev', null, { name: name + RUN })).json;
const socket = (token) => new Promise((resolve, reject) => {
  const ws = new WebSocket(API.replace('http', 'ws') + '/ws');
  const msgs = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); msgs.push(m); };
  ws.onopen = () => { ws.send(JSON.stringify({ type: 'auth', token })); resolve({ ws, msgs }); };
  ws.onerror = reject;
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const tel = (lat, speed) => ({ lat, lon: 121.02, accuracyM: 5, speedKmh: speed, headingDeg: 90, fuelL: 4.2, tankL: 8.1, rangeKm: 160, kmPerLNow: 38, avgKmPerL: 39.5, styleRatio: 1.1, tripKm: 12.3, bike: 'Honda PCX 160', passenger: false, topBox: true, lowFuel: false, route: null });

const a = await login('Alice'); const b = await login('Bob');
assert(a.token && b.token, 'dev login gives tokens');
assert((await call('GET', '/me', 'bad')).status === 401, 'bad token rejected');
assert((await call('GET', '/rides/current', a.token)).json.ride === null, 'no ride at first');
const created = (await call('POST', '/rides', a.token, { name: 'Sunday ride', destination: { name: 'Tagaytay', lat: 14.1, lon: 120.96 } })).json.ride;
assert(created.code.length === 6 && created.hostId === a.user.id, `ride created with code ${created.code}`);
assert((await call('POST', '/rides/join', b.token, { code: 'ZZZZZZ' })).status === 404, 'wrong code 404');
const joined = (await call('POST', '/rides/join', b.token, { code: created.code.toLowerCase() })).json.ride;
assert(joined.members.length === 2, 'bob joined (lowercase code ok)');

const sa = await socket(a.token); await wait(300);
const sb = await socket(b.token); await wait(300);
assert(sa.msgs[0]?.type === 'snapshot' && sa.msgs[0].ride.id === created.id, 'alice gets snapshot');
assert(sa.msgs.some((m) => m.type === 'presence' && m.userId === b.user.id && m.online), 'alice sees bob online');
sb.ws.send(JSON.stringify({ type: 'telemetry', t: tel(14.55, 42) })); await wait(300);
const t = sa.msgs.find((m) => m.type === 'telemetry');
assert(t && t.userId === b.user.id && t.t.speedKmh === 42 && t.t.bike === 'Honda PCX 160', 'alice receives bob telemetry');
sb.ws.send(JSON.stringify({ type: 'telemetry', t: { ...tel(14.55, 42), speedKmh: 9999 } })); await wait(300);
assert(sb.msgs.some((m) => m.type === 'error'), 'invalid telemetry rejected');
sa.ws.send(JSON.stringify({ type: 'signal', kind: 'need_fuel' })); await wait(400);
assert(sb.msgs.some((m) => m.type === 'signal' && m.signal.kind === 'need_fuel' && m.signal.userId === a.user.id), 'bob receives signal');
const sc = await socket(b.token); await wait(300);
assert(Object.keys(sc.msgs[0].live).includes(b.user.id) && sc.msgs[0].signals.length === 1, 'reconnect snapshot has live readings and signals');
sc.ws.close();
assert((await call('POST', `/rides/${created.id}/end`, b.token)).status === 403, 'only host can end');
await call('POST', `/rides/${created.id}/leave`, a.token); await wait(300);
const afterLeave = (await call('GET', '/rides/current', b.token)).json.ride;
assert(afterLeave && afterLeave.hostId === b.user.id && afterLeave.members.length === 1, 'host left: bob becomes leader');
assert(sb.msgs.some((m) => m.type === 'ride' && m.ride.hostId === b.user.id), 'bob told about new leader');
assert((await call('POST', `/rides/${created.id}/end`, b.token)).status === 200, 'new leader ends ride'); await wait(300);
assert(sb.msgs.some((m) => m.type === 'ended'), 'bob told ride ended');
assert((await call('GET', '/rides/current', b.token)).json.ride === null, 'no current ride after end');
const c = await login('Carol');
assert((await call('DELETE', '/me', c.token)).status === 200 && (await call('GET', '/me', c.token)).status === 401, 'account deletion');
console.log('API checks passed');
process.exit(0);
