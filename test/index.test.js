// Startet das echte index.js in einem eigenen Prozess und Temp-Verzeichnis.
// WhatsApp, DB und HTTP sind ersetzt (siehe helpers/fake-runtime.js), die echte Session bleibt unberührt.
const test = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const INDEX = path.join(__dirname, '..', 'index.js');
const PRELOAD = path.join(__dirname, 'helpers', 'fake-runtime.js');
const PM2_KILL_TIMEOUT_MS = 1600;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const closeWith = (statusCode) => ({
  connection: 'close',
  lastDisconnect: { error: { output: { statusCode }, message: `Code ${statusCode}` } },
});

async function startBot(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'supportbot-test-'));
  const events = [];
  let output = '';
  const child = fork(INDEX, [], {
    cwd,
    execArgv: ['--require', PRELOAD],
    silent: true,
    env: { ...process.env, ALERT_NTFY_TOPIC: 'test-alarm' },
  });
  child.on('message', (message) => events.push(message));
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  const waitFor = async (predicate, label, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await sleep(20);
    }
    assert.fail(`Timeout beim Warten auf: ${label}\nEvents: ${JSON.stringify(events)}\nAusgabe:\n${output}`);
  };
  const socketCount = () => events.filter((event) => event.type === 'socket-created').length;
  const has = (type) => events.some((event) => event.type === type);

  await waitFor(() => socketCount() === 1, 'erster Socket');

  return {
    authDir: path.join(cwd, 'auth_info', 'Support'),
    child,
    events,
    exited,
    has,
    socketCount,
    waitFor,
    output: () => output,
    emit: (event, payload) => child.send({ event, payload }),
  };
}

function groupMessage(key, text) {
  return {
    type: 'notify',
    messages: [{ key: { remoteJid: '1234@g.us', ...key }, message: { conversation: text } }],
  };
}

test('Logger hat ein level, sonst bricht Baileys ab 7.1 beim Entschlüsseln ab', async (t) => {
  const bot = await startBot(t);
  await bot.waitFor(() => bot.has('socket-created'), 'Socket');
  const created = bot.events.find((event) => event.type === 'socket-created');
  assert.equal(created.logLevel, 'silent');
  assert.equal(created.childLogLevel, 'silent');
});

test('440 Connection Replaced: Session bleibt erhalten, kein Logout, kein sofortiger Reconnect', async (t) => {
  const bot = await startBot(t);
  fs.writeFileSync(path.join(bot.authDir, 'creds.json'), 'gueltig');

  bot.emit('connection.update', closeWith(440));
  await bot.waitFor(() => bot.output().includes('Eine andere Instanz nutzt Session'), 'Warnung im Log');
  await sleep(2500); // Länger als der schnellste normale Reconnect

  assert.equal(fs.readFileSync(path.join(bot.authDir, 'creds.json'), 'utf8'), 'gueltig');
  assert.equal(bot.has('logout'), false);
  assert.equal(bot.socketCount(), 1, 'kein sofortiger Reconnect');
});

test('401 Logged Out: Session wird gelöscht und ein neuer QR-Vorgang startet', async (t) => {
  const bot = await startBot(t);
  fs.writeFileSync(path.join(bot.authDir, 'creds.json'), 'ungueltig');

  bot.emit('connection.update', closeWith(401));
  await bot.waitFor(() => bot.socketCount() === 2, 'neuer Socket');

  assert.equal(fs.existsSync(path.join(bot.authDir, 'creds.json')), false);
  assert.equal(bot.has('logout'), false);
  await bot.waitFor(() => bot.has('http-post'), 'Ausfall-Alarm');
  const { body } = bot.events.find((event) => event.type === 'http-post');
  assert.equal(body.topic, 'test-alarm');
  assert.match(body.message, /abgemeldet/);
});

test('Profilname wird gesetzt, normaler Start löst keinen Alarm aus', async (t) => {
  const bot = await startBot(t);
  bot.emit('connection.update', { connection: 'open' });
  await bot.waitFor(() => bot.has('profile-name'), 'Profilname');
  assert.equal(bot.has('http-post'), false, 'kein Alarm bei normalem Start');
});

