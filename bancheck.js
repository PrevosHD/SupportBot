// Bancheck: prüft die Nummern aus der Tabelle bcheck über die eigene API und meldet Entbannungen.
//
// Grundregel: Eine Entbannung wird nur bei eindeutigem Beleg gemeldet, denn dabei wird auch der
// DB-Eintrag gelöscht. Alles Unklare, auch jeder neue Code der API, führt nur zu einem Log-Eintrag
// und wird beim nächsten Durchlauf erneut geprüft.

const API_URL = 'http://127.0.0.1:47281/check-number';
const API_DEVICE = 'android';
const SUPPORT_GROUP = '120363134251647634@g.us';
const NTFY_URL = 'https://ntfy.sh';

const DEFAULTS = {
  delayMs: 30_000, // Abstand zwischen zwei Nummern (1 Request pro Nummer)
  intervalMs: 5 * 60_000,
  firstRunDelayMs: 10_000,
  requestTimeoutMs: 30_000, // Die API fragt intern mehrere WhatsApp-Endpunkte ab
  operationTimeoutMs: 30_000, // Obergrenze für DB und Senden, damit kein Durchlauf ewig hängt
  maxConsecutiveApiErrors: 2,
  maxCooldownMs: 60 * 60_000,
};

const VERDICT = Object.freeze({
  BANNED: 'banned',
  NOT_BANNED: 'not_banned',
  RATE_LIMITED: 'rate_limited',
  CLIENT_BLOCKED: 'client_blocked', // Login gesperrt, aber kein Account-Ban
  CLIENT_OUTDATED: 'client_outdated', // Client der API ist veraltet (old_version)
  API_ERROR: 'api_error',
  UNKNOWN: 'unknown',
});

