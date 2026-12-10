import type { Pool, PoolClient } from 'pg';
import type {
  AccessAuditEvent,
  AccessAuditInput,
  AuditFilter,
  EnterpriseSession,
  EnterpriseSessionKey,
  EnterpriseTelemetry,
  FileAuditEvent,
  FileAuditPolicy,
  SessionCloseReason,
} from '../shared/enterprise-operations';
import { usableCatalogConnection } from './catalog-repository';

export interface StoredEnterpriseSession extends EnterpriseSession {
  membershipHash?: string;
}

type SessionStart = EnterpriseSessionKey &
  Pick<EnterpriseSession, 'issuer' | 'subject' | 'connectionId'> & {
    membershipHash?: string;
  };

interface PolicyState {
  revision: number;
  fileAudit: FileAuditPolicy;
}

export interface EnterpriseOperationsStore {
  register(input: SessionStart): Promise<StoredEnterpriseSession | null>;
  find(key: EnterpriseSessionKey): Promise<StoredEnterpriseSession | null>;
  renew(
    key: EnterpriseSessionKey,
    telemetry: EnterpriseTelemetry,
    membershipHash?: string,
  ): Promise<StoredEnterpriseSession | null>;
  requestClose(id: string, issuer: string): Promise<boolean>;
  finish(
    key: EnterpriseSessionKey,
    reason: SessionCloseReason,
  ): Promise<StoredEnterpriseSession | null>;
  listSessions(issuer: string): Promise<{ items: EnterpriseSession[] }>;
  appendAccess(input: AccessAuditInput): Promise<void>;
  listAccess(issuer: string, filter: AuditFilter): Promise<{ items: AccessAuditEvent[] }>;
  readPolicy(): Promise<PolicyState>;
  updatePolicy(expectedRevision: number, policy: FileAuditPolicy): Promise<PolicyState | null>;
  appendFileEvents(
    gatewayId: string,
    events: readonly FileAuditEvent[],
  ): Promise<{ accepted: string[] }>;
  listFileEvents(issuer: string, filter: AuditFilter): Promise<{ items: FileAuditEvent[] }>;
  prune(): Promise<void>;
}

interface SessionRow extends Omit<
  EnterpriseSession,
  | 'startedAt'
  | 'checkedAt'
  | 'leaseUntil'
  | 'closedAt'
  | 'closeRequestedAt'
  | 'fileAuditRevision'
  | 'fileAuditAvailable'
  | 'fileAuditLost'
> {
  startedAt: Date;
  checkedAt: Date;
  leaseUntil: Date;
  closedAt: Date | null;
  closeRequestedAt: Date | null;
  membershipHash: string | null;
  fileAuditRevision: number | null;
  fileAuditAvailable: boolean | null;
  fileAuditLost: string | null;
}

const sessionFields = `
  id, gateway_id AS "gatewayId", issuer, subject_id AS subject, connection_id AS "connectionId",
  started_at AS "startedAt", checked_at AS "checkedAt", lease_until AS "leaseUntil",
  closed_at AS "closedAt", close_requested_at AS "closeRequestedAt", close_reason AS "closeReason",
  terminal_open AS "terminalOpen", transfer_count AS "transferCount", membership_hash AS "membershipHash",
  file_audit_revision AS "fileAuditRevision", file_audit_available AS "fileAuditAvailable",
  file_audit_lost::text AS "fileAuditLost"
`;

const toSession = ({
  startedAt,
  checkedAt,
  leaseUntil,
  closedAt,
  closeRequestedAt,
  membershipHash,
  fileAuditRevision,
  fileAuditAvailable,
  fileAuditLost,
  ...session
}: SessionRow): StoredEnterpriseSession => ({
  ...session,
  startedAt: startedAt.toISOString(),
  checkedAt: checkedAt.toISOString(),
  leaseUntil: leaseUntil.toISOString(),
  closedAt: closedAt?.toISOString() ?? null,
  closeRequestedAt: closeRequestedAt?.toISOString() ?? null,
  ...(membershipHash !== null ? { membershipHash } : {}),
  ...(fileAuditRevision !== null ? { fileAuditRevision } : {}),
  ...(fileAuditAvailable !== null ? { fileAuditAvailable } : {}),
  ...(fileAuditLost !== null ? { fileAuditLost: Number(fileAuditLost) } : {}),
});

const sessionOrNull = (row: SessionRow | undefined) => (row ? toSession(row) : null);

