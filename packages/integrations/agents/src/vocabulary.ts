/** The version of the `metadata.agent` fields. Readers ignore events with another one. */
export const AGENT_SCHEMA = 'logbird.agent.v1';
export const AGENT_ACTIONS = {
  runStarted: 'agent.run.started',
  approvalRequested: 'agent.approval.requested',
  approvalDecided: 'agent.approval.decided',
  toolStarted: 'agent.tool.started',
  toolAttempted: 'agent.tool.attempted',
  toolDenied: 'agent.tool.denied',
  outputRecorded: 'agent.output.recorded',
  runFinished: 'agent.run.finished',
} as const;
