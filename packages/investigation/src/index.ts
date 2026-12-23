export { affectedRecords, type AffectedRecord, type CauseChain, type Impact, traceCause } from './cause';
export { changeAttribution } from './change-attribution';
export { commitMetadata } from './commit-metadata';
export { compareRecord, type FieldComparison, type RecordComparison } from './compare';
export {
  type ChangeFact,
  type Checkpoint,
  createEvidence,
  type Evidence,
  type EvidenceInput,
  type EvidenceIssue,
  evidenceKnownAt,
  type EvidenceRef,
  type Fact,
  type FactChange,
  type Interpret,
  type ReadCoverage,
  type ReadSelector,
  type RecordRef,
  type Scope,
  type Settlement,
} from './evidence';
export { type FieldState, type Gap, type Reason, reconstruct, type RecordState, type StateAt, type StateOptions } from './state';
export { readSide, sameValue, type Side, type Value } from './values';
export type { CompareVersions } from './versions';
