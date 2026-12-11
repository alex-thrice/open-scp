import { z } from 'zod';

const id = z.uuid();
const instant = z.iso.datetime();
const issuer = z.string().min(1).max(2048);
const subject = z.string().min(1).max(512);
const code = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,96}$/u)
  .nullable();

export const sessionCloseReasonSchema = z.enum([
  'closed',
  'revoked',
  'expired',
  'logout',
  'manual',
  'lost',
]);

const telemetry = {
  terminalOpen: z.boolean(),
  transferCount: z.number().int().min(0).max(1000),
  fileAuditRevision: z.number().int().positive().optional(),
  fileAuditAvailable: z.boolean().optional(),
  fileAuditLost: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
};

export const enterpriseTelemetrySchema = z.strictObject(telemetry);
export const enterpriseSessionKeySchema = z.strictObject({ id, gatewayId: id });

export const enterpriseSessionSchema = z.object({
  ...enterpriseSessionKeySchema.shape,
  issuer,
  subject,
  connectionId: id,
  startedAt: instant,
  checkedAt: instant,
  leaseUntil: instant,
  closedAt: instant.nullable(),
  closeRequestedAt: instant.nullable(),
  closeReason: sessionCloseReasonSchema.nullable(),
  ...telemetry,
});

export const enterpriseSessionListSchema = z.object({
  items: z.array(enterpriseSessionSchema.omit({ gatewayId: true })),
});

export const startEnterpriseSessionSchema = enterpriseSessionKeySchema.extend({ connectionId: id });
export const renewEnterpriseSessionSchema = enterpriseSessionKeySchema.extend(telemetry);
export const finishEnterpriseSessionSchema = enterpriseSessionKeySchema.extend({
  reason: sessionCloseReasonSchema,
});
export const enterpriseLeaseSchema = z.discriminatedUnion('active', [
  z.object({ active: z.literal(true), validForMs: z.number().int().positive().max(60000) }),
  z.object({ active: z.literal(false), reason: sessionCloseReasonSchema }),
]);

export const accessAuditActionSchema = z.enum([
  'login',
  'logout',
  'connect',
  'disconnect',
  'access_denied',
  'catalog_change',
  'assignment_change',
  'policy_change',
  'terminate_session',
  'audit_read',
  'directory_change',
]);
const accessAuditOutcome = z.enum(['success', 'denied', 'error']);

export const accessAuditInputSchema = z.strictObject({
  requestId: id,
  issuer,
  subject: subject.nullable(),
  action: accessAuditActionSchema,
  outcome: accessAuditOutcome,
  targetId: id.nullable(),
  reason: code,
});
export const accessAuditEventSchema = z.object({
  ...accessAuditInputSchema.shape,
  id,
  occurredAt: instant,
});
export const accessAuditListSchema = z.object({ items: z.array(accessAuditEventSchema) });

export const fileAuditActionSchema = z.enum([
  'upload',
  'download',
  'rename',
  'move',
  'copy',
  'delete',
  'mkdir',
  'overwrite',
  'list',
]);
export const fileAuditOutcomeSchema = z.enum(['success', 'error', 'cancelled']);

const unique = <Value>(values: Value[]) => new Set(values).size === values.length;

export const fileAuditPolicySchema = z
  .strictObject({
    enabled: z.boolean(),
    actions: z.array(fileAuditActionSchema).max(10).refine(unique),
    outcomes: z.array(fileAuditOutcomeSchema).max(3).refine(unique),
    retentionDays: z.number().int().min(1).max(3650),
  })
  .refine((policy) => !policy.enabled || (policy.actions.length > 0 && policy.outcomes.length > 0));

export const defaultFileAuditPolicy = {
  enabled: false,
  actions: ['upload', 'download', 'rename', 'move', 'copy', 'delete', 'mkdir', 'overwrite'],
  outcomes: ['success', 'error', 'cancelled'],
  retentionDays: 30,
} satisfies FileAuditPolicy;

const revision = z.number().int().positive();
export const fileAuditConfigurationSchema = z.object({
  revision,
  fileAudit: fileAuditPolicySchema,
});
export const updateFileAuditPolicySchema = z.strictObject({
  revision,
  fileAudit: fileAuditPolicySchema,
});

const filePath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      ![...value].some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ),
  );
export const fileAuditEventSchema = z
  .strictObject({
    eventId: id,
    operationId: id,
    policyRevision: revision,
    user: z.strictObject({ iss: issuer, sub: subject }),
    connectionId: id,
    sessionId: id,
    startedAt: instant.optional(),
    occurredAt: instant,
    action: fileAuditActionSchema,
    side: z.enum(['both', 'source', 'destination']),
    sourcePath: filePath.optional(),
    targetPath: filePath.optional(),
    sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    outcome: fileAuditOutcomeSchema,
    errorCode: code,
  })
  .refine(
    (event) =>
      (!event.startedAt || Date.parse(event.startedAt) <= Date.parse(event.occurredAt)) &&
      (event.side !== 'source' || event.targetPath === undefined) &&
      (event.side !== 'destination' || event.sourcePath === undefined),
  );
export const fileAuditListSchema = z.object({ items: z.array(fileAuditEventSchema) });
export const fileAuditBatchSchema = z.strictObject({
  gatewayId: id,
  events: z.array(fileAuditEventSchema).min(1).max(50),
});
export const fileAuditSingleSchema = z.strictObject({ gatewayId: id, event: fileAuditEventSchema });
export const fileAuditAcknowledgementSchema = z.object({ accepted: z.array(id) });

export const auditFilterSchema = z
  .strictObject({
    from: instant.optional(),
    until: instant.optional(),
    subject: subject.optional(),
    connectionId: id.optional(),
    action: z.union([accessAuditActionSchema, fileAuditActionSchema]).optional(),
    outcome: z.union([accessAuditOutcome, fileAuditOutcomeSchema]).optional(),
    operationId: id.optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .refine(({ from, until }) => !from || !until || Date.parse(from) < Date.parse(until));

export type SessionCloseReason = z.infer<typeof sessionCloseReasonSchema>;
export type EnterpriseSession = z.infer<typeof enterpriseSessionSchema>;
export type EnterpriseSessionKey = z.infer<typeof enterpriseSessionKeySchema>;
export type EnterpriseTelemetry = z.infer<typeof enterpriseTelemetrySchema>;
export type EnterpriseLease = z.infer<typeof enterpriseLeaseSchema>;
export type AccessAuditInput = z.infer<typeof accessAuditInputSchema>;
export type AccessAuditEvent = z.infer<typeof accessAuditEventSchema>;
export type AccessAuditAction = z.infer<typeof accessAuditActionSchema>;
export type FileAuditPolicy = z.infer<typeof fileAuditPolicySchema>;
export type FileAuditAction = z.infer<typeof fileAuditActionSchema>;
export type FileAuditOutcome = z.infer<typeof fileAuditOutcomeSchema>;
export type FileAuditEvent = z.infer<typeof fileAuditEventSchema>;
export type FileAuditConfiguration = z.infer<typeof fileAuditConfigurationSchema>;
export type AuditFilter = z.infer<typeof auditFilterSchema>;
