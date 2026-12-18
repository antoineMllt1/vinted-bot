// Journal minimal : une ligne horodatée par événement, niveau réglable par LOG_LEVEL.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

export function createLogger(level = 'info', sink = console) {
  const min = LEVELS[level] ?? LEVELS.info;
  const emit = (name, method) => (...args) => {
    if (LEVELS[name] < min) return;
    sink[method](`${stamp()} ${name.toUpperCase().padEnd(5)}`, ...args);
  };
  return {
    level,
    debug: emit('debug', 'log'),
    info: emit('info', 'log'),
    warn: emit('warn', 'warn'),
    error: emit('error', 'error'),
  };
}

/** Masque un secret pour l'afficher sans le divulguer. */
export function redact(secret) {
  if (!secret) return '(vide)';
  const s = String(secret);
  return s.length <= 12 ? '***' : `${s.slice(0, 6)}…${s.slice(-4)} (${s.length} car.)`;
}

/**
 * File d'attente : les tâches passées à la fonction renvoyée tournent une par une, dans l'ordre.
 * Les salons de réglages la partagent pour que deux clics simultanés n'écrasent pas config.json.
 */
export function serialQueue() {
  let chain = Promise.resolve();
  return (task) => {
    const run = chain.then(task);
    chain = run.catch(() => {});
    return run;
  };
}

export const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', done);
      clearTimeout(t);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
