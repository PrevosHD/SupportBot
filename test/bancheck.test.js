const test = require('node:test');
const assert = require('node:assert/strict');
const { createBancheck, classifyResponse, parseRetryAfter, buildNtfyPayload, VERDICT, API_URL, SUPPORT_GROUP } = require('../bancheck');

const TOKEN = 'GEHEIMES-APPEAL-TOKEN';

// Struktur einer echten Antwort vom 04.11.2026, Nummer und Token ersetzt.
const REAL_BANNED_RESPONSE = {
  sock: {
    banned: true,
    violation_type: '21',
    reason: 'Unbekannter Code',
    perma_ban: false,
    mod_ban: false,
    login: '4917100',
    in_app_ban_appeal: 1,
    appeal_token: TOKEN,
    ban_time_iso: '2026-11-04T13:37:11+00:00',
    appeal_status: 'IN_REVIEW',
  },
  reason: 'blocked',
  status: 'fail',
  login: '4917100',
  violation_type: '21',
  time: { waits: { retry_after: 300 } },
  code: { reason: 'temporarily_unavailable', retry_after: 300, status: 'fail' },
  exist: { appeal_token: TOKEN, reason: 'blocked', status: 'fail', violation_type: '21' },
  classification: {
    account_banned: true,
    client_login_blocked: false,
    exist_reason: 'blocked',
    code_reason: 'temporarily_unavailable',
  },
  code_method: 'flash',
  ban_appeal: { status: 'IN_REVIEW', ban_time_iso: '2026-11-04T13:37:11+00:00' },
};

const notBannedResponse = (overrides = {}) => ({
  sock: { banned: false, reason: '', perma_ban: false, mod_ban: false },
  reason: 'incorrect',
  status: 'fail',
  exist: { reason: 'incorrect', status: 'fail' },
  classification: {
    account_banned: false,
    client_login_blocked: false,
    exist_reason: 'incorrect',
    code_reason: null,
  },
  ...overrides,
});

test('echte Antwort einer gebannten Nummer: gebannt, Code und Einspruch werden gelesen', () => {
  const result = classifyResponse(REAL_BANNED_RESPONSE);
  assert.equal(result.verdict, VERDICT.BANNED);
  assert.equal(result.banCode, '21');
  assert.equal(result.reason, 'Unbekannter Code');
  assert.equal(result.appealStatus, 'IN_REVIEW');
});