const connectionUsable = (connectionId: string) => `
  EXISTS (
    SELECT 1 FROM openscp_admin.connections c
    WHERE c.id = ${connectionId} AND (${usableCatalogConnection})
  )
`;

const transaction = async <Result>(
  database: Pool,
  run: (client: PoolClient) => Promise<Result>,
) => {
  const client = await database.connect();
  let discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
};

const missingState = () => new Error('Missing Admin operations configuration');

const readPolicy = async (database: Pool | PoolClient): Promise<PolicyState> => {
  const result = await database.query<PolicyState>(
    `
      SELECT c.revision, jsonb_build_object(
        'enabled', p.enabled, 'actions', p.actions, 'outcomes', p.outcomes, 'retentionDays', p.retention_days
      ) AS "fileAudit"
      FROM openscp_admin.configuration c
      CROSS JOIN (SELECT * FROM openscp_admin.file_audit_policies ORDER BY revision DESC LIMIT 1) p
      WHERE c.singleton
    `,
  );
  const row = result.rows[0];
  if (!row) throw missingState();
  return row;
};

const sameValues = (first: readonly string[], second: readonly string[]) =>
  first.length === second.length && first.every((value) => second.includes(value));

const samePolicy = (first: FileAuditPolicy, second: FileAuditPolicy) =>
  first.enabled === second.enabled &&
  first.retentionDays === second.retentionDays &&
  sameValues(first.actions, second.actions) &&
  sameValues(first.outcomes, second.outcomes);

interface FileEventRow extends Omit<
  FileAuditEvent,
  'occurredAt' | 'sizeBytes' | 'sourcePath' | 'targetPath'
> {
  occurredAt: Date;
  sizeBytes: string | null;
  sourcePath: string | null;
  targetPath: string | null;
}

interface AccessEventRow extends Omit<AccessAuditEvent, 'occurredAt'> {
  occurredAt: Date;
}

const toFileEvent = ({
  occurredAt,
  sizeBytes,
  sourcePath,
  targetPath,
  ...event
}: FileEventRow): FileAuditEvent => ({
  ...event,
  occurredAt: occurredAt.toISOString(),
  sizeBytes: sizeBytes === null ? null : Number(sizeBytes),
  ...(sourcePath === null ? {} : { sourcePath }),
  ...(targetPath === null ? {} : { targetPath }),
});

const fileColumns = `
  event_id, operation_id, policy_revision, issuer, subject_id, connection_id, session_id, occurred_at,
  action, side, source_path, target_path, size_bytes, outcome, error_code
`;

const eligibleFileEvents = `
  WITH supplied AS (
    SELECT DISTINCT
      e."eventId" AS event_id, e."operationId" AS operation_id, e."policyRevision" AS policy_revision,
      e."user" ->> 'iss' AS issuer, e."user" ->> 'sub' AS subject_id, e."connectionId" AS connection_id,
      e."sessionId" AS session_id, e."occurredAt" AS occurred_at, e."startedAt" AS operation_started_at, e.action, e.side,
      e."sourcePath" AS source_path, e."targetPath" AS target_path, e."sizeBytes" AS size_bytes,
      e.outcome, e."errorCode" AS error_code
    FROM jsonb_to_recordset($2::jsonb) AS e(
      "eventId" uuid, "operationId" uuid, "policyRevision" integer, "user" jsonb,
      "connectionId" uuid, "sessionId" uuid, "occurredAt" timestamptz, "startedAt" timestamptz, action text, side text,
      "sourcePath" text, "targetPath" text, "sizeBytes" bigint, outcome text, "errorCode" text
    )
  ), unambiguous AS (
    SELECT event_id FROM supplied GROUP BY event_id HAVING count(*) = 1
  ), eligible AS (
    SELECT supplied.*
    FROM supplied JOIN unambiguous USING (event_id)
    JOIN openscp_admin.enterprise_sessions s
      ON s.id = supplied.session_id AND s.gateway_id = $1 AND s.issuer = supplied.issuer
      AND s.subject_id = supplied.subject_id AND s.connection_id = supplied.connection_id
    CROSS JOIN openscp_admin.configuration c
    CROSS JOIN openscp_admin.file_audit_retention retention
    CROSS JOIN (SELECT * FROM openscp_admin.file_audit_policies ORDER BY revision DESC LIMIT 1) latest
    JOIN LATERAL (
      SELECT * FROM openscp_admin.file_audit_policies
      WHERE revision <= supplied.policy_revision ORDER BY revision DESC LIMIT 1
    ) policy ON true
    WHERE c.singleton AND retention.singleton AND latest.enabled AND policy.enabled
      AND supplied.policy_revision <= c.revision
      AND supplied.action = ANY(policy.actions) AND supplied.outcome = ANY(policy.outcomes)
      AND (supplied.outcome <> 'success' OR supplied.error_code IS NULL)
      AND (supplied.side <> 'source' OR supplied.target_path IS NULL)
      AND (supplied.side <> 'destination' OR supplied.source_path IS NULL)
      AND policy.applied_at <= supplied.occurred_at
      AND NOT EXISTS (
        SELECT 1 FROM openscp_admin.file_audit_policies newer
        WHERE newer.revision > policy.revision AND
          (NOT newer.enabled OR newer.applied_at <= supplied.occurred_at)
      )
      AND (
        supplied.operation_started_at IS NULL OR (
          supplied.operation_started_at >= s.started_at
          AND supplied.operation_started_at <= LEAST(s.lease_until, s.closed_at)
          AND supplied.operation_started_at <= supplied.occurred_at
        )
      )
      AND supplied.occurred_at >= s.started_at
      AND supplied.occurred_at <= LEAST(
        transaction_timestamp(),
        LEAST(s.lease_until, s.closed_at) + CASE
          WHEN supplied.outcome = 'cancelled' AND supplied.operation_started_at IS NOT NULL
            THEN interval '10 seconds'
          ELSE interval '0 seconds'
        END
      )
      AND supplied.occurred_at >= retention.discard_before
      AND supplied.occurred_at >= transaction_timestamp() - make_interval(days => latest.retention_days)
  )
`;

