// c:\Users\nando\Desktop\Baileys\mysql.js
const mysql = require('mysql2/promise');
const fs = require('fs');
const path = require('path');

// Farbkonstanten für die Konsole (optional, für konsistentes Logging innerhalb dieses Moduls)
const RESET = "\x1b[0m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m"; // Für Erfolgsmeldungen im MySQL-Modul

// Minimaler Logger für MySQL-Modul-Fehler
const logErrorMySQL = (message, error) => console.error(`${RED}[MySQL ERROR] ${message}${RESET}`, error || '');
const logSuccessMySQL = (message) => console.log(`${GREEN}[MySQL SUCCESS] ${message}${RESET}`);

let pool = null; // Wird beim ersten Zugriff angelegt. Der Pool ersetzt abgerissene Verbindungen selbst.

function normalizeJid(jid) {
    if (!jid || typeof jid !== 'string') return '';
    if (jid.endsWith('@s.whatsapp.net')) return jid;
    if (jid.endsWith('@lid') || jid.endsWith('@c.us')) {
        return jid.replace(/@(lid|c.us)$/, '@s.whatsapp.net');
    }
    if (!jid.includes('@')) return jid + '@s.whatsapp.net';
    return jid;
}

function getPool() {
    if (pool) return pool;

    const configPath = path.join(__dirname, 'config.json');
    if (!fs.existsSync(configPath)) {
        // Wird von startBot in index.js gefangen.
        throw new Error(`Konfigurationsdatei nicht gefunden: ${configPath}`);
    }
    const dbConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));

    pool = mysql.createPool({
        host: dbConfig.host,
        user: dbConfig.user,
        password: dbConfig.password,
        database: dbConfig.database,
        connectionLimit: 3,
        connectTimeout: 10_000,
        enableKeepAlive: true,
    });
    return pool;
}

/** Prüft, ob die Datenbank erreichbar ist, und gibt den Pool zurück. */
async function connectToDatabase() {
    try {
        const db = getPool();
        const conn = await db.getConnection();
        try {
            await conn.ping();
        } finally {
            conn.release();
        }
        return db;
    } catch (err) {
        logErrorMySQL('Fehlerdetails beim Verbindungsaufbau.', err.message);
        throw err;
    }
}

async function logBotActivity(logData) {
    const {
        session_name,
        bot_jid = null,
        event_type,
        bot_script_start_time_ms = null,
        db_connection_duration_ms = null,
        total_startup_duration_ms = null, // Neues Feld
        outcome = null,
        message = null
    } = logData;

    try {
        const conn = getPool();
        const sql = `
            INSERT INTO bot_activity_log 
            (session_name, bot_jid, event_type, bot_script_start_time_ms, db_connection_duration_ms, total_startup_duration_ms, outcome, message)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const [result] = await conn.execute(sql, [
            session_name, bot_jid, event_type, bot_script_start_time_ms, db_connection_duration_ms, total_startup_duration_ms, outcome, message
        ]);
        // Optional: Erfolgsmeldung für das Logging selbst, kann bei vielen Logs störend sein.
        // logSuccessMySQL(`Bot-Aktivität '${event_type}' für Session '${session_name}' geloggt. ID: ${result.insertId}`);
        return result;
    } catch (error) {
        logErrorMySQL(`Fehler beim Loggen der Bot-Aktivität '${event_type}' für Session '${session_name}'.`, error.message);
        // Fehler hier nicht weiterwerfen, um den Hauptprozess nicht zu stören, es sei denn, Logging ist absolut kritisch.
    }
}

async function getTeamData() {
    try {
        const conn = getPool();
        // Nutzt die in config.json gesetzte DB (bocchibot2), kein hartes bocchibot-Schema
        const [rows] = await conn.execute('SELECT * FROM team');
        // logSuccessMySQL('Team-Daten erfolgreich abgerufen.'); // Optional: Erfolgsmeldung
        return rows;
    } catch (error) {
        logErrorMySQL('Fehler beim Abrufen der Team-Daten.', error.message);
        throw error; // Fehler weiterwerfen, damit er im aufrufenden Code behandelt werden kann
    }
}

// Bancheck-Funktionen
async function getBcheckNumbers() {
    try {
        const conn = getPool();
        const [rows] = await conn.execute('SELECT number, who, time FROM bcheck ORDER BY time ASC');
        return rows;
    } catch (error) {
        logErrorMySQL('Fehler beim Abrufen der Bancheck-Nummern.', error.message);
        throw error;
    }
}

async function deleteBcheckEntry(number) {
    try {
        const conn = getPool();
        const [result] = await conn.execute('DELETE FROM bcheck WHERE number = ?', [number]);
        logSuccessMySQL(`Bancheck-Eintrag für Nummer ${number} gelöscht.`);
        return result;
    } catch (error) {
        logErrorMySQL(`Fehler beim Löschen des Bancheck-Eintrags für Nummer ${number}.`, error.message);
        throw error;
    }
}

// isBocchiBot wird von jedem laufenden kebab-Bot jede Minute gepflegt (sessionId -> botnummer).
async function getSessionIdForNumber(number) {
    const conn = getPool();
    const [rows] = await conn.execute(
        'SELECT id FROM isBocchiBot WHERE botnummer = ? ORDER BY timestamp DESC LIMIT 1',
        [`${number}@s.whatsapp.net`]
    );
    return rows[0]?.id || null;
}


module.exports = {
    connectToDatabase,
    logBotActivity,
    getTeamData, // Die neue Funktion exportieren
    normalizeJid,
    getBcheckNumbers,
    deleteBcheckEntry,
    getSessionIdForNumber,
};
