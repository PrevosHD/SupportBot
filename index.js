const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const QRCode = require('qrcode');
const fs = require('fs');
const db = require('./mysql'); // Importiere das MySQL-Modul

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

// Minimaler Logger, um die internen Baileys Logs zu unterdrücken
const silentBaileysLogger = {
  debug: () => { },
  info: () => { },
  warn: () => { },
  error: () => { },
  fatal: () => { },
  trace: () => { },
  child: () => silentBaileysLogger, // Wichtig für Pino-Kompatibilität
}

async function startBot(sessionName) {
  const startTime = Date.now(); // Startzeitpunkt festhalten
  const readableStartTime = new Date(startTime).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'medium' });
  logInfo(`Starte Bot für Session: ${sessionName} (Skriptstart: ${readableStartTime})`);
  let dbConnectionDuration = null; // Variable für die Dauer der DB-Verbindung

  try {
    const dbConnectionStartTime = Date.now(); // Zeitmessung für DB-Verbindung starten
    await db.connectToDatabase(); // Stelle die Datenbankverbindung her
    const dbConnectionEndTime = Date.now(); // Zeitmessung für DB-Verbindung beenden
    dbConnectionDuration = dbConnectionEndTime - dbConnectionStartTime; // Dauer speichern
    logSuccess(`Mit Datenbank verbunden. Dauer: ${dbConnectionDuration} ms`);
  } catch (error) {
    logError('Fehler beim Verbinden mit der Datenbank.', error);
    // Überlegen, ob hier ein process.exit(1) sinnvoll wäre,
    // falls die Datenbank für den Bot-Betrieb kritisch ist.
    // Logge DB-Verbindungsfehler sofort, da der Bot möglicherweise nicht weiter startet



    // db.logBotActivity({
    //   session_name: sessionName,
    //   event_type: 'DB_CONNECTION_FAILURE',
    //   bot_script_start_time_ms: startTime,
    //   outcome: 'FAILURE',
    //   message: 'DB-Verbindung fehlgeschlagen.'
    // });



    // Hier könntest du entscheiden, den Start abzubrechen, wenn die DB kritisch ist
    // return; // oder process.exit(1);
  }

  // Auth (Session speichern/lesen)
  const authPath = `./auth_info/${sessionName}`;
  const { state, saveCreds } = await useMultiFileAuthState(authPath);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    auth: state,
    version,
    logger: silentBaileysLogger, // Hier den stillen Logger übergeben
  });

  // Event: credentials speichern
  sock.ev.on('creds.update', saveCreds);

  // Event: Verbindung und QR-Status
  sock.ev.on('connection.update', async (update) => {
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



        // db.logBotActivity({
        //   session_name: sessionName,
        //   event_type: 'QR_CODE_GENERATED',
        //   bot_script_start_time_ms: startTime,
        //   outcome: 'LOGIN_REQUIRED',
        //   message: 'QR generiert.'
        // });



      } catch (e) {
        logError(`Fehler beim Speichern des QR-Codes für Session '${sessionName}':`, e);
      }
    }

    if (connection === 'close') {
      const shouldReconnect = (lastDisconnect?.error)?.output?.statusCode !== DisconnectReason.loggedOut;
      const disconnectReason = lastDisconnect?.error?.message || 'Unbekannt';
      const outcome = DisconnectReason.loggedOut === (lastDisconnect?.error)?.output?.statusCode ? 'LOGGED_OUT' : (shouldReconnect ? 'RECONNECTING_ATTEMPT' : 'CLOSED_NO_RECONNECT');

      logWarn(`Verbindung geschlossen. Reconnect: ${shouldReconnect}. Grund: ${disconnectReason}`);
      // db.logBotActivity({
      //   session_name: sessionName,
      //   bot_jid: sock.user?.id?.split(':')[0] || null, // JID, falls vorhanden
      //   event_type: 'BOT_DISCONNECTED',
      //   bot_script_start_time_ms: startTime,
      //   outcome: outcome,
      //   message: `Grund: ${disconnectReason.substring(0, 250)}` // Nachricht kürzen, falls zu lang
      // });

      if (shouldReconnect) startBot(sessionName); // Erneuter Startversuch
    } else if (connection === 'open') { // Verbindung erfolgreich geöffnet
      const botOnlineTime = Date.now(); // Endzeitpunkt festhalten
      const totalStartupDuration = botOnlineTime - startTime; // Gesamtdauer berechnen
      logSuccess('Verbindung geöffnet - Bot ist online!');
      const botJid = sock.user.id.split(':')[0];
      logInfo(`Botnummer: ${botJid}`); // Botnummer loggen
      // Kombiniertes Logging für erfolgreichen Start
      // db.logBotActivity({
      //   session_name: sessionName,
      //   bot_jid: botJid,
      //   event_type: 'BOT_STARTUP_COMPLETE',
      //   bot_script_start_time_ms: startTime,
      //   db_connection_duration_ms: dbConnectionDuration, // Gespeicherte DB-Verbindungsdauer
      //   total_startup_duration_ms: totalStartupDuration, // Gesamte Startdauer
      //   outcome: 'ONLINE',
      //   message: 'Bot online.'
      // });
      logInfo(`Gesamter Startvorgang dauerte: ${totalStartupDuration} ms`);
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

  function extractRealJid(msg, sock) {
    // Wenn participant ein @lid ist, ignoriere es und nimm remoteJid, falls valide
    if (msg.key?.participant && msg.key.participant.endsWith('@lid')) {
      if (msg.key.remoteJid && msg.key.remoteJid.endsWith('@s.whatsapp.net')) {
        return msg.key.remoteJid;
      }
      // fallback: participant normalisieren (wird @lid->@s.whatsapp.net ersetzt)
      return normalizeJid(msg.key.participant);
    }

    // Wenn participant valide @s.whatsapp.net, dann participant
    if (msg.key?.participant && msg.key.participant.endsWith('@s.whatsapp.net')) {
      return msg.key.participant;
    }

    // Sonst remoteJid, falls valide
    if (msg.key?.remoteJid && msg.key.remoteJid.endsWith('@s.whatsapp.net')) {
      return msg.key.remoteJid;
    }

    // Sonst fallback auf participant, remoteJid oder bot user id
    return normalizeJid(msg.key.participant || msg.key.remoteJid || sock.user?.id || '');
  }

  // Im messages.upsert:
  sock.ev.on('messages.upsert', async ({ messages, type: updateType }) => {
    if (updateType !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const rawJid = extractRealJid(msg, sock);
      const normalizedJid = normalizeJid(rawJid);
      const sender = normalizedJid; // ganze JID inkl @s.whatsapp.net

      console.log('[DEBUG] rawJid:', rawJid);
      console.log('[DEBUG] normalizedJid:', normalizedJid);
      console.log('[DEBUG] sender:', sender);

      // Restliche Message-Auswertung
      let messageType = Object.keys(msg.message)[0];
      let messageContent = '';

      if (msg.message.conversation) messageContent = msg.message.conversation;
      else if (msg.message.extendedTextMessage) messageContent = msg.message.extendedTextMessage.text;

      if (messageContent.startsWith(PREFIX)) {
        const [command, ...args] = messageContent.slice(PREFIX.length).trim().split(/ +/);
        const commandName = command.toLowerCase();
        logInfo(`Kommando empfangen: ${commandName} von ${sender} mit Argumenten: ${args.join(' ')}`);

        let teamDataFromDB;
        let isTeamMember = false;

        try {
          teamDataFromDB = await db.getTeamData();
          isTeamMember = teamDataFromDB.some(member => {
            const memberNormalized = db.normalizeJid ? db.normalizeJid(member.id) : member.id;
            return memberNormalized === sender;
          });
        } catch (dbError) {
          logError(`Fehler beim Abrufen der Team-Daten für Berechtigungsprüfung (Sender: ${sender}, Befehl: ${commandName}):`, dbError);
          await sock.sendMessage(msg.key.remoteJid, { text: 'Ein interner Fehler bei der Berechtigungsprüfung ist aufgetreten. Bitte versuche es später erneut.' }, { quoted: msg });
          return;
        }

        switch (commandName) {
          case 'test':
            if (!isTeamMember) {
              logWarn(`Benutzer ${sender} (nicht im Team) versuchte, den Befehl 'test' auszuführen.`);
              return;
            }
            await sock.sendMessage(msg.key.remoteJid, { text: 'hallo' }, { quoted: msg });
            break;
          case 'ping':
            if (!isTeamMember) {
              logWarn(`Benutzer ${sender} (nicht im Team) versuchte, den Befehl 'test' auszuführen.`);
              return;
            }
            const startTime = Date.now();
            const sentMsg = await sock.sendMessage(msg.key.remoteJid, { text: 'Pinging...' }, { quoted: msg });
            const endTime = Date.now();
            const latency = endTime - startTime;
            await sock.sendMessage(msg.key.remoteJid, { text: `Pong! (${latency}ms)`, edit: sentMsg.key });
            break;


          case 'support':
            if (!isTeamMember) {
              logWarn(`Benutzer ${sender} (nicht im Team) versuchte, den Befehl 'support' auszuführen.`);
              return;
            }
            // Platzhalter für Gruppen-JIDs (ersetze diese mit echten JIDs)
            const supportReplyGroupId = '491746583474-1630937529@g.us';
            const funSupportReplyGroupId = '120363155649325558@g.us';

            const subCommand = args[0]?.toLowerCase();
            const messageText = args.slice(1).join(' '); // Text nach dem Sub-Kommando

            if (subCommand === 'reply') {

              if (!messageText) {
                await sock.sendMessage(msg.key.remoteJid, { text: "Bitte gib einen Antworttext an." }, { quoted: msg });
                return;
              }
              await sock.sendMessage(supportReplyGroupId, { text: `*「 SUPPORT ANTWORT 」* \n\n${messageText}\n\nEuer/Eure ${msg.pushName}` });
              await sock.sendMessage(msg.key.remoteJid, { text: `Erfolgreich in den Support gesendet!` }, { quoted: msg });

            } else if (subCommand === 'funreply') {
              if (!messageText) {
                await sock.sendMessage(msg.key.remoteJid, { text: "Bitte gib einen Antworttext für Fun-Reply an." }, { quoted: msg });
                return;
              }
              await sock.sendMessage(funSupportReplyGroupId, { text: `*「 FUNSUPPORT ANTWORT 」* \n\n${messageText}\n\nEuer/Eure ${msg.pushName}` });
              await sock.sendMessage(msg.key.remoteJid, { text: `Erfolgreich in den *FUN*-Support gesendet!` }, { quoted: msg });

            } else {
              // Informiere den Benutzer über die korrekte Verwendung, da keine Standardaktion mehr existiert
              await sock.sendMessage(msg.key.remoteJid, { text: `Bitte wähle aus zwischen: 'reply' oder 'funreply'.` }, { quoted: msg });
              logWarn(`Ungültiger 'support' Sub-Befehl von ${sender}: ${subCommand || 'keiner'}`);
            }
            break;

          default:
            logWarn(`Unbekanntes Kommando '${commandName}' von ${sender}.`);
        }
      }
    }
  })

}
// Session-Namen aus den Kommandozeilenargumenten holen
//const sessionNameArg = process.argv[2];
const sessionNameArg = 'Support'
if (!sessionNameArg) {
  console.error(`${RED}[FEHLER] Bitte gebe eine SessionID beim Start an.${RESET}`);
  console.error(`${YELLOW}[BEISPIEL] node index.js <Sessionname>${RESET}`);
  const authFiles = fs.readdirSync("./auth_info");
  console.log(`Available sessions: ${authFiles}`);
  process.exit(1); // Beenden, wenn kein Session-Name angegeben wurde
}
startBot(sessionNameArg).catch(err => {
  logError(`Fehler beim Starten des Bots für Session '${sessionNameArg}':`, err)
});
