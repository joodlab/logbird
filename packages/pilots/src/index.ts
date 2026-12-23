import { accountingPilot } from './scenarios/accounting';
import { agentPilot } from './scenarios/agent';
import { cmsPilot } from './scenarios/cms';
import { crmPilot } from './scenarios/crm';
import { hospitalityPilot } from './scenarios/hospitality';
import { publishingPilot } from './scenarios/publishing';
import type { PilotScenario } from './types';

export { answerPilot } from './answers';
export { captureEvent, DEMO_RUN, PILOT_CANARY, pilotEvents, pilotSourceActions } from './events';
export {
  type CausalNode,
  causalTree,
  countPilot,
  type HistoryEvent,
  type HistoryFilter,
  HistoryIndex,
  historyFromPilot,
  historyFromStored,
  inScope,
  viewerHistory,
} from './history';
export type {
  Claim,
  GroundedAnswer,
  PilotCounts,
  PilotEvent,
  PilotId,
  PilotRun,
  PilotScenario,
  PilotScope,
  PilotSourceAction,
  PilotViewer,
  Uncertainty,
} from './types';

/** All six pilots, in the order they are introduced. */
export const PILOTS: readonly PilotScenario[] = [cmsPilot, publishingPilot, accountingPilot, crmPilot, agentPilot, hospitalityPilot];
