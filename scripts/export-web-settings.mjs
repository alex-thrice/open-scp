import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

const readSettings = (source) => {
  const database = new DatabaseSync(source, { readOnly: true });
  try {
    const rows = database
      .prepare("SELECT key, value FROM settings WHERE key IN ('language', 'appearance')")
      .all();
    const settings = { format: 'openscp-web-settings', version: 1 };
    for (const { key, value } of rows) {
      if (key === 'language' && ['en', 'ru'].includes(value)) settings.language = value;
      if (key === 'appearance') {
        const { theme, density, showHidden } = JSON.parse(value);
        if (
          ['light', 'dark', 'system'].includes(theme) &&
          ['comfortable', 'compact'].includes(density) &&
          typeof showHidden === 'boolean'
        ) {
          settings.appearance = { theme, density, showHidden };
        }
      }
    }
    if (!settings.language && !settings.appearance)
      throw new Error('No saved language or appearance settings found.');
    return settings;
  } finally {
    database.close();
  }
};

const args = process.argv.slice(2);
if (
  args.length === 1 &&
  process.platform === 'win32' &&
  process.env.APPDATA &&
  /\.json$/iu.test(args[0])
)
  args.unshift(join(process.env.APPDATA, 'OpenSCP', 'settings.sqlite'));
const [source, destination] = args;
if (args.length !== 2 || !source || !destination) {
  process.stderr.write(
    'Usage: node scripts/export-web-settings.mjs <settings.sqlite> <new-file.json>\n' +
      'Windows default: node scripts/export-web-settings.mjs <new-file.json>\n',
  );
  process.exitCode = 1;
} else {
  try {
    const settings = readSettings(source);
    writeFileSync(destination, JSON.stringify(settings, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    const message = error instanceof SyntaxError ? 'Invalid appearance settings.' : error.message;
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
