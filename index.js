require('./quiet-libsignal').redactSessionDumps(); // vor Baileys laden

// const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, isJidGroup, isLidUser, jidNormalizedUser } = require('@whiskeysockets/baileys');
const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, isJidGroup, makeCacheableSignalKeyStore /*, isLidUser, jidNormalizedUser*/ } = require('@whiskeysockets/baileys'); //ADD: ungenutzte Exporte auskommentiert

const QRCode = require('qrcode');
const fs = require('fs');
const db = require('./mysql'); // Importiere das MySQL-Modul
const { sendDataToServer } = require('./tools/sendData.js');
const axios = require('axios');
const { createBancheck, NTFY_URL /*, buildNtfyPayload */ } = require('./bancheck');
const { getSenderIdentities, isTeamMember } = require('./team');
const { createVersionResolver } = require('./wa-version');
const { createGroupCache } = require('./group-cache');
const { createOutageAlert } = require('./outage-alert');

// Farbkonstanten für die Konsole
const RESET = "\x1b[0m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const MAGENTA = "\x1b[35m";

const PREFIX = '-'; // Befehls-Präfix
// Hilfsfunktionen für farbiges Logging
const logInfo = (message) => console.log(`${CYAN}[INFO] ${message}${RESET}`);
const logSuccess = (message) => console.log(`${GREEN}[SUCCESS] ${message}${RESET}`);
const logWarn = (message, detail) => console.log(`${YELLOW}[WARN] ${message}${RESET}`, detail || '');
const logError = (message, error) => console.error(`${RED}[ERROR] ${message}${RESET}`, error || '');
const logQr = (message) => console.log(`${MAGENTA}[QR] ${message}${RESET}`);
const logMessage = (direction, from, type, content) => console.log(`${GREEN}[MSG ${direction}]${RESET} Von: ${CYAN}${from}${RESET} Typ: ${YELLOW}${type}${RESET} Inhalt: ${content}`);

//! LID DEBUG
const DEBUG_JID = process.env.DEBUG_JID === '1';

const silentBaileysLogger = {
  level: 'silent', // Pflicht ab Baileys 7.1, sonst bricht die Verbindung beim Entschlüsseln ab
  debug: () => { },
  info: () => { },
  warn: () => { },
  error: () => { },
  fatal: () => { },
  trace: () => { },
  child: () => silentBaileysLogger,
}

// ADDED: Globales, sanftes Fehler-Handling für „nie crashen“
process.on('uncaughtException', (err) => {
  logError('Uncaught exception (weiterlaufen, kein Crash):', err);
});
process.on('unhandledRejection', (reason) => {
  logError('Unhandled promise rejection (weiterlaufen, kein Crash):', reason);
});

// Es gibt immer nur einen aktiven Socket. Er wird bei jedem Reconnect in startBot neu gesetzt.
let currentSock = null;
let botOnline = false;
let shuttingDown = false;

// ntfy bei Entbannung: aus — übernimmt eigenständige Bcheck-app (pm2 Bcheck-app).
// function readNtfyTopic() {
//   try {
//     return String(JSON.parse(fs.readFileSync(`${__dirname}/config.json`, 'utf8')).ntfyTopic || '').trim();
//   } catch {
//     return '';
//   }
// }
// const NTFY_TOPIC = readNtfyTopic();
// const sendNtfy = (payload) => axios.post(NTFY_URL, payload, { timeout: 15_000 });

const bancheck = createBancheck({
  db,
  http: axios,
  send: (jid, content) => currentSock.sendMessage(jid, content),
  isOnline: () => botOnline,
  log: { info: logInfo, success: logSuccess, warn: logWarn, error: logError },
  // notify: NTFY_TOPIC
  //   ? (number, result) => sendNtfy(buildNtfyPayload(NTFY_TOPIC, number, result))
  //   : undefined,
});

const waVersion = createVersionResolver({
  // Zuerst direkt von web.whatsapp.com. Die Baileys-GitHub-Version hinkt hinterher.
  sources: [() => fetchLatestWaWebVersion(), () => fetchLatestBaileysVersion()],
  warn: logWarn,
});

// Ausfall-Alarm per ntfy. Ohne alertNtfyTopic in config.json wird nichts gesendet.
function readAlertTopic() {
  try {
    return String(JSON.parse(fs.readFileSync(`${__dirname}/config.json`, 'utf8')).alertNtfyTopic || '').trim();
  } catch {
    return '';
  }
}
const ALERT_TOPIC = process.env.ALERT_NTFY_TOPIC || readAlertTopic();
const outageAlert = createOutageAlert({
  send: async (message) => {
    logWarn(`[ALARM] ${message}`);
    if (!ALERT_TOPIC) return;
    await axios.post(NTFY_URL, { topic: ALERT_TOPIC, title: 'Support-Bot', message, priority: 4 }, { timeout: 15_000 });
  },
  warn: logWarn,
});

const PROFILE_NAME = 'Support';
const VERSION_REJECTED = 405;

// Laufende Schreibvorgänge in auth_info: Beim Beenden wird auf sie gewartet.
const pendingAuthWrites = new Set();
function trackAuthWrite(promise) {
  pendingAuthWrites.add(promise);
  const untrack = () => pendingAuthWrites.delete(promise);
  promise.then(untrack, untrack);
  return promise;
}

// PM2 schickt SIGINT und nach 1600 ms SIGKILL, deshalb muss das Beenden vorher fertig sein.
const SHUTDOWN_DEADLINE_MS = 1200;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logWarn(`${signal} erhalten. Beende sauber...`);

  const forceExit = setTimeout(() => {
    logWarn('Beenden dauert zu lange, Prozess wird jetzt beendet.');
    process.exit(0);
  }, SHUTDOWN_DEADLINE_MS);

  try {
    bancheck.stop();
    outageAlert.stop();
    for (const sessionName of reconnectState.keys()) clearBackoff(sessionName);
    // end() trennt nur die Verbindung. logout() würde das Gerät bei WhatsApp abmelden.
    try { currentSock?.end(undefined); } catch { }
    while (pendingAuthWrites.size > 0) {
      await Promise.allSettled([...pendingAuthWrites]);
    }
  } finally {
    clearTimeout(forceExit);
    process.exit(0);
  }
}

