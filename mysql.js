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

let connection = null; // Modul-Level-Variable für die Singleton-Verbindung

function normalizeJid(jid) {
    if (!jid || typeof jid !== 'string') return '';
    if (jid.endsWith('@s.whatsapp.net')) return jid;
    if (jid.endsWith('@lid') || jid.endsWith('@c.us')) {
        return jid.replace(/@(lid|c.us)$/, '@s.whatsapp.net');
    }
    if (!jid.includes('@')) return jid + '@s.whatsapp.net';
    return jid;
}

async function connectToDatabase() {
    // Wenn bereits eine Verbindung besteht und aktiv ist, diese zurückgeben
    if (connection) {
        try {
            await connection.ping(); // Teste, ob die Verbindung noch aktiv ist
            return connection;
        } catch (pingError) {
            logErrorMySQL('Bestehende MySQL-Verbindung ist nicht mehr aktiv, versuche neue Verbindung.', pingError.message);
            connection = null; // Setze die ungültige Verbindung zurück
        }
    }

    try {
        const configPath = path.join(__dirname, 'config.json');
        if (!fs.existsSync(configPath)) {
            // Wirft einen Fehler, wenn config.json nicht existiert.
            // Dieser Fehler wird von startBot in index.js gefangen.
            throw new Error(`Konfigurationsdatei nicht gefunden: ${configPath}`);
        }
        const configFile = fs.readFileSync(configPath, 'utf8');
        const dbConfig = JSON.parse(configFile);

        // Erstelle eine neue Verbindung
        const newConnection = await mysql.createConnection({
            host: dbConfig.host,
            user: dbConfig.user,
            password: dbConfig.password,
            database: dbConfig.database,
            // port: dbConfig.port || 3306 // Standard MySQL Port, falls in config.json nicht vorhanden
        });

        connection = newConnection; // Speichere die neue Verbindung
        // Die Erfolgsmeldung ("Mit Datenbank verbunden.") wird in index.js geloggt.
        return connection;
    } catch (err) {
        // Loggt den Fehler hier und wirft ihn dann weiter,
        // damit index.js ihn behandeln und eine entsprechende Meldung ausgeben kann.
        logErrorMySQL('Fehlerdetails beim Verbindungsaufbau.', err.message);
        connection = null; // Stelle sicher, dass bei einem Fehler keine halbe Verbindung gespeichert wird
        throw err; // Fehler weiterwerfen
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
        const conn = await connectToDatabase();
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
        const conn = await connectToDatabase();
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
        const conn = await connectToDatabase();
        const [rows] = await conn.execute('SELECT number, who, time FROM bcheck ORDER BY time ASC');
        return rows;
    } catch (error) {
        logErrorMySQL('Fehler beim Abrufen der Bancheck-Nummern.', error.message);
        throw error;
    }
}

async function deleteBcheckEntry(number) {
    try {
        const conn = await connectToDatabase();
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
    const conn = await connectToDatabase();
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
