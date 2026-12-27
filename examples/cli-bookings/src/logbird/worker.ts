import { type AuditCarrier, type JobAuditOptions, jobAudit, typedAudit } from '@logbird/sdk/integration';
import { actions } from './actions';
import { client, reportAuditError } from './client';

/**
 * The audit function of one job. Put `await c.var.audit.carrier()` in the job's data when you enqueue it and pass it
 * here: the job's events then name the person who asked for it. Without it the actor is the scheduler.
 */
export function auditForJob(job: JobAuditOptions['job'], carrier?: AuditCarrier) {
  return typedAudit(jobAudit({ client, job, onError: reportAuditError, ...(carrier ? { carrier } : {}) }), actions);
}
