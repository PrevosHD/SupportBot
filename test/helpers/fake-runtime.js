// Wird per --require vor index.js geladen und ersetzt alles, was nach außen geht:
// Baileys, Datenbank, HTTP. So läuft der echte index.js-Code, ohne WhatsApp oder die DB zu berühren.
const Module = require('module');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const report = (type, payload = {}) => process.send?.({ type, ...payload });
const CREDS_SAVE_MS = 300;
const sockets = [];

const baileys = {
  DisconnectReason: { loggedOut: 401, connectionReplaced: 440, connectionLost: 408, restartRequired: 515 },
  isJidGroup: (jid) => typeof jid === 'string' && jid.endsWith('@g.us'),
  fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
  fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 0], isLatest: true }),
  makeCacheableSignalKeyStore: (store) => store,
  useMultiFileAuthState: async (dir) => {
    fs.mkdirSync(dir, { recursive: true });
    return {
      state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } },
      saveCreds: async () => {
        await new Promise((resolve) => setTimeout(resolve, CREDS_SAVE_MS));
        fs.writeFileSync(path.join(dir, 'creds.json'), 'saved');
        report('creds-saved');
      },
    };
  },
  makeWASocket: ({ logger }) => {
    const ev = new EventEmitter();
    const sock = {
      ev,
      user: { id: '4910:1@s.whatsapp.net' },
      end: (error) => {
        report('end');
        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error } });
      },
      logout: async () => report('logout'),
      sendMessage: async (jid, content) => {
        if (content.react) throw new Error('Reaktion fehlgeschlagen (Test)');
        report('send', { jid, content });
        return { key: { id: 'fake' } };
      },
      groupMetadata: async (id) => ({ id, participants: [] }),
      updateProfileName: async (name) => report('profile-name', { name }),
    };
    sockets.push(sock);
    report('socket-created', { count: sockets.length, logLevel: logger.level, childLogLevel: logger.child().level });
    return sock;
  },
};

const database = {
  connectToDatabase: async () => {},
  getTeamData: async () => [
    { id: '4917100@s.whatsapp.net', lid: '111@lid' },
    { id: '4917200@s.whatsapp.net', lid: null },
  ],
  getBcheckNumbers: async () => [],
  deleteBcheckEntry: async () => {},
};

const replacements = {
  '@whiskeysockets/baileys': baileys,
  './mysql': database,
  './tools/sendData.js': { sendDataToServer: () => {} },
  axios: {
    get: async () => { throw new Error('Kein HTTP im Test'); },
    post: async (url, body) => { report('http-post', { url, body }); return { status: 200 }; },
  },
};

const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  return request in replacements ? replacements[request] : originalLoad.call(this, request, ...rest);
};

// Der Test steuert den aktuellen Socket über IPC.
process.on('message', ({ event, payload }) => {
  sockets[sockets.length - 1].ev.emit(event, payload);
});