const filterValues = (issuer: string, filter: AuditFilter) => [
  issuer,
  filter.from ?? null,
  filter.until ?? null,
  filter.subject ?? null,
  filter.connectionId ?? null,
  filter.action ?? null,
  filter.outcome ?? null,
  filter.operationId ?? null,
  filter.limit ?? 100,
];

export const createPostgresEnterpriseOperations = (database: Pool): EnterpriseOperationsStore => ({
  register: async ({ id, gatewayId, issuer, subject, connectionId, membershipHash }) => {
    const values = [id, gatewayId, issuer, subject, connectionId];
    const inserted = await database.query<SessionRow>(
      `
        INSERT INTO openscp_admin.enterprise_sessions
          (id, gateway_id, issuer, subject_id, connection_id, started_at, checked_at, lease_until, membership_hash)
        SELECT $1, $2, $3, $4, $5, date_trunc('milliseconds', statement_timestamp()),
               date_trunc('milliseconds', statement_timestamp()),
               date_trunc('milliseconds', statement_timestamp()) + interval '60 seconds', $6
        WHERE ${connectionUsable('$5::uuid')}
        ON CONFLICT (id) DO NOTHING
        RETURNING ${sessionFields}
      `,
      [...values, membershipHash ?? null],
    );
    if (inserted.rows[0]) return toSession(inserted.rows[0]);
    const existing = await database.query<SessionRow>(
      `
        SELECT ${sessionFields} FROM openscp_admin.enterprise_sessions
        WHERE id = $1 AND gateway_id = $2 AND issuer = $3 AND subject_id = $4 AND connection_id = $5
          AND closed_at IS NULL AND close_requested_at IS NULL AND lease_until > clock_timestamp()
          AND ${connectionUsable('$5::uuid')}
      `,
      values,
    );
    return sessionOrNull(existing.rows[0]);
  },

  find: async ({ id, gatewayId }) => {
    const result = await database.query<SessionRow>(
      `SELECT ${sessionFields} FROM openscp_admin.enterprise_sessions WHERE id = $1 AND gateway_id = $2`,
      [id, gatewayId],
    );
    return sessionOrNull(result.rows[0]);
  },

  renew: async ({ id, gatewayId }, telemetry, membershipHash) => {
    const { terminalOpen, transferCount, fileAuditRevision, fileAuditAvailable, fileAuditLost } =
      telemetry;
    const result = await database.query<SessionRow>(
      `
        UPDATE openscp_admin.enterprise_sessions s
        SET checked_at = GREATEST(checked_at, date_trunc('milliseconds', statement_timestamp())),
            lease_until = GREATEST(lease_until, date_trunc('milliseconds', statement_timestamp()) + interval '60 seconds'),
            terminal_open = $3, transfer_count = $4, membership_hash = COALESCE($5, membership_hash),
            file_audit_revision = $6, file_audit_available = $7, file_audit_lost = $8
        WHERE id = $1 AND gateway_id = $2 AND closed_at IS NULL AND close_requested_at IS NULL
          AND lease_until > clock_timestamp() AND ${connectionUsable('s.connection_id')}
        RETURNING ${sessionFields}
      `,
      [
        id,
        gatewayId,
        terminalOpen,
        transferCount,
        membershipHash ?? null,
        fileAuditRevision ?? null,
        fileAuditAvailable ?? null,
        fileAuditLost ?? null,
      ],
    );
    return sessionOrNull(result.rows[0]);
  },

  requestClose: async (id, issuer) => {
    const result = await database.query(
      `
        UPDATE openscp_admin.enterprise_sessions
        SET close_requested_at = COALESCE(close_requested_at, clock_timestamp())
        WHERE id = $1 AND issuer = $2 AND closed_at IS NULL AND lease_until > clock_timestamp()
      `,
      [id, issuer],
    );
    return result.rowCount === 1;
  },

  finish: async ({ id, gatewayId }, reason) => {
    const result = await database.query<SessionRow>(
      `
        UPDATE openscp_admin.enterprise_sessions
        SET closed_at = COALESCE(closed_at, clock_timestamp()), close_reason = COALESCE(close_reason, $3),
            terminal_open = false, transfer_count = 0
        WHERE id = $1 AND gateway_id = $2
        RETURNING ${sessionFields}
      `,
      [id, gatewayId, reason],
    );
    return sessionOrNull(result.rows[0]);
  },

  listSessions: async (issuer) => {
    const result = await database.query<SessionRow>(
      `
        SELECT ${sessionFields} FROM openscp_admin.enterprise_sessions
        WHERE issuer = $1 AND COALESCE(closed_at, lease_until) > statement_timestamp() - interval '24 hours'
        ORDER BY (closed_at IS NULL AND lease_until > statement_timestamp()) DESC,
                 CASE WHEN closed_at IS NULL AND lease_until > statement_timestamp()
                   THEN started_at ELSE COALESCE(closed_at, lease_until) END DESC,
                 id DESC
        LIMIT 200
      `,
      [issuer],
    );
    return {
      items: result.rows.map((row) => toSession({ ...row, membershipHash: null })),
    };
  },

  appendAccess: async ({ requestId, issuer, subject, action, outcome, targetId, reason }) => {
    await database.query(
      `
        INSERT INTO openscp_admin.access_audit_events
          (request_id, issuer, subject_id, action, outcome, target_id, reason)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `,
      [requestId, issuer, subject, action, outcome, targetId, reason],
    );
  },

  listAccess: async (issuer, filter) => {
    const result = await database.query<AccessEventRow>(
      `
        SELECT id, occurred_at AS "occurredAt", request_id AS "requestId", issuer, subject_id AS subject,
               action, outcome, target_id AS "targetId", reason
        FROM openscp_admin.access_audit_events
        WHERE issuer = $1
          AND ($2::timestamptz IS NULL OR occurred_at >= $2)
          AND ($3::timestamptz IS NULL OR occurred_at < $3)
          AND ($4::text IS NULL OR subject_id = $4)
          AND ($5::uuid IS NULL OR target_id = $5)
          AND ($6::text IS NULL OR action = $6)
          AND ($7::text IS NULL OR outcome = $7)
          AND $8::uuid IS NULL
        ORDER BY occurred_at DESC, id DESC
        LIMIT $9
      `,
      filterValues(issuer, filter),
    );
    return {
      items: result.rows.map(({ occurredAt, ...event }) => ({
        ...event,
        occurredAt: occurredAt.toISOString(),
      })),
    };
  },

  readPolicy: () => readPolicy(database),

  updatePolicy: (expectedRevision, policy) =>
    transaction(database, async (client) => {
      await client.query(
        'SELECT revision FROM openscp_admin.configuration WHERE singleton FOR UPDATE',
      );
      const current = await readPolicy(client);
      if (current.revision !== expectedRevision) return null;
      if (samePolicy(current.fileAudit, policy)) return current;
      const updated = await client.query<{ revision: number }>(
        'UPDATE openscp_admin.configuration SET revision = revision + 1 WHERE singleton RETURNING revision',
      );
      const revision = updated.rows[0]?.revision;
      if (!revision) throw missingState();
      await client.query(
        `
        INSERT INTO openscp_admin.file_audit_policies (revision, enabled, actions, outcomes, retention_days)
        VALUES ($1, $2, $3, $4, $5)
      `,
        [revision, policy.enabled, policy.actions, policy.outcomes, policy.retentionDays],
      );
      return { revision, fileAudit: policy };
    }),

  appendFileEvents: async (gatewayId, events) => {
    if (events.length === 0) return { accepted: [] };
    return transaction(database, async (client) => {
      await client.query(
        'SELECT revision FROM openscp_admin.configuration WHERE singleton FOR SHARE',
      );
      const values = [gatewayId, JSON.stringify(events)];
      await client.query(
        `
          ${eligibleFileEvents}
          INSERT INTO openscp_admin.file_audit_events (${fileColumns})
          SELECT ${fileColumns} FROM eligible ORDER BY event_id
          ON CONFLICT (event_id) DO NOTHING
        `,
        values,
      );
      const result = await client.query<{ eventId: string }>(
        `
          ${eligibleFileEvents}
          SELECT e.event_id AS "eventId"
          FROM eligible e JOIN openscp_admin.file_audit_events stored ON stored.event_id = e.event_id
          WHERE ROW(e.operation_id, e.policy_revision, e.issuer, e.subject_id, e.connection_id, e.session_id,
                    e.occurred_at, e.action, e.side, e.source_path, e.target_path, e.size_bytes, e.outcome, e.error_code)
                IS NOT DISTINCT FROM
                ROW(stored.operation_id, stored.policy_revision, stored.issuer, stored.subject_id, stored.connection_id,
                    stored.session_id, stored.occurred_at, stored.action, stored.side, stored.source_path,
                    stored.target_path, stored.size_bytes, stored.outcome, stored.error_code)
          ORDER BY e.event_id
        `,
        values,
      );
      return { accepted: result.rows.map(({ eventId }) => eventId) };
    });
  },

  listFileEvents: async (issuer, filter) => {
    const result = await database.query<FileEventRow>(
      `
        SELECT event_id AS "eventId", operation_id AS "operationId", policy_revision AS "policyRevision",
               jsonb_build_object('iss', issuer, 'sub', subject_id) AS "user",
               connection_id AS "connectionId", session_id AS "sessionId", occurred_at AS "occurredAt",
               action, side, source_path AS "sourcePath", target_path AS "targetPath",
               size_bytes::text AS "sizeBytes", outcome, error_code AS "errorCode"
        FROM openscp_admin.file_audit_events
        WHERE issuer = $1
          AND ($2::timestamptz IS NULL OR occurred_at >= $2)
          AND ($3::timestamptz IS NULL OR occurred_at < $3)
          AND ($4::text IS NULL OR subject_id = $4)
          AND ($5::uuid IS NULL OR connection_id = $5)
          AND ($6::text IS NULL OR action = $6)
          AND ($7::text IS NULL OR outcome = $7)
          AND ($8::uuid IS NULL OR operation_id = $8)
        ORDER BY occurred_at DESC, event_id DESC
        LIMIT $9
      `,
      filterValues(issuer, filter),
    );
    return { items: result.rows.map(toFileEvent) };
  },

  prune: () =>
    transaction(database, async (client) => {
      await client.query(
        'SELECT revision FROM openscp_admin.configuration WHERE singleton FOR NO KEY UPDATE',
      );
      await client.query(`
      UPDATE openscp_admin.file_audit_retention retention
      SET discard_before = GREATEST(retention.discard_before, transaction_timestamp() - make_interval(days => policy.retention_days))
      FROM (SELECT retention_days FROM openscp_admin.file_audit_policies ORDER BY revision DESC LIMIT 1) policy
      WHERE retention.singleton
    `);
      await client.query(`
      DELETE FROM openscp_admin.file_audit_events e USING openscp_admin.file_audit_retention r
      WHERE r.singleton AND e.occurred_at < r.discard_before
    `);
      await client.query(`
      DELETE FROM openscp_admin.enterprise_sessions s USING openscp_admin.file_audit_retention r
      WHERE r.singleton AND LEAST(s.lease_until, s.closed_at) < r.discard_before
        AND NOT EXISTS (SELECT 1 FROM openscp_admin.file_audit_events e WHERE e.session_id = s.id)
    `);
    }),
});
