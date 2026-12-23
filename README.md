# WhatsApp Support Bot

Ein WhatsApp-Bot basierend auf [Baileys](https://github.com/WhiskeySockets/Baileys), der Team-Mitglieder über eine MySQL-Datenbank verwaltet und Support-Anfragen bearbeitet.

## 📋 Inhaltsverzeichnis

- [Features](#-features)
- [Voraussetzungen](#-voraussetzungen)
- [Installation](#-installation)
- [Konfiguration](#-konfiguration)
- [Datenbank-Setup](#-datenbank-setup)
- [Bot starten](#-bot-starten)
- [QR-Code scannen](#-qr-code-scannen)
- [Verwendung](#-verwendung)
- [Bancheck](#-bancheck)
- [Tests](#-tests)
- [Troubleshooting](#-troubleshooting)

## ✨ Features

- ✅ WhatsApp-Bot mit Multi-Device-Unterstützung
- ✅ Team-Mitglieder-Verwaltung über MySQL-Datenbank
- ✅ LID (Linked ID) Support für moderne WhatsApp-Accounts
- ✅ QR-Code-Generierung für einfache Anmeldung
- ✅ Automatische Reconnect-Logik
- ✅ Logging aller Bot-Aktivitäten in der Datenbank
- ✅ Farbiges Console-Logging für bessere Übersicht

## 📦 Voraussetzungen

- **Node.js** (Version 16 oder höher empfohlen)
- **npm** oder **yarn**
- **MySQL-Datenbank** (Version 5.7 oder höher)
- **WhatsApp-Account** zum Verknüpfen

## 🚀 Installation

1. **Repository klonen:**
```bash
git clone https://github.com/PrevosHD/SupportBot.git
cd SupportBot
```

2. **Dependencies installieren:**
```bash
npm install
```

## ⚙️ Konfiguration

### 1. Datenbank-Konfiguration erstellen

Kopiere die Template-Datei und passe sie an:

```bash
cp config.json.template config.json
```

Bearbeite `config.json` mit deinen Datenbank-Zugangsdaten:

```json
{
  "host": "127.0.0.1",
  "user": "dein_db_user",
  "password": "dein_db_passwort",
  "database": "dein_datenbankname"
}
```

### Ausfall-Alarm (optional)

Mit `"alertNtfyTopic": "dein-geheimer-topic"` in `config.json` meldet der Bot per [ntfy](https://ntfy.sh), wenn WhatsApp ihn abgemeldet hat, wenn er länger als 15 Minuten offline ist und wenn er wieder online ist. Ohne den Eintrag wird nichts gesendet. Topics auf ntfy.sh sind öffentlich lesbar, wähle also einen nicht erratbaren Namen.

### 2. Server-Konfiguration (optional)

Falls du Daten an einen externen Server senden möchtest:

```bash
cp tools/sendData.js.template tools/sendData.js
```

Bearbeite `tools/sendData.js` und trage deine Server-URL ein.

## 🗄️ Datenbank-Setup

Der Bot benötigt eine MySQL-Datenbank mit folgenden Tabellen:

### 1. Team-Tabelle erstellen

Diese Tabelle speichert alle Team-Mitglieder:

```sql
CREATE TABLE `team` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `lid` VARCHAR(255) NOT NULL UNIQUE,
  `name` VARCHAR(255) NOT NULL,
  `role` VARCHAR(100) DEFAULT 'member',
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

**Wichtige Spalten:**
- `id`: Eindeutige ID (Auto-Increment)
- `lid`: **WhatsApp LID** des Team-Mitglieds (z.B. `123456789@lid`)
- `name`: Name des Team-Mitglieds
- `role`: Rolle (z.B. `admin`, `moderator`, `member`)
- `created_at`: Zeitstempel der Erstellung

### 2. Bot-Activity-Tabelle erstellen

Diese Tabelle loggt alle Bot-Aktivitäten:

```sql
CREATE TABLE `bot_activity` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `sessionid` VARCHAR(100) NOT NULL,
  `botnumber` VARCHAR(50) NOT NULL,
  `time` BIGINT NOT NULL,
  `reason` TEXT,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

### 3. Team-Mitglieder hinzufügen

Füge Team-Mitglieder mit ihrer WhatsApp-LID hinzu:

```sql
INSERT INTO `team` (`lid`, `name`, `role`) VALUES
('123456789@lid', 'Max Mustermann', 'admin'),
('987654321@lid', 'Erika Musterfrau', 'moderator');
```

**Wie bekomme ich die LID?**
- Starte den Bot mit `DEBUG_JID=1 node index.js`
- Lass das Team-Mitglied eine Nachricht schreiben
- Die LID wird in der Console angezeigt (z.B. `123456789@lid`)

## 🎯 Bot starten

### Standard-Start:
```bash
node index.js
```

### Mit Debug-Modus (zeigt alle JID-Felder):
```bash
DEBUG_JID=1 node index.js
```

### Mit PM2 (für Produktiv-Umgebung):
```bash
npm install -g pm2
pm2 start index.js --name "support-bot"
pm2 save
pm2 startup
```

## 📱 QR-Code scannen

1. **Bot starten** - Der Bot generiert automatisch einen QR-Code
2. **QR-Code finden** - Der QR-Code wird gespeichert unter: `qrcode/Support.png`
3. **Mit WhatsApp scannen:**
   - Öffne WhatsApp auf deinem Handy
   - Gehe zu **Einstellungen** → **Verknüpfte Geräte**
   - Tippe auf **Gerät verknüpfen**
   - Scanne den QR-Code aus `qrcode/Support.png`

**Hinweis:** Der QR-Code ist nur 60 Sekunden gültig. Falls er abläuft, startet der Bot automatisch neu und generiert einen neuen QR-Code.

## 📖 Verwendung

### Commands

Der Bot verwendet das Präfix `-` für Commands:

- `-ping` - Testet ob der Bot online ist
- Weitere Commands können in `index.js` hinzugefügt werden

### Team-Prüfung

Der Bot prüft automatisch, ob ein Absender ein Team-Mitglied ist:

```javascript
const senderIdentities = getSenderIdentities(msg);
const allowed = isTeamMember(await db.getTeamData(), senderIdentities);
```

WhatsApp adressiert Absender mal per LID, mal per Telefonnummer. Deshalb zählt ein Treffer in `team.lid` oder `team.id` (Telefonnummer als JID, z. B. `4917...@s.whatsapp.net`). Die Logik steht in `team.js`.

## 🚫 Bancheck

Der Bot prüft alle 5 Minuten die Nummern aus der Tabelle `bcheck` über `bcheck.bocchi.network`, pro Nummer eine Anfrage im Abstand von 30 Sekunden. Die Logik steht in `bancheck.js`.

```sql
CREATE TABLE `bcheck` (
  `number` VARCHAR(255) NOT NULL PRIMARY KEY,
  `who` VARCHAR(255) NOT NULL,
  `time` DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

| Ergebnis der API | Woran erkannt | Was der Bot tut |
|---|---|---|
| Nicht gebannt | `exist`-Grund `incorrect` oder Status `ok`, ohne Widerspruch | Meldung in die Support-Gruppe, danach Eintrag löschen |
| Gebannt | `classification.account_banned`, `sock.banned` oder Grund `blocked` | Nichts, nur Log bei Änderung von Code, Grund oder Einspruch |
| Login gesperrt | `classification.client_login_blocked` oder Code-Grund `blocked` | Nichts, Warnung im Log |
| Rate-Limit | `temporarily_unavailable` & Co. bei `exist`, oder HTTP 429 | Durchlauf abbrechen, `retry_after` abwarten |
| Client veraltet | `old_version` | Durchlauf abbrechen, Warnung im Log |
| API-Fehler | Error-Fallback, HTTP-Fehler, keine Antwort | Nichts, nach 2 Fehlern in Folge Durchlauf abbrechen |
| Unklar | alles andere, z. B. neue Codes | Nichts, Warnung mit den Rohwerten im Log |

Neue Ban-Codes und Einspruch-Status brauchen keine Code-Änderung, sie werden so übernommen, wie die API sie liefert. Meldet die API „Unbekannter Code“, steht einmal pro Code ein Hinweis im Log. Die Bezeichnung selbst gehört in das Mapping auf dem API-Server.

## 🧪 Tests

```bash
npm test
```

Die Tests brauchen weder WhatsApp noch die Datenbank. `test/index.test.js` startet das echte `index.js` mit Attrappen in einem Temp-Verzeichnis, die echte Session in `auth_info/` bleibt unberührt.

## 🔧 Troubleshooting

### Problem: Log meldet „Eine andere Instanz nutzt Session“ (Code 440)
**Lösung:**
- Der Bot läuft vermutlich doppelt, z. B. unter PM2 und zusätzlich per `node index.js`. Prüfe das mit `pm2 ls` und `ps aux | grep index.js` und beende die überzählige Instanz.
- Die Session bleibt erhalten, der Bot versucht es alle 5 Minuten erneut. Zwei Instanzen werfen sich dabei immer wieder gegenseitig raus.


### Problem: "Konfigurationsdatei nicht gefunden"
**Lösung:** Erstelle `config.json` aus der Template-Datei (siehe [Konfiguration](#-konfiguration))

### Problem: "Connection to database failed"
**Lösung:** 
- Prüfe deine Datenbank-Zugangsdaten in `config.json`
- Stelle sicher, dass MySQL läuft
- Prüfe ob die Datenbank existiert

### Problem: QR-Code wird nicht generiert
**Lösung:**
- Lösche den Ordner `auth_info/Support`
- Starte den Bot neu
- Ein neuer QR-Code wird generiert

### Problem: Bot erkennt Team-Mitglieder nicht
**Lösung:**
- Starte den Bot mit `DEBUG_JID=1 node index.js`
- Lass das Team-Mitglied eine Nachricht schreiben
- Kopiere die angezeigte LID (z.B. `123456789@lid`)
- Füge die LID in die Datenbank ein (siehe [Datenbank-Setup](#-datenbank-setup))

## 📝 Lizenz

ISC

## 🤝 Contributing

Pull Requests sind willkommen! Für größere Änderungen öffne bitte zuerst ein Issue.

## 📧 Support

Bei Fragen oder Problemen öffne ein [Issue](https://github.com/PrevosHD/SupportBot/issues) auf GitHub.