for (const code of [408, 428, 500, 503, 515]) {
  test(`${code}: Session bleibt erhalten und der Bot verbindet neu`, async (t) => {
    const bot = await startBot(t);
    fs.writeFileSync(path.join(bot.authDir, 'creds.json'), 'gueltig');

    bot.emit('connection.update', closeWith(code));
    await bot.waitFor(() => bot.socketCount() === 2, 'neuer Socket');

    assert.equal(fs.readFileSync(path.join(bot.authDir, 'creds.json'), 'utf8'), 'gueltig');
    assert.equal(bot.has('logout'), false);
  });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`${signal}: Beendet vor dem SIGKILL von PM2, wartet auf das Speichern, meldet das Gerät nicht ab`, async (t) => {
    const bot = await startBot(t);
    bot.emit('connection.update', { connection: 'open' });
    await bot.waitFor(() => bot.output().includes('Bot ist online'), 'Bot online');

    bot.emit('creds.update', {});
    await sleep(50); // Das Speichern (300 ms) läuft jetzt

    const signalledAt = Date.now();
    bot.child.kill(signal);
    const { code } = await Promise.race([
      bot.exited,
      sleep(3000).then(() => assert.fail(`Prozess reagiert nicht auf ${signal}`)),
    ]);
    const duration = Date.now() - signalledAt;

    assert.equal(code, 0);
    assert.ok(duration < PM2_KILL_TIMEOUT_MS, `Beenden dauerte ${duration} ms`);
    assert.ok(bot.has('creds-saved'), 'Credentials wurden fertig gespeichert');
    assert.equal(fs.readFileSync(path.join(bot.authDir, 'creds.json'), 'utf8'), 'saved');
    assert.ok(bot.has('end'), 'Verbindung wurde getrennt');
    assert.equal(bot.has('logout'), false);
    assert.equal(bot.socketCount(), 1, 'kein Reconnect beim Beenden');
  });
}

const replies = (bot) => bot.events.filter((event) => event.type === 'send');

test('Befehl von Teammitglied, das WhatsApp per LID adressiert', async (t) => {
  const bot = await startBot(t);
  bot.emit('messages.upsert', groupMessage({ participant: '111:4@lid', participantAlt: '4917100@s.whatsapp.net' }, '-test'));
  await bot.waitFor(() => replies(bot).length === 1, 'Antwort');
  assert.equal(replies(bot)[0].content.text, 'hallo');
});

test('Befehl von Teammitglied, das WhatsApp per Telefonnummer adressiert', async (t) => {
  const bot = await startBot(t);
  bot.emit('messages.upsert', groupMessage({ participant: '4917100@s.whatsapp.net' }, '-test'));
  await bot.waitFor(() => replies(bot).length === 1, 'Antwort');
});

test('Befehl von Teammitglied ohne LID in der Tabelle', async (t) => {
  const bot = await startBot(t);
  bot.emit('messages.upsert', groupMessage({ participant: '4917200@s.whatsapp.net' }, '-test'));
  await bot.waitFor(() => replies(bot).length === 1, 'Antwort');
});

test('Befehl von Fremden wird ignoriert', async (t) => {
  const bot = await startBot(t);
  bot.emit('messages.upsert', groupMessage({ participant: '999@lid', participantAlt: '4999@s.whatsapp.net' }, '-test'));
  await bot.waitFor(() => bot.output().includes('nicht im Team'), 'Abweisung im Log');
  await sleep(100);
  assert.equal(replies(bot).length, 0);
});

test('logWarn gibt die Fehlerdetails aus dem zweiten Argument aus', async (t) => {
  const bot = await startBot(t);
  // Die Reaktion schlägt in der Attrappe fehl, die Text-Bestätigung danach muss trotzdem rausgehen.
  bot.emit('messages.upsert', groupMessage({ participant: '111@lid' }, '-support reply Hallo'));
  await bot.waitFor(() => replies(bot).length === 2, 'Weiterleitung und Bestätigung');
  assert.match(bot.output(), /React-Emoji konnte nicht gesetzt werden.*Reaktion fehlgeschlagen \(Test\)/);
});