const CLASSIFICATION_CASES = [
  ['nicht gebannt laut classification und exist', notBannedResponse(), VERDICT.NOT_BANNED],
  ['Rate-Limit nur beim Code-Schritt ändert nichts am Ergebnis von exist',
    notBannedResponse({ code: { reason: 'temporarily_unavailable', retry_after: 300 } }), VERDICT.NOT_BANNED],
  ['exist meldet Rate-Limit, sock.banned ist trotzdem false: kein Entbannt',
    { sock: { banned: false, reason: '' }, exist: { reason: 'temporarily_unavailable' } }, VERDICT.RATE_LIMITED],
  ['classification meldet Rate-Limit',
    { sock: { banned: false }, classification: { account_banned: false, exist_reason: 'temporarily_unavailable' } }, VERDICT.RATE_LIMITED],
  ['Klartext-Grund aus dem Log: Number check failed: temporarily_unavailable',
    { reason: 'Number check failed: temporarily_unavailable', status: 'fail' }, VERDICT.RATE_LIMITED],
  ['nur der Code-Schritt liefert ein Ergebnis, und das ist ein Rate-Limit',
    { sock: { banned: false }, code: { reason: 'temporarily_unavailable' }, classification: { account_banned: false } }, VERDICT.RATE_LIMITED],
  ['Login gesperrt, aber kein Account-Ban',
    notBannedResponse({ classification: { account_banned: false, client_login_blocked: true, exist_reason: 'incorrect' } }), VERDICT.CLIENT_BLOCKED],
  ['Code-Schritt blocked, exist incorrect: kein Entbannt',
    notBannedResponse({ code: { reason: 'blocked' } }), VERDICT.CLIENT_BLOCKED],
  ['Error-Fallback mit banned: true ist ein API-Fehler, kein Ban',
    { sock: { banned: true, is_error_fallback: true, reason: 'Error during check', violation_type: 'error_fallback' } }, VERDICT.API_ERROR],
  ['Error-Fallback mit banned: false ist kein Entbannt',
    { sock: { banned: false, is_error_fallback: true } }, VERDICT.API_ERROR],
  ['old_version aus dem Log', { sock: { banned: false, reason: 'old_version' } }, VERDICT.CLIENT_OUTDATED],
  ['Klartext-Grund aus dem Log: Number check failed: incorrect',
    { reason: 'Number check failed: incorrect', status: 'fail' }, VERDICT.NOT_BANNED],
  ['status ok ohne Grund', { status: 'ok', sock: { banned: false } }, VERDICT.NOT_BANNED],
  ['altes Format: sock.banned false ohne Grund', { sock: { banned: false, reason: '' } }, VERDICT.NOT_BANNED],
  ['altes Format: sock.banned true', { sock: { banned: true, reason: 'Unauthorized media', violation_type: '15' } }, VERDICT.BANNED],
  ['flaches Format: banned true', { banned: true, reason: 'Real/Fake currency', violation_type: '14' }, VERDICT.BANNED],
  ['neuer, unbekannter Grund von exist: nie Entbannt',
    { sock: { banned: false }, exist: { reason: 'brand_new_reason' }, classification: { account_banned: false, exist_reason: 'brand_new_reason' } }, VERDICT.UNKNOWN],
  ['status ok mit unbekanntem Grund: nie Entbannt', { status: 'ok', reason: 'brand_new_reason' }, VERDICT.UNKNOWN],
  ['classification false, aber kein Beleg von exist: nie Entbannt',
    { sock: { banned: false }, classification: { account_banned: false, exist_reason: null } }, VERDICT.UNKNOWN],
  ['sich widersprechende Angaben: banned gewinnt',
    notBannedResponse({ sock: { banned: true } }), VERDICT.BANNED],
  ['leeres Objekt', {}, VERDICT.UNKNOWN],
  ['Text statt JSON', '<html>Bad gateway</html>', VERDICT.UNKNOWN],
  ['null', null, VERDICT.UNKNOWN],
  ['Array', [], VERDICT.UNKNOWN],
];

for (const [name, response, expected] of CLASSIFICATION_CASES) {
  test(`Auswertung: ${name}`, () => {
    assert.equal(classifyResponse(response).verdict, expected);
  });
}

test('parseRetryAfter versteht Sekunden und HTTP-Datum und ignoriert Unsinn', () => {
  const now = Date.parse('2026-11-04T12:00:00Z');
  assert.equal(parseRetryAfter(300, now), 300);
  assert.equal(parseRetryAfter('120', now), 120);
  assert.equal(parseRetryAfter('Wed, 04 Nov 2026 12:01:00 GMT', now), 60);
  assert.equal(parseRetryAfter(-5, now), 0);
  assert.equal(parseRetryAfter('quatsch', now), 0);
  assert.equal(parseRetryAfter(undefined, now), 0);
});

/** Baut einen Bancheck mit Attrappen. responses: je Nummer eine Antwort, eine Liste oder eine Funktion. */
function setup({ rows, responses = {}, send, deleteEntry, notify, sessions = {}, online = () => true, options = {} }) {
  const calls = { api: [], sent: [], deleted: [], logs: [], notified: [] };
  let currentRows = rows;
  const logger = (level) => (...args) => calls.logs.push({ level, text: args.join(' ') });

  const bancheck = createBancheck({
    db: {
      getBcheckNumbers: async () => currentRows,
      getSessionIdForNumber: async (number) => {
        const value = sessions[number];
        if (value instanceof Error) throw value;
        return value || null;
      },
      deleteBcheckEntry: deleteEntry || (async (number) => {
        calls.deleted.push(number);
        currentRows = currentRows.filter((row) => row.number !== number);
      }),
    },
    http: {
      get: async (url, config) => {
        const { number } = config.params;
        calls.api.push({ url, number, device: config.params.device });
        const entry = responses[number];
        const value = typeof entry === 'function' ? entry() : entry;
        if (value instanceof Error) throw value;
        return value && value.__http ? value : { status: 200, data: value, headers: {} };
      },
    },
    send: send || (async (jid, content) => { calls.sent.push({ jid, content }); }),
    isOnline: online,
    notify: notify === null ? undefined : notify || (async (...args) => { calls.notified.push(args); }),
    log: { info: logger('info'), success: logger('success'), warn: logger('warn'), error: logger('error') },
    options: { delayMs: 0, operationTimeoutMs: 200, requestTimeoutMs: 200, ...options },
  });
  return { bancheck, calls, setRows: (next) => { currentRows = next; } };
}

