// Erkennt, wer eine Nachricht geschickt hat, und ob diese Person im Team ist.
//
// WhatsApp adressiert Absender entweder per Telefonnummer (@s.whatsapp.net) oder per LID (@lid).
// Baileys legt die jeweils andere Kennung in participantAlt (Gruppe) bzw. remoteJidAlt (Privatchat) ab.
// Die Tabelle team kennt beide Formen: id = Telefonnummer, lid = LID.

/** Entfernt Geräte- und Agent-Anteil, z. B. 4917:12@s.whatsapp.net -> 4917@s.whatsapp.net. */
function normalizeUserJid(jid) {
  if (typeof jid !== 'string') return '';
  const [userPart, server] = jid.trim().toLowerCase().split('@');
  if (!userPart || !server) return '';
  const user = userPart.split(':')[0].split('_')[0];
  if (!user) return '';
  return `${user}@${server === 'c.us' ? 's.whatsapp.net' : server}`;
}

/** Alle Kennungen des Absenders, die primäre zuerst. Leer, wenn kein Absender bestimmbar ist. */
function getSenderIdentities(msg) {
  const key = msg?.key || {};
  const inGroup = typeof key.remoteJid === 'string' && key.remoteJid.endsWith('@g.us');
  const candidates = inGroup
    ? [key.participant, key.participantAlt]
    : [key.remoteJid, key.remoteJidAlt];
  return [...new Set(candidates.map(normalizeUserJid).filter(Boolean))];
}

/** Treffer über team.lid oder team.id. Leere Spalten (NULL) passen nie auf einen Absender. */
function isTeamMember(teamRows, senderIdentities) {
  if (!Array.isArray(teamRows) || !senderIdentities?.length) return false;
  const sender = new Set(senderIdentities);
  return teamRows.some((member) =>
    [member.lid, member.id].some((jid) => {
      const normalized = normalizeUserJid(jid);
      return normalized !== '' && sender.has(normalized);
    })
  );
}

module.exports = { normalizeUserJid, getSenderIdentities, isTeamMember };
