// const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, isJidGroup, isLidUser, jidNormalizedUser } = require('@whiskeysockets/baileys');
const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, isJidGroup /*, isLidUser, jidNormalizedUser*/ } = require('@whiskeysockets/baileys'); //ADD: ungenutzte Exporte auskommentiert

const QRCode = require('qrcode');
const fs = require('fs');
const db = require('./mysql'); // Importiere das MySQL-Modul
const { sendDataToServer } = require('./tools/sendData.js');
const axios = require('axios');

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
const logWarn = (message) => console.log(`${YELLOW}[WARN] ${message}${RESET}`);
const logError = (message, error) => console.error(`${RED}[ERROR] ${message}${RESET}`, error || '');
const logQr = (message) => console.log(`${MAGENTA}[QR] ${message}${RESET}`);
const logMessage = (direction, from, type, content) => console.log(`${GREEN}[MSG ${direction}]${RESET} Von: ${CYAN}${from}${RESET} Typ: ${YELLOW}${type}${RESET} Inhalt: ${content}`);

//! LID DEBUG
const DEBUG_JID = process.env.DEBUG_JID === '1';

const silentBaileysLogger = {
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
let sigintCount = 0;
process.on('SIGINT', () => {
  sigintCount++;
  if (sigintCount === 1) {
    logWarn('SIGINT erhalten. Zum Beenden nochmal STRG+C drücken.');
  } else {
    logWarn('Beende Prozess...');
    process.exit(0);
  }
});

// ADDED: Reconnect-Backoff pro Session
const reconnectState = new Map(); // sessionName -> { attempts, timer }
const BACKOFF_START_MS = 1500;     // 1.5s
const BACKOFF_MAX_MS = 60_000;     // 60s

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

// Bancheck-Funktion
async function runBancheck(sock) {
  const SUPPORT_GROUP = '120363134251647634@g.us';
  const API_DELAY = 3000; // 3 Sekunden zwischen API-Aufrufen

  logInfo('[BANCHECK] Starte Bancheck-Durchlauf...');

  try {
    const numbers = await db.getBcheckNumbers();

    if (!numbers || numbers.length === 0) {
      logInfo('[BANCHECK] Keine Nummern in der Datenbank gefunden.');
      return;
    }

    logInfo(`[BANCHECK] ${numbers.length} Nummer(n) gefunden. Prüfe nacheinander...`);

    for (const entry of numbers) {
      const { number, who } = entry;

      try {
        logInfo(`[BANCHECK] Prüfe Nummer: ${number}...`);

        const response = await axios.get(
          `https://baron0.com/api/check-number?number=${number}`,
          { timeout: 10000 } // 10 Sekunden Timeout
        );

        const sock_data = response.data?.sock;

        if (!sock_data) {
          logWarn(`[BANCHECK] Keine Daten für Nummer ${number} erhalten.`);
          await new Promise(resolve => setTimeout(resolve, API_DELAY));
          continue;
        }

        const isBanned = sock_data.banned === true;
        const modBan = sock_data.mod_ban === true;

        logInfo(`[BANCHECK] Nummer ${number} - Banned: ${isBanned}, Mod Ban: ${modBan}`);

        // Wenn NICHT gebannt, Nachricht senden
        if (!isBanned) {
          // Konvertiere @c.us zu @s.whatsapp.net
          const participant = who.replace(/@c\.us$/, '@s.whatsapp.net');

          const message = `── *「 Bancheck 」* ──\n\n` +
            `Die Rufnummer *${number}* ist unbanned.\n` +
            `Mod Ban: ${modBan ? 'Ja' : 'Nein'}\n\n` +
            `@${participant.split('@')[0]}\n` +
            `_/bancheck check_`;

          await sock.sendMessage(SUPPORT_GROUP, {
            text: message,
            mentions: [participant]
          });

          logSuccess(`[BANCHECK] Nachricht für unbanned Nummer ${number} gesendet.`);

          // Eintrag aus Datenbank löschen
          await db.deleteBcheckEntry(number);
          logSuccess(`[BANCHECK] Eintrag für Nummer ${number} aus DB gelöscht.`);
        }

        // Warte zwischen API-Aufrufen
        await new Promise(resolve => setTimeout(resolve, API_DELAY));

      } catch (apiError) {
        logError(`[BANCHECK] Fehler beim Prüfen der Nummer ${number}:`, apiError.message);
        // Warte auch bei Fehler, um API nicht zu überlasten
        await new Promise(resolve => setTimeout(resolve, API_DELAY));
      }
    }

    logInfo('[BANCHECK] Bancheck-Durchlauf abgeschlossen.');

  } catch (error) {
    logError('[BANCHECK] Fehler beim Bancheck-Durchlauf:', error);
  }
}

async function startBot(sessionName) {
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
  const { version, isLatest } = await fetchLatestBaileysVersion();
  console.log({ version, isLatest })
  const sock = makeWASocket({
    auth: state,
    version,
    logger: silentBaileysLogger,
  });

  let reconnectScheduled = false;
  let bancheckInterval = null; // Timer für Bancheck
  let isBotOnline = false; // Status ob Bot online ist

  sock.ev.on('creds.update', async () => {
    try {
      await saveCreds();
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
        // Bot ist offline - stoppe Bancheck
        isBotOnline = false;
        if (bancheckInterval) {
          clearInterval(bancheckInterval);
          bancheckInterval = null;
          logInfo('[BANCHECK] Bancheck-Timer gestoppt (Verbindung geschlossen).');
        }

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
          503: '503 – Service Unavailable'
        };

        const readableReason = reasonMap[code] || `Unbekannter Fehler (${code})`;

        const data = {
          sessionid: sessionName,
          botnumber: (sock.user && sock.user.id) ? sock.user.id.split(':')[0] : 'unbekannt',
          time: Date.now(),
          reason: `${readableReason} - ${reasonMsg}`
        };
        try {
          logInfo(`[SUPPORT-BOT] Sende Disconnect-Info an Receiver: ${JSON.stringify(data)}`);
          sendDataToServer(data);
        } catch (e) {
          logError('Fehler beim Senden der Disconnect-Info an Receiver:', e);
        }

        const isLoggedOut = code === DisconnectReason.loggedOut;
        const isConflict = code === DisconnectReason.connectionReplaced;
        const shouldReconnect = !isLoggedOut && !isConflict;

        logWarn(`Verbindung geschlossen. Code: ${code} (${readableReason}). Reconnect: ${shouldReconnect}. Detail: ${reasonMsg}`);

        if (isConflict || isLoggedOut) {
          try {
            try { await sock.logout?.(); } catch { }
            fs.rmSync(authPath, { recursive: true, force: true });
            logInfo(`Auth-State für '${sessionName}' zurückgesetzt. Neuer QR wird gleich generiert...`);
          } catch (e) {
            logError('Fehler beim Zurücksetzen des Auth-States:', e);
          }
          return startBot(sessionName);
        }
        if (shouldReconnect) {
          if (!reconnectScheduled) {
            reconnectScheduled = true;
            const delay = getBackoffMs(sessionName);
            const timer = setTimeout(() => {
              reconnectScheduled = false;
              startBot(sessionName).catch((err) => {
                logError(`Fehler beim Reconnect-Start für Session '${sessionName}':`, err);
              });
            }, delay);

            const rs = reconnectState.get(sessionName) || { attempts: 0, timer: null };
            rs.timer = timer;
            reconnectState.set(sessionName, rs);

            logInfo(`Geplanter Reconnect in ~${delay} ms`);
          } else {
            logInfo('Reconnect bereits geplant – kein weiterer Timer gesetzt.');
          }
        } else {
          logWarn('Kein automatischer Reconnect (z. B. LOGGED_OUT oder Conflict). Prozess bleibt aktiv.');
        }
      }
      else if (connection === 'open') {
        const data = {
          sessionid: sessionName,
          botnumber: (sock.user && sock.user.id) ? sock.user.id.split(':')[0] : 'unbekannt',
          time: Date.now(),
          reason: '*V3-Support Online*'
        };
        try {
          logInfo(`[SUPPORT-BOT] Sende Connect-Info an Receiver: ${JSON.stringify(data)}`);
          sendDataToServer(data);
        } catch (e) {
          logError('Fehler beim Senden der Connect-Info an Receiver:', e);
        }
        clearBackoff(sessionName);
        const botOnlineTime = Date.now();
        const totalStartupDuration = botOnlineTime - startTime;
        logSuccess('Verbindung geöffnet - Bot ist online!');
        await sock.updateProfileName('Support')
        const botJid = (sock.user && sock.user.id) ? sock.user.id.split(':')[0] : 'unbekannt';
        logInfo(`Botnummer: ${botJid}`);
        logInfo(`Gesamter Startvorgang dauerte: ${totalStartupDuration} ms`);

        // Bot ist jetzt online - starte Bancheck
        isBotOnline = true;

        // Stoppe alten Timer falls vorhanden
        if (bancheckInterval) {
          clearInterval(bancheckInterval);
        }

        // Starte Bancheck-Timer (läuft alle 5 Minuten)
        const BANCHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 Minuten
        logInfo(`[BANCHECK] Starte Bancheck-Timer (alle ${BANCHECK_INTERVAL_MS / 1000 / 60} Minuten)`);

        // Erster Durchlauf nach 10 Sekunden
        setTimeout(() => {
          if (isBotOnline) {
            runBancheck(sock).catch(err => {
              logError('[BANCHECK] Fehler beim ersten Bancheck-Durchlauf:', err);
            });
          }
        }, 10000);

        // Dann regelmäßig alle 5 Minuten
        bancheckInterval = setInterval(() => {
          if (isBotOnline) {
            runBancheck(sock).catch(err => {
              logError('[BANCHECK] Fehler beim Bancheck-Durchlauf:', err);
            });
          }
        }, BANCHECK_INTERVAL_MS);
      }
    } catch (e) {
      logError('Fehler im connection.update-Handler (ignoriert, kein Crash):', e);
    }
  });

  // Nachrichten-Event und Command-Handler
  function normalizeJid(jid) {
    if (!jid || typeof jid !== 'string') return '';
    if (jid.endsWith('@s.whatsapp.net')) return jid;
    if (jid.endsWith('@lid') || jid.endsWith('@c.us')) {
      return jid.replace(/@(lid|c.us)$/, '@s.whatsapp.net');
    }
    if (!jid.includes('@')) return jid + '@s.whatsapp.net';
    return jid;
  }

  // function extractRealJid(msg, sock) { /* legacy – ungenutzt */ // }

  //ADD: kapselt die saubere Sender-Ermittlung zentral - gibt LID zurück!
  function getSenderJid(msg) { //ADD
    const chatJid = msg.key?.remoteJid || '';        //ADD
    const inGroup = isJidGroup(chatJid);             //ADD
    let lid = null;                                  //ADD

    if (inGroup) {                                   //ADD
      // In Gruppen: participantLid direkt verwenden //ADD
      lid = msg.key.participantLid || msg.key.participant || null; //ADD
    } else {                                         //ADD
      // In Privatchats: senderLid oder remoteJid (falls schon LID) //ADD
      lid = msg.key.senderLid || msg.key.remoteJid || null;        //ADD
    }

    // Guard: Falls doch mal @g.us durchrutscht //ADD
    if (lid && lid.endsWith('@g.us')) {              //ADD
      lid = msg.key.participantLid || msg.key.participant || lid;  //ADD
    }

    // Gib LID direkt zurück, KEINE Normalisierung! //ADD
    return lid || '';                  //ADD
  }

  // Im messages.upsert:
  sock.ev.on('messages.upsert', async ({ messages, type: updateType }) => {
    try {
      if (updateType !== 'notify') return;

      for (const msg of messages) {

        const messageKey = msg?.messages?.[0]?.key;
        const remoteJid = messageKey?.remoteJid;
        try {
          if (!msg.message || msg.key.fromMe) continue;

          //ADD: Basiswerte + Gruppenerkennung
          const chatJid = msg.key?.remoteJid || '';      //ADD
          const inGroup = isJidGroup(chatJid);            //ADD

          if (DEBUG_JID) { //ADD
            logInfo("==== DEBUG JID FELDER BEGIN ====");
            logInfo(`inGroup: ${inGroup}`);
            logInfo(`msg.key.remoteJid: ${msg.key?.remoteJid}`);
            logInfo(`msg.key.participant: ${msg.key?.participant}`);
            logInfo(`msg.key.participantLid: ${msg.key?.participantLid}`);
            logInfo(`msg.key.participantPn: ${msg.key?.participantPn}`);
            logInfo(`msg.key.senderLid: ${msg.key?.senderLid}`);
            logInfo(`msg.key.senderPn: ${msg.key?.senderPn}`);
            logInfo(`sock.user.id (Bot): ${sock.user?.id}`);
            logInfo("==== DEBUG JID FELDER ENDE ====");
          } //ADD

          // const rawJid = extractRealJid(msg, sock); // nicht mehr nötig
          // const normalizedJid = normalizeJid(rawJid);
          // const sender = normalizedJid;

          const sender = getSenderJid(msg);                //ADD
          if (DEBUG_JID) logInfo(`[DEBUG] Finaler Sender (User): ${sender}`); //ADD

          let messageType = Object.keys(msg.message)[0];
          let messageContent = '';

          if (msg.message.conversation) messageContent = msg.message.conversation;
          else if (msg.message.extendedTextMessage) messageContent = msg.message.extendedTextMessage.text;

          if (typeof messageContent !== 'string') messageContent = '';

          if (messageContent.startsWith(PREFIX)) {
            const [command, ...args] = messageContent.slice(PREFIX.length).trim().split(/ +/);
            const commandName = (command || '').toLowerCase();
            logInfo(`Kommando empfangen: ${commandName} von ${sender} mit Argumenten: ${args.join(' ')}`);

            let teamDataFromDB;
            let isTeamMember = false;

            try {
              teamDataFromDB = await db.getTeamData();
              isTeamMember = Array.isArray(teamDataFromDB) && teamDataFromDB.some(member => {
                // Verwende member.lid statt member.id
                const memberLid = member.lid || '';
                return memberLid === sender;
              });
            } catch (dbError) {
              logError(`Fehler beim Abrufen der Team-Daten für Berechtigungsprüfung (Sender: ${sender}, Befehl: ${commandName}):`, dbError);
              await sock.sendMessage(chatJid, { text: 'Ein interner Fehler bei der Berechtigungsprüfung ist aufgetreten. Bitte versuche es später erneut.' }, { quoted: msg }); //ADD
              continue;
            }

            switch (commandName) {
              case 'test':
                if (!isTeamMember) {
                  logWarn(`Benutzer ${sender} (nicht im Team) versuchte, den Befehl 'test' auszuführen.`);
                  break;
                }
                await sock.sendMessage(chatJid, { text: 'hallo' }, { quoted: msg }); //ADD
                break;

              case 'ping':
                if (!isTeamMember) {
                  logWarn(`Benutzer ${sender} (nicht im Team) versuchte, den Befehl 'ping' auszuführen.`);
                  break;
                }
                {
                  const startTime = Date.now();
                  const sentMsg = await sock.sendMessage(chatJid, { text: 'Pinging...' }, { quoted: msg }); //ADD
                  const endTime = Date.now();
                  const latency = endTime - startTime;
                  await sock.sendMessage(chatJid, { text: `Pong! (${latency}ms)`, edit: sentMsg.key }); //ADD
                }
                break;

              case 'support':
                if (!isTeamMember) {
                  logWarn(`Benutzer ${sender} (nicht im Team) versuchte, den Befehl 'support' auszuführen.`);
                  break;
                }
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
                  if (messageKey && remoteJid) {
                    await sock.sendMessage(chatJid, { react: { text: '✅', key: messageKey } });
                  } else {
                    await sock.sendMessage(chatJid, { text: `Erfolgreich in den Support gesendet!` }); //ADD
                  }
                } else if (subCommand === 'funreply') {
                  if (!messageText) {
                    await sock.sendMessage(chatJid, { text: "Bitte gib einen Antworttext für Fun-Reply an." }, { quoted: msg }); //ADD
                    break;
                  }
                  await sock.sendMessage(funSupportReplyGroupId, { text: `*「 FUNSUPPORT ANTWORT 」* \n\n${messageText}\n\nEuer/Eure ${msg.pushName}` });
                  // await sock.sendMessage(chatJid, { text: `Erfolgreich in den *FUN*-Support gesendet!` }, { quoted: msg }); //ADD


                  if (messageKey && remoteJid) {
                    await sock.sendMessage(chatJid, { react: { text: '✅', key: messageKey } });
                  } else {
                    await sock.sendMessage(chatJid, { text: `Erfolgreich in den Support gesendet!` }); //ADD
                  }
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