const RATE_LIMIT_PATTERN = /temporarily_unavailable|rate.?limit|too_many|too_recent/;
const OK_STATUSES = new Set(['ok', 'success', 'pass']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const objectOrEmpty = (value) => (isObject(value) ? value : {});
const toText = (value) => (value === null || value === undefined ? '' : String(value).trim());
const firstText = (...values) => values.map(toText).find(Boolean) || '';

/** Akzeptiert Sekunden oder ein HTTP-Datum. Gibt 0 zurück, wenn kein brauchbarer Wert vorliegt. */
function parseRetryAfter(value, now = Date.now()) {
  const text = toText(value);
  if (!text) return 0;
  const seconds = Number(text);
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const date = Date.parse(text);
  return Number.isNaN(date) ? 0 : Math.max(0, Math.ceil((date - now) / 1000));
}

/** Liest nur die benötigten Felder. appeal_token bleibt bewusst außen vor und landet nie im Log. */
function readFields(data) {
  const sock = objectOrEmpty(data.sock);
  const exist = objectOrEmpty(data.exist);
  const classification = objectOrEmpty(data.classification);
  const code = objectOrEmpty(data.code);
  const appeal = objectOrEmpty(data.ban_appeal);
  const waits = objectOrEmpty(objectOrEmpty(data.time).waits);

  // sock.reason ist Klartext für Menschen ("Unbekannter Code"), die übrigen Felder sind maschinenlesbar.
  const machineReason = firstText(classification.exist_reason, exist.reason, data.reason);

  return {
    sock,
    exist,
    classification,
    machineReason: machineReason.toLowerCase(),
    existReason: firstText(machineReason, sock.reason).toLowerCase(),
    allExistReasons: [classification.exist_reason, exist.reason, data.reason, sock.reason]
      .map((value) => toText(value).toLowerCase())
      .filter(Boolean),
    codeReason: firstText(classification.code_reason, code.reason).toLowerCase(),
    status: firstText(exist.status, data.status).toLowerCase(),
    hasDetailedFields: Object.keys(exist).length > 0 || Object.keys(classification).length > 0,
    reason: firstText(sock.reason, data.reason),
    banCode: firstText(sock.violation_type, data.violation_type, exist.violation_type),
    permaBan: sock.perma_ban === true || data.perma_ban === true,
    modBan: sock.mod_ban === true || data.mod_ban === true,
    device: firstText(data.wa_old_device_name, sock.wa_old_device_name, objectOrEmpty(data.code).wa_old_device_name,
      objectOrEmpty(data.exist).wa_old_device_name) || 'unknown',
    appealStatus: firstText(appeal.status, data.appeal_status, sock.appeal_status),
    banTimeIso: firstText(appeal.ban_time_iso, data.ban_time_iso, sock.ban_time_iso),
    retryAfterSec: parseRetryAfter(data.retry_after ?? code.retry_after ?? waits.retry_after ?? sock.retry_after),
  };
}

/** Wertet eine JSON-Antwort der API aus. Die Reihenfolge der Prüfungen ist entscheidend. */
function classifyResponse(data) {
  if (!isObject(data)) {
    return { verdict: VERDICT.UNKNOWN, note: 'Antwort ist kein JSON-Objekt' };
  }

  const fields = readFields(data);
  const { sock, classification, existReason, machineReason, allExistReasons, codeReason } = fields;
  const result = (verdict, note = '') => ({ ...fields, verdict, note });
  const anyExistReason = (pattern) => allExistReasons.some((reason) => pattern.test(reason));

  // Der Fallback meldet banned: true, obwohl die Prüfung selbst fehlgeschlagen ist.
  if (sock.is_error_fallback === true || data.is_error_fallback === true || /error_fallback/i.test(fields.banCode)) {
    return result(VERDICT.API_ERROR, 'Error-Fallback der API');
  }

  if (classification.account_banned === true) return result(VERDICT.BANNED);
  if (classification.client_login_blocked === true) return result(VERDICT.CLIENT_BLOCKED);
  if (sock.banned === true || data.banned === true || anyExistReason(/blocked/)) return result(VERDICT.BANNED);

  if (anyExistReason(/old_version/) || codeReason.includes('old_version')) return result(VERDICT.CLIENT_OUTDATED);

  // code.reason allein ist kein Rate-Limit der Prüfung: Auch gebannte Nummern liefern dort
  // regelmäßig temporarily_unavailable. Maßgeblich ist das Ergebnis der Existenz-Prüfung.
  if (anyExistReason(RATE_LIMIT_PATTERN)) return result(VERDICT.RATE_LIMITED);

  if (codeReason.includes('blocked')) return result(VERDICT.CLIENT_BLOCKED);

  // "incorrect" = Nummer existiert und ist nicht gebannt
  if (existReason.includes('incorrect')) return result(VERDICT.NOT_BANNED);
  if (OK_STATUSES.has(fields.status) && !machineReason) return result(VERDICT.NOT_BANNED);

  // Altes Antwortformat ohne exist/classification: { sock: { banned: false, reason: '' } }
  const explicitlyNotBanned = sock.banned === false || data.banned === false;
  if (!fields.hasDetailedFields && !existReason && explicitlyNotBanned) return result(VERDICT.NOT_BANNED);

  if (!existReason && RATE_LIMIT_PATTERN.test(codeReason)) return result(VERDICT.RATE_LIMITED);

  return result(VERDICT.UNKNOWN, 'Kein eindeutiger Beleg für eine Entbannung');
}

function describeRawFields(result) {
  return [
    `status=${result.status || '-'}`,
    `exist=${result.existReason || '-'}`,
    `code=${result.codeReason || '-'}`,
    `banCode=${result.banCode || '-'}`,
    `reason=${result.reason || '-'}`,
  ].join(', ');
}

function describeBan(result) {
  const parts = [`Code ${result.banCode || '-'}: ${result.reason || 'kein Grund angegeben'}`];
  if (result.banTimeIso) parts.push(`seit ${result.banTimeIso}`);
  if (result.appealStatus) parts.push(`Einspruch: ${result.appealStatus}`);
  parts.push(`Permaban: ${result.permaBan ? 'Ja' : 'Nein'}`, `Mod Ban: ${result.modBan ? 'Ja' : 'Nein'}`);
  return parts.join(', ');
}

/** Ein Wert pro inhaltlichem Zustand: Nur wenn er sich ändert, wird die Nummer erneut geloggt. */
const statusKey = (result) =>
  [result.verdict, result.banCode, result.reason, result.appealStatus, result.permaBan, result.modBan].join('|');

function buildUnbanMessage(number, participant, result) {
  return `── *「 Bancheck 」* ──\n\n` +
    `Die Rufnummer *${number}* ist unbanned.\n` +
    (result.sessionId ? `Session: ${result.sessionId}\n` : '') +
    `Permaban: ${result.permaBan ? 'Ja' : 'Nein'}\n` +
    `Mod Ban: ${result.modBan ? 'Ja' : 'Nein'}\n` +
    (result.device && result.device !== 'unknown' ? `Device: ${result.device}\n` : '') + '\n' +
    `@${participant.split('@')[0]}\n` +
    `_/bancheck check_`;
}

/** ntfy-Push als JSON-Body: Header können nur ASCII, so bleiben Umlaute und Emojis heil. */
function buildNtfyPayload(topic, number, result, { test = false } = {}) {
  const lines = [`Rufnummer ${number} ist entbannt.`];
  if (result.sessionId) lines.push(`Session: ${result.sessionId}`);
  if (result.device && result.device !== 'unknown') lines.push(`Gerät (wa_old): ${result.device}`);
  return {
    topic,
    title: `${test ? '[TEST] ' : ''}Entbannt: ${number}${result.sessionId ? ` (${result.sessionId})` : ''}`,
    message: lines.join('\n'),
    tags: ['white_check_mark'],
    priority: 4,
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: Timeout nach ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param db         getBcheckNumbers(), deleteBcheckEntry(number), optional getSessionIdForNumber(number)
 * @param http       axios-kompatibel, nur get(url, config)
 * @param send       (jid, content) => Promise, sendet über den aktuellen Socket
 * @param isOnline   () => boolean
 * @param notify     optional (number, result) => Promise, z. B. ntfy-Push
 * @param log        { info, success, warn, error }
 * @param options    überschreibt DEFAULTS
 */
function createBancheck({ db, http, send, isOnline, log, notify, options = {} }) {
  const config = { ...DEFAULTS, ...options };

  const lastStatus = new Map(); // number -> statusKey
  const lastCheckedAt = new Map(); // number -> Zeitpunkt, damit keine Nummer hinten verhungert
  const announcedAwaitingDelete = new Set(); // bereits gemeldet, aber noch nicht aus der DB entfernt
  const reportedUnknownBanCodes = new Set();

  let running = false;
  let cooldownUntil = 0;
  let firstRunTimer = null;
  let intervalTimer = null;

  async function checkNumber(number) {
    let response;
    try {
      response = await withTimeout(
        http.get(API_URL, {
          params: { number, device: API_DEVICE },
          timeout: config.requestTimeoutMs,
          validateStatus: () => true, // Der Status wird unten ausgewertet, nicht als Exception
        }),
        config.requestTimeoutMs + 5_000,
        'API-Anfrage'
      );
    } catch (err) {
      return { verdict: VERDICT.API_ERROR, note: `Keine Antwort von der API: ${err.message}` };
    }

    const { status, data, headers } = response;
    if (status === 429) {
      return {
        verdict: VERDICT.RATE_LIMITED,
        note: 'HTTP 429',
        retryAfterSec: parseRetryAfter(objectOrEmpty(data).retry_after ?? objectOrEmpty(headers)['retry-after']),
      };
    }
    // 400/422 betreffen nur diese eine Nummer, die API selbst funktioniert.
    if (status === 400 || status === 422) {
      return { verdict: VERDICT.UNKNOWN, note: `HTTP ${status}: ${toText(objectOrEmpty(data).error) || 'Anfrage abgelehnt'}` };
    }
    if (status < 200 || status >= 300) {
      return { verdict: VERDICT.API_ERROR, note: `HTTP ${status}` };
    }
    return classifyResponse(data);
  }

  function logStatusIfChanged(number, result) {
    const key = statusKey(result);
    if (lastStatus.get(number) === key) return;
    lastStatus.set(number, key);

    if (result.verdict === VERDICT.BANNED) {
      log.info(`[BANCHECK] Nummer ${number}: gebannt (${describeBan(result)}).`);
      if (result.banCode && /unbekannt/i.test(result.reason) && !reportedUnknownBanCodes.has(result.banCode)) {
        reportedUnknownBanCodes.add(result.banCode);
        log.warn(`[BANCHECK] Die API kennt Ban-Code ${result.banCode} nicht ("${result.reason}"). Mapping auf dem API-Server ergänzen.`);
      }
    } else if (result.verdict === VERDICT.CLIENT_BLOCKED) {
      log.warn(`[BANCHECK] Nummer ${number}: Login gesperrt, kein Account-Ban. Keine Aktion. (${describeRawFields(result)})`);
    } else if (result.verdict === VERDICT.UNKNOWN) {
      log.warn(`[BANCHECK] Nummer ${number}: unklares Ergebnis, keine Aktion. ${result.note}. (${describeRawFields(result)})`);
    }
  }

  async function removeEntry(number) {
    try {
      await withTimeout(db.deleteBcheckEntry(number), config.operationTimeoutMs, 'DB-Löschen');
      announcedAwaitingDelete.delete(number);
      lastStatus.delete(number);
      lastCheckedAt.delete(number);
      log.success(`[BANCHECK] Eintrag für Nummer ${number} aus DB gelöscht.`);
    } catch (err) {
      log.error(`[BANCHECK] Eintrag für Nummer ${number} nicht gelöscht. Nächster Versuch beim nächsten Durchlauf, ohne erneute Nachricht:`, err.message);
    }
  }

  /** Nur Zusatzinfo: Fehlt sie oder hängt die DB, geht die Meldung ohne Session raus. */
  async function lookupSessionId(number) {
    if (!db.getSessionIdForNumber) return null;
    try {
      return await withTimeout(db.getSessionIdForNumber(number), config.operationTimeoutMs, 'Session-Abfrage');
    } catch (err) {
      log.warn(`[BANCHECK] Session für Nummer ${number} nicht ermittelt:`, err.message);
      return null;
    }
  }

  async function announceUnban({ number, who }, checkResult) {
    const participant = String(who).replace(/@c\.us$/, '@s.whatsapp.net');
    const result = { ...checkResult, sessionId: await lookupSessionId(number) };
    await withTimeout(
      send(SUPPORT_GROUP, { text: buildUnbanMessage(number, participant, result), mentions: [participant] }),
      config.operationTimeoutMs,
      'Nachricht senden'
    );
    log.success(`[BANCHECK] Nachricht für unbanned Nummer ${number} gesendet.`);
    announcedAwaitingDelete.add(number); // Ab jetzt nie wieder senden, auch wenn das Löschen scheitert
    if (notify) {
      // Der Push ist nur Zusatz: Scheitert er, wird trotzdem gelöscht und nichts doppelt gemeldet.
      try {
        await withTimeout(notify(number, result), config.operationTimeoutMs, 'ntfy');
        log.success(`[BANCHECK] ntfy für Nummer ${number} gesendet.`);
      } catch (err) {
        log.warn(`[BANCHECK] ntfy für Nummer ${number} nicht gesendet:`, err.message);
      }
    }
    await removeEntry(number);
  }

  function forgetRemovedNumbers(rows) {
    const current = new Set(rows.map((row) => String(row.number)));
    for (const store of [lastStatus, lastCheckedAt, announcedAwaitingDelete]) {
      for (const entry of store.keys()) {
        if (!current.has(entry)) store.delete(entry);
      }
    }
  }

  /** Noch nie geprüfte Nummern zuerst. Bricht ein Durchlauf ab, kommen die übrigen als Nächstes dran. */
  function inFairOrder(rows) {
    return rows
      .map((row) => ({ number: String(row.number), who: row.who }))
      .sort((a, b) => (lastCheckedAt.get(a.number) || 0) - (lastCheckedAt.get(b.number) || 0));
  }

  async function processNumbers(rows, counts) {
    let consecutiveApiErrors = 0;
    let waitBeforeNextRequest = false;

    for (const entry of inFairOrder(rows)) {
      const { number } = entry;

      if (announcedAwaitingDelete.has(number)) {
        await removeEntry(number);
        continue;
      }

      if (waitBeforeNextRequest) await sleep(config.delayMs);
      if (!isOnline()) return 'Bot offline';
      waitBeforeNextRequest = true;

      try {
        const result = await checkNumber(number);
        lastCheckedAt.set(number, Date.now());
        counts.checked += 1;
        consecutiveApiErrors = result.verdict === VERDICT.API_ERROR ? consecutiveApiErrors + 1 : 0;

        switch (result.verdict) {
          case VERDICT.NOT_BANNED:
            if (!isOnline()) return 'Bot offline';
            await announceUnban(entry, result);
            counts.unbanned += 1;
            break;

          case VERDICT.BANNED:
            counts.banned += 1;
            logStatusIfChanged(number, result);
            break;

          case VERDICT.RATE_LIMITED: {
            counts.unclear += 1;
            if (result.retryAfterSec > 0) {
              cooldownUntil = Date.now() + Math.min(result.retryAfterSec * 1000, config.maxCooldownMs);
            }
            const wait = result.retryAfterSec > 0 ? `, retry_after=${result.retryAfterSec}s` : '';
            return `Rate-Limit bei Nummer ${number}${wait}`;
          }

          case VERDICT.CLIENT_OUTDATED:
            counts.unclear += 1;
            log.warn('[BANCHECK] Die API meldet old_version: Ihr WhatsApp-Client ist veraltet und muss auf dem API-Server aktualisiert werden.');
            return 'API-Client veraltet';

          case VERDICT.API_ERROR:
            counts.unclear += 1;
            log.warn(`[BANCHECK] Nummer ${number}: API-Fehler, keine Aktion. ${result.note}.`);
            if (consecutiveApiErrors >= config.maxConsecutiveApiErrors) {
              return `API ${consecutiveApiErrors}-mal in Folge fehlgeschlagen`;
            }
            break;

          default:
            counts.unclear += 1;
            logStatusIfChanged(number, result);
        }
      } catch (err) {
        counts.unclear += 1;
        log.error(`[BANCHECK] Fehler bei Nummer ${number}, nächster Versuch beim nächsten Durchlauf:`, err.message);
      }
    }
    return null;
  }

  async function run() {
    if (running) {
      log.info('[BANCHECK] Vorheriger Durchlauf läuft noch, dieser wird übersprungen.');
      return;
    }
    const cooldownLeftMs = cooldownUntil - Date.now();
    if (cooldownLeftMs > 0) {
      log.info(`[BANCHECK] Rate-Limit-Pause, noch ${Math.ceil(cooldownLeftMs / 1000)}s. Durchlauf übersprungen.`);
      return;
    }
    if (!isOnline()) return;

    running = true;
    const startedAt = Date.now();
    const counts = { checked: 0, banned: 0, unbanned: 0, unclear: 0 };
    try {
      const rows = (await withTimeout(db.getBcheckNumbers(), config.operationTimeoutMs, 'DB-Abfrage')) || [];
      forgetRemovedNumbers(rows);
      if (rows.length === 0) {
        log.info('[BANCHECK] Keine Nummern in der Datenbank.');
        return;
      }

      const abortReason = await processNumbers(rows, counts);
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      const summary = `${counts.checked}/${rows.length} geprüft: ${counts.banned} gebannt, ${counts.unbanned} entbannt, ${counts.unclear} unklar (${seconds}s)`;
      if (abortReason) {
        log.warn(`[BANCHECK] Durchlauf abgebrochen (${abortReason}). ${summary}`);
      } else {
        log.info(`[BANCHECK] Durchlauf fertig. ${summary}`);
      }
    } catch (err) {
      log.error('[BANCHECK] Fehler beim Durchlauf:', err.message);
    } finally {
      running = false;
    }
  }

  function stop() {
    clearTimeout(firstRunTimer);
    clearInterval(intervalTimer);
    firstRunTimer = null;
    intervalTimer = null;
  }

  function start() {
    stop();
    log.info(`[BANCHECK] Timer gestartet (alle ${config.intervalMs / 60_000} Minuten).`);
    firstRunTimer = setTimeout(run, config.firstRunDelayMs);
    intervalTimer = setInterval(run, config.intervalMs);
  }

  return { run, start, stop };
}

module.exports = { createBancheck, classifyResponse, parseRetryAfter, buildNtfyPayload, VERDICT, API_URL, SUPPORT_GROUP, NTFY_URL };