const http = (status, data, headers = {}) => ({ __http: true, status, data, headers });
const row = (number, who = `${number}@s.whatsapp.net`) => ({ number, who, time: new Date() });
const logText = (calls) => calls.logs.map((entry) => entry.text).join('\n');

test('gebannte Nummer: keine Nachricht, kein Löschen', async () => {
  const { bancheck, calls } = setup({ rows: [row('491')], responses: { 491: REAL_BANNED_RESPONSE } });
  await bancheck.run();
  assert.equal(calls.sent.length, 0);
  assert.equal(calls.deleted.length, 0);
});

test('API-Aufruf nutzt die eigene URL und genau eine Anfrage pro Nummer', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491'), row('492')],
    responses: { 491: REAL_BANNED_RESPONSE, 492: REAL_BANNED_RESPONSE },
  });
  await bancheck.run();
  assert.deepEqual(calls.api.map((call) => call.number), ['491', '492']);
  assert.ok(calls.api.every((call) => call.url === API_URL && call.device === 'android'));
});

test('entbannte Nummer: Nachricht unverändert in die Support-Gruppe, Eintrag gelöscht', async () => {
  const { bancheck, calls } = setup({ rows: [row('491')], responses: { 491: notBannedResponse() } });
  await bancheck.run();

  assert.equal(calls.sent.length, 1);
  assert.equal(calls.sent[0].jid, SUPPORT_GROUP);
  assert.deepEqual(calls.sent[0].content.mentions, ['491@s.whatsapp.net']);
  assert.equal(
    calls.sent[0].content.text,
    '── *「 Bancheck 」* ──\n\nDie Rufnummer *491* ist unbanned.\nPermaban: Nein\nMod Ban: Nein\n\n@491\n_/bancheck check_'
  );
  assert.deepEqual(calls.deleted, ['491']);
});

test('Erwähnung wandelt @c.us in @s.whatsapp.net um', async () => {
  const { bancheck, calls } = setup({ rows: [row('491', '4955@c.us')], responses: { 491: notBannedResponse() } });
  await bancheck.run();
  assert.deepEqual(calls.sent[0].content.mentions, ['4955@s.whatsapp.net']);
});

test('Löschen schlägt fehl: Beim nächsten Durchlauf keine zweite Nachricht und keine API-Anfrage', async () => {
  let deleteAttempts = 0;
  const deleted = [];
  const { bancheck, calls } = setup({
    rows: [row('491')],
    responses: { 491: notBannedResponse() },
    deleteEntry: async (number) => {
      deleteAttempts += 1;
      if (deleteAttempts === 1) throw new Error('DB weg');
      deleted.push(number);
    },
  });

  await bancheck.run();
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.api.length, 1);
  assert.deepEqual(deleted, []);

  await bancheck.run();
  assert.equal(calls.sent.length, 1, 'keine doppelte Nachricht');
  assert.equal(calls.api.length, 1, 'keine weitere API-Anfrage');
  assert.deepEqual(deleted, ['491']);
});

test('Senden schlägt fehl: Eintrag bleibt und wird beim nächsten Durchlauf erneut gemeldet', async () => {
  let attempts = 0;
  const sent = [];
  const { bancheck, calls } = setup({
    rows: [row('491')],
    responses: { 491: notBannedResponse() },
    send: async (jid, content) => {
      attempts += 1;
      if (attempts === 1) throw new Error('Socket weg');
      sent.push(content);
    },
  });

  await bancheck.run();
  assert.deepEqual(calls.deleted, []);

  await bancheck.run();
  assert.equal(sent.length, 1);
  assert.deepEqual(calls.deleted, ['491']);
});

test('hängendes Senden blockiert den Bancheck nicht dauerhaft', async () => {
  let attempts = 0;
  const { bancheck, calls } = setup({
    rows: [row('491')],
    responses: { 491: notBannedResponse() },
    options: { operationTimeoutMs: 20 },
    send: () => {
      attempts += 1;
      return attempts === 1 ? new Promise(() => {}) : Promise.resolve();
    },
  });

  await bancheck.run();
  assert.deepEqual(calls.deleted, []);
  await bancheck.run();
  assert.deepEqual(calls.deleted, ['491']);
});

