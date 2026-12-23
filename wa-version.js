// Ermittelt die WhatsApp-Web-Version. Ohne Zeitlimit könnte eine hängende Abfrage
// den Reconnect minutenlang blockieren, deshalb: Zeitlimit, Cache und immer ein Rückfallwert.

const CACHE_MS = 6 * 60 * 60_000;
const TIMEOUT_MS = 5_000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout nach ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param sources  Funktionen in der Reihenfolge der Bevorzugung, je () => Promise<{ version, isLatest }>
 */
function createVersionResolver({ sources, warn, cacheMs = CACHE_MS, timeoutMs = TIMEOUT_MS }) {
  let cached = null; // zuletzt erfolgreich ermittelte Version
  let fetchedAt = 0;

  /** Gibt undefined zurück, wenn nie eine Version ermittelt wurde. Dann gilt der Standard von Baileys. */
  async function get() {
    if (cached && Date.now() - fetchedAt < cacheMs) return cached;

    for (const source of sources) {
      try {
        const { version, isLatest, error } = await withTimeout(source(), timeoutMs);
        if (isLatest) {
          cached = version;
          fetchedAt = Date.now();
          return cached;
        }
        warn('WhatsApp-Web-Version nicht ermittelbar, nächste Quelle:', error?.message);
      } catch (err) {
        warn('WhatsApp-Web-Version nicht ermittelbar, nächste Quelle:', err.message);
      }
    }
    return cached || undefined;
  }

  /** Nach Code 405 (Version abgelehnt): beim nächsten Start frisch abfragen. */
  function invalidate() {
    fetchedAt = 0;
  }

  return { get, invalidate };
}

module.exports = { createVersionResolver };
