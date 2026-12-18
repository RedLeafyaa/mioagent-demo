// Minimal structured logger. Never log tokens, Authorization headers or secrets.
const DEBUG = process.env.MIRROR_DEBUG === '1' || process.env.DEBUG === '1';

function render(level, message, meta) {
  const stamp = new Date().toISOString();
  let line = `[${stamp}] [${level}] ${message}`;
  if (meta !== undefined) {
    if (meta instanceof Error) {
      line += ` :: ${meta.message}`;
      if (DEBUG && meta.stack) line += `\n${meta.stack}`;
    } else if (typeof meta === 'string') {
      line += ` :: ${meta}`;
    } else {
      try {
        line += ` :: ${JSON.stringify(meta)}`;
      } catch {
        line += ' :: [unserializable meta]';
      }
    }
  }
  return line;
}

export const logger = {
  debug(message, meta) {
    if (DEBUG) console.log(render('debug', message, meta));
  },
  info(message, meta) {
    console.log(render('info', message, meta));
  },
  warn(message, meta) {
    console.warn(render('warn', message, meta));
  },
  error(message, meta) {
    console.error(render('error', message, meta));
  },
};

export function errorText(err) {
  if (!err) return 'unknown error';
  if (err instanceof Error) return err.message;
  return String(err);
}
