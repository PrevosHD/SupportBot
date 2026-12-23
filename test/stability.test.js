const test = require('node:test');
const assert = require('node:assert/strict');
const { createVersionResolver } = require('../wa-version');
const { createGroupCache } = require('../group-cache');
const { createOutageAlert } = require('../outage-alert');
const { redactSessionDumps } = require('../quiet-libsignal');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const noop = () => {};
const latest = (revision) => ({ version: [2, 3000, revision], isLatest: true });

test('Version: hängende Quelle blockiert nicht, die nächste wird genutzt', async () => {
  const resolver = createVersionResolver({
    sources: [() => new Promise(noop), async () => latest(7)], warn: noop, timeoutMs: 20,
  });
  assert.deepEqual(await resolver.get(), [2, 3000, 7]);
});

test('Version: Ergebnis wird wiederverwendet, nach invalidate() neu abgefragt', async () => {
  let calls = 0;
  const resolver = createVersionResolver({ sources: [async () => latest(++calls)], warn: noop });
  await resolver.get();
  assert.deepEqual(await resolver.get(), [2, 3000, 1]);
  resolver.invalidate();
  assert.deepEqual(await resolver.get(), [2, 3000, 2]);
});

test('Version: fallen alle Quellen aus, gilt die letzte bekannte, sonst undefined', async () => {
  let ok = false;
  const resolver = createVersionResolver({
    sources: [async () => { if (!ok) throw new Error('offline'); return latest(5); }], warn: noop,
  });
  assert.equal(await resolver.get(), undefined);
  ok = true;
  await resolver.get();
  ok = false;
  resolver.invalidate();
  assert.deepEqual(await resolver.get(), [2, 3000, 5]);
});

test('Gruppen-Cache: eine Abfrage für mehrere Nachrichten, neu nach Änderung', async () => {
  let calls = 0;
  const cache = createGroupCache(async (id) => ({ id, call: ++calls }));
  await Promise.all([cache.get('a@g.us'), cache.get('a@g.us')]);
  await cache.get('a@g.us');
  assert.equal(calls, 1);
  cache.invalidate('a@g.us');
  assert.equal((await cache.get('a@g.us')).call, 2);
});

test('Gruppen-Cache: Änderung während der Abfrage hinterlässt keinen veralteten Eintrag', async () => {
  let calls = 0;
  const cache = createGroupCache(async () => { const call = ++calls; await sleep(20); return { call }; });
  const first = cache.get('a@g.us');
  cache.invalidate('a@g.us');
  await first;
  assert.equal((await cache.get('a@g.us')).call, 2);
});

test('Gruppen-Cache: Fehler wird nicht gemerkt', async () => {
  let fail = true;
  const cache = createGroupCache(async () => { if (fail) throw new Error('x'); return { ok: true }; });
  assert.equal(await cache.get('a@g.us'), undefined);
  fail = false;
  assert.deepEqual(await cache.get('a@g.us'), { ok: true });
});

test('Alarm: kurzer Abbruch bleibt still, langer Ausfall wird genau einmal gemeldet', async () => {
  const sent = [];
  const alarm = createOutageAlert({ send: async (text) => sent.push(text), warn: noop, delayMs: 60 });
  alarm.down('428');
  alarm.up();
  await sleep(90);
  assert.equal(sent.length, 0);

  alarm.down('408');
  await sleep(40);
  alarm.down('408'); // verlängert die Frist nicht
  await sleep(40);
  assert.equal(sent.length, 1);
  alarm.down('408');
  alarm.loggedOut();
  await sleep(90);
  assert.equal(sent.length, 1);
  alarm.up();
  assert.equal(sent.length, 2);
  assert.match(sent[1], /wieder online/);
});

test('Alarm: Abmeldung wird sofort gemeldet, Sendefehler stört nicht', async () => {
  const warnings = [];
  const alarm = createOutageAlert({
    send: async () => { throw new Error('ntfy weg'); }, warn: (...args) => warnings.push(args),
  });
  alarm.loggedOut();
  await sleep(5);
  assert.equal(warnings.length, 1);
});

test('Log: Session-Objekte mit Schlüsseln landen nicht im Log, andere Meldungen bleiben', () => {
  const lines = [];
  const write = (...args) => lines.push(args);
  const target = { log: write, info: write, warn: write, error: write };
  redactSessionDumps(target);
  target.info('Closing session:', { privKey: 'geheim' });
  target.warn('Andere Meldung', { a: 1 });
  assert.equal(JSON.stringify(lines).includes('geheim'), false);
  assert.deepEqual(lines[1], ['Andere Meldung', { a: 1 }]);
});
