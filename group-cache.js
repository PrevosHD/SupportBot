// Baileys fragt vor jeder Gruppennachricht die Teilnehmerliste bei WhatsApp ab.
// Der Cache spart diese Abfrage, wenn mehrere Nachrichten kurz hintereinander in dieselbe Gruppe gehen.

const TTL_MS = 5 * 60_000;

/** @param fetchMetadata (jid) => Promise<GroupMetadata> */
function createGroupCache(fetchMetadata, { ttlMs = TTL_MS } = {}) {
  const entries = new Map(); // jid -> { metadata, expiresAt }
  const pending = new Map(); // jid -> laufende Abfrage

  function get(jid) {
    const entry = entries.get(jid);
    if (entry && entry.expiresAt > Date.now()) return Promise.resolve(entry.metadata);
    if (pending.has(jid)) return pending.get(jid);

    const request = (async () => {
      try {
        const metadata = await fetchMetadata(jid);
        // Wurde die Gruppe währenddessen geändert, ist das Ergebnis womöglich schon veraltet.
        if (pending.get(jid) === request) entries.set(jid, { metadata, expiresAt: Date.now() + ttlMs });
        return metadata;
      } catch {
        return undefined; // Baileys fragt dann selbst ab und meldet den Fehler
      } finally {
        if (pending.get(jid) === request) pending.delete(jid);
      }
    })();
    pending.set(jid, request);
    return request;
  }

  function invalidate(jid) {
    entries.delete(jid);
    pending.delete(jid);
  }

  return { get, invalidate };
}

module.exports = { createGroupCache };