test('überlappende Durchläufe: Der zweite wird übersprungen', async () => {
  const { bancheck, calls } = setup({ rows: [row('491')], responses: { 491: REAL_BANNED_RESPONSE } });
  await Promise.all([bancheck.run(), bancheck.run()]);
  assert.match(logText(calls), /läuft noch/);
  assert.equal(calls.api.length, 1);

  await bancheck.run();
  assert.equal(calls.api.length, 2, 'danach läuft der nächste Durchlauf wieder');
});

test('HTTP 429: Durchlauf bricht ab, Retry-After-Header sorgt für eine Pause', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491'), row('492')],
    responses: { 491: http(429, {}, { 'retry-after': '120' }), 492: REAL_BANNED_RESPONSE },
  });
  await bancheck.run();
  assert.deepEqual(calls.api.map((call) => call.number), ['491'], 'zweite Nummer nicht mehr angefragt');
  assert.match(logText(calls), /Rate-Limit bei Nummer 491, retry_after=120s/);

  await bancheck.run();
  assert.equal(calls.api.length, 1, 'während der Pause keine Anfrage');
  assert.match(logText(calls), /Rate-Limit-Pause/);
});

test('Rate-Limit im Body wird wie HTTP 429 behandelt und nennt retry_after aus code', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491'), row('492')],
    responses: {
      491: { sock: { banned: false }, exist: { reason: 'temporarily_unavailable' }, code: { retry_after: 300 } },
      492: REAL_BANNED_RESPONSE,
    },
  });
  await bancheck.run();
  assert.equal(calls.api.length, 1);
  assert.equal(calls.sent.length, 0);
  assert.equal(calls.deleted.length, 0);
  assert.match(logText(calls), /retry_after=300s/);
});

test('retry_after einer gebannten Nummer löst keine Pause aus', async () => {
  const { bancheck, calls } = setup({ rows: [row('491')], responses: { 491: REAL_BANNED_RESPONSE } });
  await bancheck.run();
  await bancheck.run();
  assert.equal(calls.api.length, 2);
});

test('überlange Retry-Zeit wird auf die Obergrenze gekürzt', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491')],
    responses: { 491: http(429, { retry_after: 999_999 }) },
    options: { maxCooldownMs: 0 },
  });
  await bancheck.run();
  await bancheck.run();
  assert.equal(calls.api.length, 2);
});

test('Nach einem Abbruch kommt die noch nicht geprüfte Nummer zuerst dran', async () => {
  let firstCall = true;
  const { bancheck, calls } = setup({
    rows: [row('491'), row('492')],
    responses: {
      491: () => {
        if (firstCall) { firstCall = false; return http(429, {}); }
        return REAL_BANNED_RESPONSE;
      },
      492: REAL_BANNED_RESPONSE,
    },
  });
  await bancheck.run();
  await bancheck.run();
  assert.deepEqual(calls.api.map((call) => call.number), ['491', '492', '491']);
});

for (const [name, failure] of [
  ['Netzwerkfehler', new Error('connect ECONNREFUSED')],
  ['HTTP 502', http(502, '<html>Bad Gateway</html>')],
  ['HTTP 404', http(404, '<pre>Cannot GET</pre>')],
  ['Error-Fallback', { sock: { banned: true, is_error_fallback: true } }],
]) {
  test(`${name}: keine Aktion, nach zwei Fehlern in Folge Abbruch ohne weitere Anfragen`, async () => {
    const { bancheck, calls } = setup({
      rows: [row('491'), row('492'), row('493')],
      responses: { 491: failure, 492: failure, 493: failure },
    });
    await bancheck.run();
    assert.equal(calls.api.length, 2);
    assert.equal(calls.sent.length, 0);
    assert.equal(calls.deleted.length, 0);
    assert.match(logText(calls), /2-mal in Folge/);
  });
}

test('Ein einzelner API-Fehler bricht den Durchlauf nicht ab', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491'), row('492'), row('493')],
    responses: { 491: http(502, ''), 492: REAL_BANNED_RESPONSE, 493: http(502, '') },
  });
  await bancheck.run();
  assert.equal(calls.api.length, 3);
});