// Nur im Terminal schützt die Rückfrage vor versehentlichem STRG+C. PM2 würde darauf nicht warten.
let sigintConfirmed = !require('tty').isatty(0);
process.on('SIGINT', () => {
  if (!sigintConfirmed) {
    sigintConfirmed = true;
    logWarn('SIGINT erhalten. Zum Beenden nochmal STRG+C drücken.');
    return;
  }
  shutdown('SIGINT');
});
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ADDED: Reconnect-Backoff pro Session
const reconnectState = new Map(); // sessionName -> { attempts, timer }
const BACKOFF_START_MS = 1500;     // 1.5s
const BACKOFF_MAX_MS = 60_000;     // 60s
const CONFLICT_RETRY_MS = 5 * 60_000; // Wartezeit, wenn eine andere Instanz die Verbindung übernommen hat

function getBackoffMs(sessionName) {
  const rs = reconnectState.get(sessionName) || { attempts: 0, timer: null };
  rs.attempts += 1;
  const jitter = Math.floor(Math.random() * 500);
  const ms = Math.min(BACKOFF_START_MS * Math.pow(2, rs.attempts - 1) + jitter, BACKOFF_MAX_MS);
  reconnectState.set(sessionName, rs);
  return ms;
}
function clearBackoff(sessionName) {
  const rs = reconnectState.get(sessionName);
  if (rs?.timer) clearTimeout(rs.timer);
  reconnectState.set(sessionName, { attempts: 0, timer: null });
}

