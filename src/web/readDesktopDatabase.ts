import type { Database, QueryExecResult } from 'sql.js';
import { appearanceSchema, type Appearance } from '@shared/ipc/workspace';
import { connectionProfileSchema } from '@shared/models/profile-schema';
import { createWebProfile, type WebProfile } from './profiles';

const isDesktopTable = (columns: QueryExecResult | undefined, key: string, value: string) => {
  const [primary, data] = columns?.values ?? [];
  // Порядок полей table_xinfo: cid, name, type, notnull, dflt_value, pk, hidden.
  return (
    columns?.values.length === 2 &&
    primary?.[1] === key &&
    primary[2] === 'TEXT' &&
    primary[5] === 1 &&
    primary[6] === 0 &&
    data?.[1] === value &&
    data[2] === 'TEXT' &&
    data[3] === 1 &&
    data[6] === 0
  );
};

const checkSchema = (database: Database) => {
  database.run('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;');
  const [version, tables, settings, profiles] = database.exec(`
    PRAGMA main.user_version;
    SELECT name FROM main.sqlite_schema
      WHERE type = 'table' AND name IN ('settings', 'profiles') AND rootpage > 0 LIMIT 2;
    PRAGMA main.table_xinfo('settings');
    PRAGMA main.table_xinfo('profiles');
  `);
  const schemaVersion = version?.values[0]?.[0];
  if (
    typeof schemaVersion !== 'number' ||
    schemaVersion < 1 ||
    schemaVersion > 4 ||
    tables?.values.length !== 2 ||
    !isDesktopTable(settings, 'key', 'value') ||
    !isDesktopTable(profiles, 'id', 'metadata')
  )
    throw new Error('Unsupported OpenSCP database.');

  const checks = database.exec(
    "PRAGMA main.quick_check('settings'); PRAGMA main.quick_check('profiles');",
  );
  if (checks.length !== 2 || checks.some((check) => check.values[0]?.[0] !== 'ok'))
    throw new Error('Damaged OpenSCP database.');
};

const parseJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

export const readDesktopDatabase = (database: Database) => {
  checkSchema(database);
  let language: 'ru' | 'en' | undefined;
  let appearance: Appearance | undefined;
  const settings = database.exec(`
    SELECT key, value FROM main.settings
      WHERE key IN ('language', 'appearance') AND length(value) <= 4096 LIMIT 2
  `);
  for (const [key, value] of settings[0]?.values ?? []) {
    if (key === 'language' && (value === 'ru' || value === 'en')) language = value;
    if (key === 'appearance') appearance = appearanceSchema.safeParse(parseJson(value)).data;
  }

  const profiles: WebProfile[] = [];
  let skipped = 0;
  let passwordRequired = 0;
  const rows = database.prepare(`
    SELECT p.id, CASE
      WHEN length(p.metadata) > 1048576 OR NOT json_valid(p.metadata) THEN NULL
      WHEN json_extract(p.metadata, '$.kind') IN ('sftp', 'scp', 'ftp', 'webdav', 's3') THEN p.metadata
    END, g.value
    FROM main.profiles AS p
    LEFT JOIN main.settings AS g ON g.key = 'group:' || p.id AND length(g.value) <= 100
    LIMIT 1001
  `);
  try {
    while (rows.step()) {
      if (profiles.length + skipped >= 1000) throw new Error('Too many OpenSCP profiles.');
      const [id, metadata, group] = rows.get();
      const profile = connectionProfileSchema.safeParse(parseJson(metadata)).data;
      const item =
        profile && profile.id === id
          ? createWebProfile(profile, typeof group === 'string' ? group : '')
          : undefined;
      if (!item) {
        skipped++;
        continue;
      }
      if (profile && 'authentication' in profile && profile.authentication.method !== 'password')
        passwordRequired++;
      profiles.push(item);
    }
  } finally {
    rows.free();
  }
  return { language, appearance, profiles, skipped, passwordRequired };
};
