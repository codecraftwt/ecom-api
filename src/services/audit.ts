import { AuditLog } from '../models/AuditLog.js';

export function recordAudit(params: {
  actorId: string;
  action: string;
  resource: string;
  resourceId?: string;
  summary: string;
  metadata?: Record<string, unknown>;
  ip?: string;
}): void {
  void AuditLog.create({
    actor: params.actorId,
    action: params.action,
    resource: params.resource,
    resourceId: params.resourceId,
    summary: params.summary,
    metadata: params.metadata,
    ip: params.ip,
  }).catch((err) => {
    console.error('Failed to write audit log:', err);
  });
}