async function startBot(sessionName) {
  if (shuttingDown) return;

  const startTime = Date.now();
  const readableStartTime = new Date(startTime).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'medium' });
  logInfo(`Starte Bot für Session: ${sessionName} (Skriptstart: ${readableStartTime})`);
  let dbConnectionDuration = null;

  try {
    const dbConnectionStartTime = Date.now();
    await db.connectToDatabase();
    const dbConnectionEndTime = Date.now();
    dbConnectionDuration = dbConnectionEndTime - dbConnectionStartTime;
    logSuccess(`Mit Datenbank verbunden. Dauer: ${dbConnectionDuration} ms`);
  } catch (error) {
    logError('Fehler beim Verbinden mit der Datenbank.', error);
  }

  // Auth (Session speichern/lesen)
  const authPath = `./auth_info/${sessionName}`;
  const { state, saveCreds } = await useMultiFileAuthState(authPath);
  const version = await waVersion.get();
  logInfo(`WhatsApp-Web-Version: ${version ? version.join('.') : 'Standard von Baileys'}`);
  if (shuttingDown) return;

  const cachedKeys = makeCacheableSignalKeyStore(state.keys, silentBaileysLogger);
  const groupCache = createGroupCache((jid) => sock.groupMetadata(jid));
  const sock = makeWASocket({
    auth: {
      ...state,
      keys: { ...cachedKeys, set: (data) => trackAuthWrite(cachedKeys.set(data)) },
    },
    ...(version && { version }),
    cachedGroupMetadata: groupCache.get,
    logger: silentBaileysLogger,
  });
  currentSock = sock;

  let reconnectScheduled = false;

  function scheduleReconnect(delay) {
    if (reconnectScheduled) {
      logInfo('Reconnect bereits geplant – kein weiterer Timer gesetzt.');
      return;
    }
    reconnectScheduled = true;
    const timer = setTimeout(() => {
      reconnectScheduled = false;
      startBot(sessionName).catch((err) => {
        logError(`Fehler beim Reconnect-Start für Session '${sessionName}':`, err);
        scheduleReconnect(getBackoffMs(sessionName));
      });
    }, delay);

    const rs = reconnectState.get(sessionName) || { attempts: 0, timer: null };
    rs.timer = timer;
    reconnectState.set(sessionName, rs);

    logInfo(`Geplanter Reconnect in ~${delay} ms`);
  }

  sock.ev.on('group-participants.update', ({ id }) => groupCache.invalidate(id));
  sock.ev.on('groups.update', (updates) => updates.forEach(({ id }) => groupCache.invalidate(id)));

  sock.ev.on('creds.update', async () => {
    try {
      await trackAuthWrite(saveCreds());
    } catch (e) {
      logError('Fehler beim Speichern der Credentials (wird ignoriert, kein Crash):', e);
    }
  });

  sock.ev.on('connection.update', async (update) => {
    try {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        const qrDir = './qrcode';
        const qrImagePath = `${qrDir}/${sessionName}.png`;
        try {
          if (!fs.existsSync(qrDir)) {
            fs.mkdirSync(qrDir, { recursive: true });
          }
          await QRCode.toFile(qrImagePath, qr);
          logQr(`QR-Code für Session '${sessionName}' als ${qrImagePath} gespeichert. Bitte mit WhatsApp scannen.`);
        } catch (e) {
          logError(`Fehler beim Speichern des QR-Codes für Session '${sessionName}':`, e);
        }
      }

      if (connection === 'close') {
        botOnline = false;
        bancheck.stop();
        if (shuttingDown) return;

        const err = lastDisconnect?.error;
        const code = err?.output?.statusCode || err?.status || err?.code;
        const reasonMsg = err?.message || 'Unbekannt';

        const reasonMap = {
          428: '428 – Verbindung geschlossen',
          408: '408 – Verbindung verloren / Timeout',
          440: '440 – Connection Replaced',
          401: '401 – Logged Out',
          500: '500 – Ungültige Sitzung',
          515: '515 – Neustart erforderlich',
          411: '411 – Multi-Device Mismatch',
          403: '403 – Zugriff verweigert',
          405: '405 – WhatsApp-Web-Version abgelehnt',
          503: '503 – Service Unavailable'
        };

        const readableReason = reasonMap[code] || `Unbekannter Fehler (${code})`;

        const data = {
          sessionid: sessionName,
          botnumber: (sock.user && sock.user.id) ? sock.user.id.split(':')[0] : 'unbekannt',
          time: Date.now(),
          reason: `${readableReason} - ${reasonMsg}`
        };


        ////! 07.01.2026 aufgrund vom debugging von kebab (v3) deaktiviert
        // try {
        //   logInfo(`[SUPPORT-BOT] Sende Disconnect-Info an Receiver: ${JSON.stringify(data)}`);
        //   sendDataToServer(data);
        // } catch (e) {
        //   logError('Fehler beim Senden der Disconnect-Info an Receiver:', e);
        // }

        logWarn(`Verbindung geschlossen. Code: ${code} (${readableReason}). Detail: ${reasonMsg}`);

        if (code === VERSION_REJECTED) waVersion.invalidate();

        if (code === DisconnectReason.loggedOut) {
          outageAlert.loggedOut();
          // Von WhatsApp abgemeldet: Die Zugangsdaten sind ungültig, nur ein neuer QR-Scan hilft.
          try {
            fs.rmSync(authPath, { recursive: true, force: true });
            logInfo(`Auth-State für '${sessionName}' zurückgesetzt. Neuer QR wird gleich generiert...`);
          } catch (e) {
            logError('Fehler beim Zurücksetzen des Auth-States:', e);
          }
          scheduleReconnect(BACKOFF_START_MS);
        } else if (code === DisconnectReason.connectionReplaced) {
          // Die Zugangsdaten sind weiter gültig, also nichts löschen und nicht abmelden.
          // Der lange Abstand verhindert, dass sich zwei Instanzen gegenseitig ständig rauswerfen.
          logError(`Eine andere Instanz nutzt Session '${sessionName}'. Läuft der Bot doppelt? Nächster Verbindungsversuch in ${CONFLICT_RETRY_MS / 60_000} Minuten.`);
          outageAlert.down(readableReason);
          scheduleReconnect(CONFLICT_RETRY_MS);
        } else {
          outageAlert.down(readableReason);
          scheduleReconnect(getBackoffMs(sessionName));
        }
      }
      else if (connection === 'open') {
        const data = {
          sessionid: sessionName,
          botnumber: (sock.user && sock.user.id) ? sock.user.id.split(':')[0] : 'unbekannt',
          time: Date.now(),
          reason: '*V3-Support Online*'
        };
        ////! 07.01.2026 aufgrund vom debugging von kebab (v3) deaktiviert
        // try {
        //   logInfo(`[SUPPORT-BOT] Sende Connect-Info an Receiver: ${JSON.stringify(data)}`);
        //   sendDataToServer(data);
        // } catch (e) {
        //   logError('Fehler beim Senden der Connect-Info an Receiver:', e);
        // }
        clearBackoff(sessionName);
        const botOnlineTime = Date.now();
        const totalStartupDuration = botOnlineTime - startTime;
        logSuccess('Verbindung geöffnet - Bot ist online!');
        // Vor dem ersten await: Ein Abbruch währenddessen stoppt den Bancheck so zuverlässig wieder.
        botOnline = true;
        bancheck.start();
        outageAlert.up();
        const botJid = (sock.user && sock.user.id) ? sock.user.id.split(':')[0] : 'unbekannt';
        logInfo(`Botnummer: ${botJid}`);
        logInfo(`Gesamter Startvorgang dauerte: ${totalStartupDuration} ms`);
        if (sock.user?.name !== PROFILE_NAME) {
          try {
            await sock.updateProfileName(PROFILE_NAME);
          } catch (e) {
            logWarn('Profilname konnte nicht gesetzt werden:', e.message);
          }
        }
      }
    } catch (e) {
      logError('Fehler im connection.update-Handler (ignoriert, kein Crash):', e);
    }
  });

  // Nachrichten-Event und Command-Handler
  /** Nach Weiterleitung an FAQ/Fun-Support: optional Reaktion, immer Text-Bestätigung (msg.key, nie msg.messages[0]). */
  async function confirmSupportForward(chatJid, msg, isFun) {
    const text = isFun
      ? 'Erfolgreich in den Fun-Support gesendet!'
      : 'Erfolgreich in den Support gesendet!';
    try {
      if (msg.key) {
        await sock.sendMessage(chatJid, { react: { text: '✅', key: msg.key } });
      }
    } catch (reactErr) {
      logWarn('[support] React-Emoji konnte nicht gesetzt werden (möglich bei fehlendem key):', reactErr?.message || reactErr);
    }
    try {
      await sock.sendMessage(chatJid, { text }, { quoted: msg });
    } catch (confirmErr) {
      logError('[support] Text-Bestätigung fehlgeschlagen (Gruppenweiterleitung war ggf. trotzdem ok):', confirmErr);
    }
  }

  // Im messages.upsert:
  sock.ev.on('messages.upsert', async ({ messages, type: updateType }) => {
    try {
      if (updateType !== 'notify') return;

      for (const msg of messages) {

        try {
          if (!msg.message || msg.key.fromMe) continue;

          //ADD: Basiswerte + Gruppenerkennung
          const chatJid = msg.key?.remoteJid || '';      //ADD
          const inGroup = isJidGroup(chatJid);            //ADD

          if (DEBUG_JID) {
            logInfo("==== DEBUG JID FELDER BEGIN ====");
            logInfo(`inGroup: ${inGroup}`);
            logInfo(`msg.key.remoteJid: ${msg.key?.remoteJid}`);
            logInfo(`msg.key.remoteJidAlt: ${msg.key?.remoteJidAlt}`);
            logInfo(`msg.key.participant: ${msg.key?.participant}`);
            logInfo(`msg.key.participantAlt: ${msg.key?.participantAlt}`);
            logInfo(`msg.key.addressingMode: ${msg.key?.addressingMode}`);
            logInfo(`sock.user.id (Bot): ${sock.user?.id}`);
            logInfo("==== DEBUG JID FELDER ENDE ====");
          }

          const senderIdentities = getSenderIdentities(msg);
          const sender = senderIdentities.join(' / ') || 'unbekannt';
          if (DEBUG_JID) logInfo(`[DEBUG] Finaler Sender (User): ${sender}`);

          let messageType = Object.keys(msg.message)[0];
          let messageContent = '';

          if (msg.message.conversation) messageContent = msg.message.conversation;
          else if (msg.message.extendedTextMessage) messageContent = msg.message.extendedTextMessage.text;

          if (typeof messageContent !== 'string') messageContent = '';

          if (messageContent.startsWith(PREFIX)) {
            const [command, ...args] = messageContent.slice(PREFIX.length).trim().split(/ +/);
            const commandName = (command || '').toLowerCase();
            logInfo(`Kommando empfangen: ${commandName} von ${sender} mit Argumenten: ${args.join(' ')}`);

            // ZENTRALE TEAM-PRÜFUNG - Nur Teammitglieder dürfen Befehle ausführen
            let senderIsTeamMember = false;

            try {
              senderIsTeamMember = isTeamMember(await db.getTeamData(), senderIdentities);
            } catch (dbError) {
              logError(`Fehler beim Abrufen der Team-Daten für Berechtigungsprüfung (Sender: ${sender}, Befehl: ${commandName}):`, dbError);
              // KEINE Nachricht an User - einfach ignorieren
              continue;
            }

            // Wenn NICHT im Team → SOFORT abbrechen, KEINE Reaktion
            if (!senderIsTeamMember) {
              logWarn(`Benutzer ${sender} (nicht im Team) versuchte, den Befehl '${commandName}' auszuführen. Ignoriert.`);
              continue; // Sofort zur nächsten Nachricht
            }

            // Ab hier: Nur Teammitglieder
            switch (commandName) {
              case 'test':
                await sock.sendMessage(chatJid, { text: 'hallo' }, { quoted: msg }); //ADD
                break;

              case 'ping':
                {
                  const startTime = Date.now();
                  const sentMsg = await sock.sendMessage(chatJid, { text: 'Pinging...' }, { quoted: msg }); //ADD
                  const endTime = Date.now();
                  const latency = endTime - startTime;
                  await sock.sendMessage(chatJid, { text: `Pong! (${latency}ms)`, edit: sentMsg.key }); //ADD
                }
                break;

              case 'support':
                // Platzhalter für Gruppen-JIDs (ersetze diese mit echten JIDs)
                const supportReplyGroupId = '491746583474-1630937529@g.us';
                const funSupportReplyGroupId = '120363155649325558@g.us';

                const subCommand = (args[0] || '').toLowerCase();
                const messageText = args.slice(1).join(' ');

                if (subCommand === 'reply') {
                  if (!messageText) {
                    await sock.sendMessage(chatJid, { text: "Bitte gib einen Antworttext an." }, { quoted: msg }); //ADD
                    break;
                  }
                  await sock.sendMessage(supportReplyGroupId, { text: `*「 SUPPORT ANTWORT 」* \n\n${messageText}\n\nEuer/Eure ${msg.pushName}` });
                  await confirmSupportForward(chatJid, msg, false);
                } else if (subCommand === 'funreply') {
                  if (!messageText) {
                    await sock.sendMessage(chatJid, { text: "Bitte gib einen Antworttext für Fun-Reply an." }, { quoted: msg }); //ADD
                    break;
                  }
                  await sock.sendMessage(funSupportReplyGroupId, { text: `*「 FUNSUPPORT ANTWORT 」* \n\n${messageText}\n\nEuer/Eure ${msg.pushName}` });
                  await confirmSupportForward(chatJid, msg, true);
                } else {
                  await sock.sendMessage(chatJid, { text: `Bitte wähle aus zwischen: 'reply' oder 'funreply'.` }, { quoted: msg }); //ADD
                  logWarn(`Ungültiger 'support' Sub-Befehl von ${sender}: ${subCommand || 'keiner'}`);
                }
                break;

              default:
                logWarn(`Unbekanntes Kommando '${commandName}' von ${sender}.`);
            }
          }
        } catch (perMsgErr) {
          logError('Fehler bei Verarbeitung einer Nachricht (ignoriert, kein Crash):', perMsgErr);
        }
      }
    } catch (outerErr) {
      logError('Fehler im messages.upsert-Handler (ignoriert, kein Crash):', outerErr);
    }
  });

}

// const sessionNameArg = process.argv[2];
const sessionNameArg = 'Support'
if (!sessionNameArg) {
  console.error(`${RED}[FEHLER] Bitte gebe eine SessionID beim Start an.${RESET}`);
  console.error(`${YELLOW}[BEISPIEL] node index.js <Sessionname>${RESET}`);
  const authFiles = fs.readdirSync("./auth_info");
  console.log(`Available sessions: ${authFiles}`);
  process.exit(1);
}

(async function boot() {
  outageAlert.down('Start fehlgeschlagen');
  try {
    await startBot(sessionNameArg);
  } catch (err) {
    logError(`Fehler beim Starten des Bots für Session '${sessionNameArg}' (wird automatisch erneut versucht):`, err);
    const delay = getBackoffMs(sessionNameArg);
    const timer = setTimeout(() => boot(), delay);
    const rs = reconnectState.get(sessionNameArg) || { attempts: 0, timer: null };
    rs.timer = timer;
    reconnectState.set(sessionNameArg, rs);
    logInfo(`Nächster Startversuch in ~${delay} ms`);
  }
})();
