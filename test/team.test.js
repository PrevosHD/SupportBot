const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeUserJid, getSenderIdentities, isTeamMember } = require('../team');

const TEAM = [
  { id: '4917100@s.whatsapp.net', lid: '111@lid' },
  { id: '4917200@s.whatsapp.net', lid: null }, // In der echten Tabelle hat ein Mitglied keine LID
];

test('normalizeUserJid entfernt Gerät und Agent und vereinheitlicht c.us', () => {
  assert.equal(normalizeUserJid('4917100:12@s.whatsapp.net'), '4917100@s.whatsapp.net');
  assert.equal(normalizeUserJid('4917100_1:12@s.whatsapp.net'), '4917100@s.whatsapp.net');
  assert.equal(normalizeUserJid('111:3@lid'), '111@lid');
  assert.equal(normalizeUserJid('4917100@c.us'), '4917100@s.whatsapp.net');
});

test('normalizeUserJid wandelt LID und Telefonnummer nicht ineinander um', () => {
  assert.notEqual(normalizeUserJid('111@lid'), normalizeUserJid('111@s.whatsapp.net'));
});

test('normalizeUserJid liefert bei ungültigen Werten einen leeren String', () => {
  for (const value of [null, undefined, '', '@lid', '111', 42, {}]) {
    assert.equal(normalizeUserJid(value), '');
  }
});

test('Gruppe: Absender kommt aus participant und participantAlt, nie aus der Gruppen-JID', () => {
  const msg = { key: { remoteJid: '123-456@g.us', participant: '111:2@lid', participantAlt: '4917100@s.whatsapp.net' } };
  assert.deepEqual(getSenderIdentities(msg), ['111@lid', '4917100@s.whatsapp.net']);
});

test('Privatchat: Absender kommt aus remoteJid und remoteJidAlt', () => {
  const msg = { key: { remoteJid: '111@lid', remoteJidAlt: '4917100@s.whatsapp.net' } };
  assert.deepEqual(getSenderIdentities(msg), ['111@lid', '4917100@s.whatsapp.net']);
});

test('Gruppe ohne participant: kein Absender', () => {
  assert.deepEqual(getSenderIdentities({ key: { remoteJid: '123@g.us' } }), []);
  assert.deepEqual(getSenderIdentities({}), []);
});

test('Mitglied wird über die LID erkannt', () => {
  assert.equal(isTeamMember(TEAM, ['111@lid']), true);
});

test('Mitglied wird erkannt, wenn WhatsApp die Telefonnummer statt der LID liefert', () => {
  assert.equal(isTeamMember(TEAM, ['4917100@s.whatsapp.net']), true);
});

test('Mitglied mit gerätespezifischer Kennung in der Tabelle wird erkannt', () => {
  assert.equal(isTeamMember([{ id: '4917300:5@s.whatsapp.net', lid: '333:7@lid' }], ['333@lid']), true);
});

test('Mitglied ohne LID wird über die Telefonnummer erkannt', () => {
  assert.equal(isTeamMember(TEAM, ['4917200@s.whatsapp.net']), true);
});

test('Fremde werden abgewiesen, auch bei gleicher Ziffernfolge auf anderem Server', () => {
  assert.equal(isTeamMember(TEAM, ['999@lid']), false);
  assert.equal(isTeamMember(TEAM, ['111@s.whatsapp.net']), false);
  assert.equal(isTeamMember(TEAM, ['4917100@lid']), false);
});

test('Leere Spalten oder fehlende Absender geben nie Zugriff', () => {
  assert.equal(isTeamMember([{ id: '', lid: null }], ['']), false);
  assert.equal(isTeamMember([{ id: null, lid: null }], []), false);
  assert.equal(isTeamMember(TEAM, []), false);
  assert.equal(isTeamMember(null, ['111@lid']), false);
});