test('HTTP 400 betrifft nur diese Nummer und zählt nicht als Ausfall', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491'), row('492'), row('493')],
    responses: { 491: http(400, { error: 'Bad number' }), 492: http(400, { error: 'Bad number' }), 493: REAL_BANNED_RESPONSE },
  });
  await bancheck.run();
  assert.equal(calls.api.length, 3);
  assert.equal(calls.sent.length, 0);
  assert.match(logText(calls), /HTTP 400: Bad number/);
});

test('old_version: Abbruch und Hinweis auf den API-Server', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491'), row('492')],
    responses: { 491: { sock: { banned: false, reason: 'old_version' } }, 492: REAL_BANNED_RESPONSE },
  });
  await bancheck.run();
  assert.equal(calls.api.length, 1);
  assert.equal(calls.sent.length, 0);
  assert.match(logText(calls), /old_version/);
});

test('Bot offline: keine API-Anfrage, keine Nachricht', async () => {
  const { bancheck, calls } = setup({ rows: [row('491')], responses: { 491: notBannedResponse() }, online: () => false });
  await bancheck.run();
  assert.equal(calls.api.length, 0);
  assert.equal(calls.sent.length, 0);
});

test('Verbindung bricht während der API-Anfrage ab: keine Nachricht, kein Löschen', async () => {
  let online = true;
  const { bancheck, calls } = setup({
    rows: [row('491')],
    responses: { 491: () => { online = false; return notBannedResponse(); } },
    online: () => online,
  });
  await bancheck.run();
  assert.equal(calls.sent.length, 0);
  assert.equal(calls.deleted.length, 0);
});

test('DB nicht erreichbar: Durchlauf endet sauber, der nächste läuft wieder', async () => {
  const { bancheck, calls, setRows } = setup({ rows: [], responses: { 491: REAL_BANNED_RESPONSE } });
  setRows(null);
  await bancheck.run();
  setRows([row('491')]);
  await bancheck.run();
  assert.equal(calls.api.length, 1);
});

test('Log: Unveränderter Status erscheint nur einmal, jede Änderung wieder', async () => {
  let response = REAL_BANNED_RESPONSE;
  const { bancheck, calls } = setup({ rows: [row('491')], responses: { 491: () => response } });

  await bancheck.run();
  await bancheck.run();
  const statusLines = () => calls.logs.filter((entry) => entry.text.includes('Nummer 491: gebannt'));
  assert.equal(statusLines().length, 1);

  response = { ...REAL_BANNED_RESPONSE, ban_appeal: { status: 'REJECTED' } };
  await bancheck.run();
  assert.equal(statusLines().length, 2);
  assert.match(statusLines()[1].text, /Einspruch: REJECTED/);
});

test('Log: Jeder Durchlauf endet mit einer Zusammenfassung', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491'), row('492')],
    responses: { 491: REAL_BANNED_RESPONSE, 492: { exist: { reason: 'brand_new_reason' } } },
  });
  await bancheck.run();
  assert.match(logText(calls), /Durchlauf fertig\. 2\/2 geprüft: 1 gebannt, 0 entbannt, 1 unklar/);
});

test('Log: Ban-Code ohne Bezeichnung der API wird einmalig gemeldet', async () => {
  const { bancheck, calls } = setup({ rows: [row('491'), row('492')], responses: { 491: REAL_BANNED_RESPONSE, 492: REAL_BANNED_RESPONSE } });
  await bancheck.run();
  const hints = calls.logs.filter((entry) => entry.level === 'warn' && entry.text.includes('kennt Ban-Code 21 nicht'));
  assert.equal(hints.length, 1);
});

test('Log: Unbekannte Codes werden mit den Rohwerten gemeldet', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491')],
    responses: { 491: { status: 'fail', exist: { reason: 'brand_new_reason' }, code: { reason: 'new_code_reason' } } },
  });
  await bancheck.run();
  const warning = calls.logs.find((entry) => entry.level === 'warn' && entry.text.includes('unklares Ergebnis'));
  assert.match(warning.text, /brand_new_reason/);
  assert.match(warning.text, /new_code_reason/);
});

test('Log: Das Appeal-Token landet nie im Log', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491'), row('492')],
    responses: { 491: REAL_BANNED_RESPONSE, 492: { ...REAL_BANNED_RESPONSE, classification: {}, sock: {}, exist: { reason: 'new', appeal_token: TOKEN } } },
  });
  await bancheck.run();
  assert.ok(!logText(calls).includes(TOKEN));
});

