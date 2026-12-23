// libsignal schreibt komplette Session-Objekte samt privater Schlüssel per console ins Log.
// Hier bleibt nur der Text der Meldung übrig, die Objekte werden verworfen.

const SESSION_DUMP_PREFIXES = [
  'Closing session:',
  'Opening session:',
  'Removing old closed session:',
  'Session already closed',
];

function redactSessionDumps(target = console) {
  for (const method of ['log', 'info', 'warn', 'error']) {
    const original = target[method].bind(target);
    target[method] = (first, ...rest) => {
      if (SESSION_DUMP_PREFIXES.includes(first)) return original(`${first} [Inhalt ausgeblendet]`);
      return original(first, ...rest);
    };
  }
}

module.exports = { redactSessionDumps };
