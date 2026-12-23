// Meldet einen längeren Ausfall genau einmal und danach, dass der Bot wieder online ist.
// Kurze Abbrüche mit schnellem Reconnect sind normal und lösen nichts aus.

const DELAY_MS = 15 * 60_000;

/** @param send (text) => Promise */
function createOutageAlert({ send, warn, delayMs = DELAY_MS }) {
  let timer = null;
  let alerted = false;

  async function deliver(text) {
    try {
      await send(text);
    } catch (err) {
      warn('[ALARM] Meldung nicht gesendet:', err.message);
    }
  }

  function alert(text) {
    clearTimeout(timer);
    timer = null;
    if (alerted) return;
    alerted = true;
    deliver(text);
  }

  /** Bei jedem Verbindungsabbruch. Weitere Abbrüche im selben Ausfall verlängern die Frist nicht. */
  function down(reason) {
    if (alerted || timer) return;
    timer = setTimeout(
      () => alert(`Support-Bot ist seit ${Math.round(delayMs / 60_000)} Minuten offline (${reason}).`),
      delayMs
    );
  }

  /** Abgemeldet: Der Bot kommt nicht von allein zurück, deshalb sofort melden. */
  function loggedOut() {
    alert('Support-Bot wurde von WhatsApp abgemeldet. Bitte den QR-Code neu scannen.');
  }

  function up() {
    clearTimeout(timer);
    timer = null;
    if (!alerted) return;
    alerted = false;
    deliver('Support-Bot ist wieder online.');
  }

  function stop() {
    clearTimeout(timer);
    timer = null;
  }

  return { down, loggedOut, up, stop };
}

module.exports = { createOutageAlert };