test('Entfernte Nummern werden vergessen, ein erneuter Eintrag wird wieder geloggt', async () => {
  const { bancheck, calls, setRows } = setup({ rows: [row('491')], responses: { 491: REAL_BANNED_RESPONSE } });
  await bancheck.run();
  setRows([]);
  await bancheck.run();
  setRows([row('491')]);
  await bancheck.run();
  assert.equal(calls.logs.filter((entry) => entry.text.includes('Nummer 491: gebannt')).length, 2);
});

test('ntfy: Format mit Session und Gerät', () => {
  const payload = buildNtfyPayload('topic-x', '491', { sessionId: 'Zombay_1', device: 'Pixel 7' });
  assert.deepEqual(payload, {
    topic: 'topic-x',
    title: 'Entbannt: 491 (Zombay_1)',
    message: 'Rufnummer 491 ist entbannt.\nSession: Zombay_1\nGerät (wa_old): Pixel 7',
    tags: ['white_check_mark'],
    priority: 4,
  });
});

test('ntfy: ohne Session und ohne Gerät nur die Rufnummer', () => {
  const payload = buildNtfyPayload('t', '491', { device: 'unknown' }, { test: true });
  assert.equal(payload.title, '[TEST] Entbannt: 491');
  assert.equal(payload.message, 'Rufnummer 491 ist entbannt.');
});

test('wa_old_device_name wird auch aus code und exist gelesen', () => {
  assert.equal(classifyResponse(notBannedResponse({ code: { wa_old_device_name: 'iPhone' } })).device, 'iPhone');
  assert.equal(classifyResponse(notBannedResponse()).device, 'unknown');
});

test('Session aus der DB steht in der Gruppennachricht und im ntfy', async () => {
  const { bancheck, calls } = setup({ rows: [row('491')], responses: { 491: notBannedResponse() }, sessions: { 491: 'Zombay_1' } });
  await bancheck.run();
  assert.match(calls.sent[0].content.text, /ist unbanned\.\nSession: Zombay_1\nPermaban/);
  assert.equal(calls.notified[0][1].sessionId, 'Zombay_1');
});

test('bekanntes Gerät steht in der Gruppennachricht', async () => {
  const { bancheck, calls } = setup({ rows: [row('491')], responses: { 491: notBannedResponse({ wa_old_device_name: 'iPhone' }) } });
  await bancheck.run();
  assert.match(calls.sent[0].content.text, /Mod Ban: Nein\nDevice: iPhone\n\n@491/);
});

test('Session-Abfrage scheitert: Meldung geht ohne Session raus', async () => {
  const { bancheck, calls } = setup({ rows: [row('491')], responses: { 491: notBannedResponse() }, sessions: { 491: new Error('DB weg') } });
  await bancheck.run();
  assert.equal(calls.sent.length, 1);
  assert.doesNotMatch(calls.sent[0].content.text, /Session/);
  assert.deepEqual(calls.deleted, ['491']);
});

test('ntfy: entbannte Nummer löst genau einen Push aus, gebannte keinen', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491', '4955@c.us'), row('492')],
    responses: { 491: notBannedResponse(), 492: REAL_BANNED_RESPONSE },
  });
  await bancheck.run();
  assert.equal(calls.notified.length, 1);
  assert.equal(calls.notified[0][0], '491');
});

test('ntfy schlägt fehl: Gruppennachricht und Löschen laufen trotzdem, nichts doppelt', async () => {
  const { bancheck, calls } = setup({
    rows: [row('491')],
    responses: { 491: notBannedResponse() },
    notify: async () => { throw new Error('ntfy down'); },
  });
  await bancheck.run();
  await bancheck.run();
  assert.equal(calls.sent.length, 1);
  assert.deepEqual(calls.deleted, ['491']);
  assert.match(logText(calls), /ntfy für Nummer 491 nicht gesendet/);
});

test('ohne ntfy (kein Topic) läuft der Bancheck wie bisher', async () => {
  const { bancheck, calls } = setup({ rows: [row('491')], responses: { 491: notBannedResponse() }, notify: null });
  await bancheck.run();
  assert.equal(calls.sent.length, 1);
  assert.deepEqual(calls.deleted, ['491']);
});
