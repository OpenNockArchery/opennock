import type {EventHost,EventAuthority,EventRegistration} from './event-management';
import type {Club,ClubMembership,ClubAuthority} from './clubs';
import type {Note,Goal,ActivityDeclaration,GoalEvidence} from './coaching';
import type {WorkspaceAuthContext} from './auth-context';
import type {CohortMembership,ComparisonView} from './cohorts';
import type {ReviewSettings} from './review-settings';
import type {AudienceSettings,AudienceCommand} from './audiences';
export type {Note,Goal,ActivityDeclaration,GoalEvidence} from './coaching';
import type {DefinitionRef,FieldDefinition,ProfileFieldValue,ClassificationScheme,ClassificationAssignment} from './classification';
import type {PhotoContext} from './photo-evidence';
import type {OrderPreference,OrderRecord} from './shooting-order';
export type Role = 'admin' | 'scorer' | 'coach' | 'participant';
export type RecordPolicy = 'single' | 'double';
export type RecordSlot = 'A' | 'B';
export interface RoundPolicyDeclaration { id: string; policy: RecordPolicy; kind: 'initial' | 'override' | 'ruling'; effectiveAt: string; actorId: string; reason?: string; scope: 'whole-round' }
export interface Round { classificationPolicy?:DefinitionRef; id: string; eventId: string; name: string; ordinal: number; presetId: string; presetVersion: number; status: 'draft' | 'open' | 'closed'; policyDeclarations: RoundPolicyDeclaration[]; sealedAt?: string; closedAt?: string; publication?: { at: string; actorId: string; revision: number; snapshotId: string }; legacyCaptureAmbiguous?: boolean }
export type GrantAction = 'score' | 'check-in' | 'assign-lane' | 'correct';
export interface User { id: string; name: string; email: string; roles: Role[];
 /** The archer profile this account owns. Server only, and never sent. */ personId?: string }
export interface Person { id: string; name: string; externalId?: string; source?: string; bowTypes: string[]; fields: Record<string, string>; coachIds: string[]; guardianIds: string[] }
export const MAX_ARROWS_PER_END = 100;
export interface MarkDefinition { symbol: string; points: number; tieOrder: number }
export interface Preset { id: string; name: string; version: number; ends: number; arrowsPerEnd: number; marks: MarkDefinition[]; distance: number; unit: 'm' | 'yd'; face: string; recordPolicy: RecordPolicy; openingEnds: number; closingEnds: number; lowShotThreshold: number; recoveryTrigger: number; recoveryTarget: number; recoveryAcrossEnds: boolean }
export interface Event { /** Absent while the event is running. */ hold?:import('./event-hold').HoldNotice; allowSelfScoring?:boolean; venueToken?:string; audience?:AudienceSettings; audienceCommand?:AudienceCommand; id: string; name: string; date: string; timezone: string; status: 'draft' | 'active' | 'review' | 'published' | 'closed'; presetId: string; presetVersion: number; recordPolicy: RecordPolicy; participantLive: boolean; spectatorLive: boolean; venueLive: boolean; spectatorIdentity: 'names' | 'numbers'; venueIdentity: 'names' | 'numbers'; checkIn?: { required: boolean; checklist: {id: string; label: string; required: boolean}[] }; publicToken?: string; publication?: { at: string; actorId: string; revision: number } }
export interface Entry { id: string; eventId: string; archerId: string; name: string; archerNumber: string; bow: string; division: string; /** The division was blank at capture and an official added it later. */ divisionAdded?: true; groupId: string | null; laneId: string | null; distance: number; unit?: 'm' | 'yd'; face?: string; status: 'accepted' | 'withdrawn' | 'dns' | 'dnf' | 'disqualified'; shootingOrder: boolean; checkIn?: { arrived: boolean; arrowsBrought: number; ready: boolean; notes: string; actorId: string; at: string; bow?: string; checks?: Record<string, boolean>; needsReview?: boolean } }
export interface Arrival { id: string; eventId: string; archerId: string; arrived: boolean; notes: string; actorId: string; at: string }
export interface Group { id: string; eventId: string; name: string; laneId: string | null; entryIds: string[] }
export interface Lane { id: string; name: string; distance: number; unit: 'm' | 'yd'; face: string }
export interface LaneVisitSetup { bow: string; division: string; archerNumber: string }
export interface LaneVisit { sequence?: number; previousVisitId?: string; movementId?: string; reason?: string; setup?: LaneVisitSetup; kind?: 'assignment' | 'visit'; supersededAt?: string; id: string; eventId: string; roundId?: string; entryId: string; groupId: string | null; laneId: string | null; firstEnd: number; lastEnd: number | null; distance: number; unit: 'm' | 'yd'; face: string; at: string; actorId: string }
export interface Movement { id: string; eventId: string; roundId: string; firstEnd: number; kind: 'group-move' | 'entry-assignment' | 'entry-setup'; groupId?: string | null; entryId?: string; laneId: string | null; reason: string; actorId: string; at: string; visitIds: string[]; warnings: string[]; requestHash: string }
export interface Grant { selfScoring?:true; id: string; userId: string; keeperId: string; keeperName: string; eventId: string; roundId?: string; policyDeclarationId?: string; entryIds: string[]; slot: RecordSlot; expiresAt: string; revoked: boolean; mode?: 'digital' | 'paper'; actions?: GrantAction[] }
export interface Mark { id: string; symbol: string }
export type WrittenTotalRuling = { id: string; scoreId: string; scoreRevision: number; actorId: string; at: string; reason: string; presetId: string; presetVersion: number; writtenTotal: number; calculatedTotal: number; marks: Mark[] } & (
  | {source?: never; evidenceId: string; evidencePage: number}
  | {source: 'digital'; evidenceId?: never; evidencePage?: never}
);
export interface ScoreEnd {
  /** The server writes paperCheck. visibleCheck and canCheckPaper are read projections only. */
  paperCheck?:import('./paper-check').PaperCheck;
  visibleCheck?:import('./paper-check').VisibleCheck;
  canCheckPaper?:boolean;
  sortedImport?:true; paperCardOrder?:import('./paper-order').PaperCardOrder; id: string; eventId: string; roundId?: string; policyDeclarationId?: string; entryId: string; keeperId: string; keeperName: string; slot: RecordSlot; end: number; marks: Mark[]; revision: number; lastOperationId: string; orderKnown: boolean; orderDeclaration?: import('./shooting-order').OrderDeclarationRef; outOfOrder: boolean; source: 'digital' | 'paper'; actorId: string; clientAt: string; receivedAt: string; laneVisitId?: string; writtenTotal?: number; evidenceId?: string; evidencePage?: number; writtenTotalRuling?: WrittenTotalRuling; conflict?: boolean; contextReview?: { expectedVisitId: string | null; reason: string } }
export interface ScoreOperation { sortedImport?:true; id: string; siteId: string; generation: number; deviceId: string; grantId: string; eventId: string; roundId?: string; policyDeclarationId?: string; entryId: string; keeperId: string; slot: RecordSlot; end: number; baseRevision: number; predecessorId: string | null; marks: Mark[]; orderKnown: boolean; orderDeclaration?: import('./shooting-order').OrderDeclarationRef; outOfOrder: boolean; kind: 'marks' | 'undo' | 'order' | 'delete' | 'sequence'; source: 'digital' | 'paper'; clientAt: string; writtenTotal?: number; evidenceId?: string; evidencePage?: number; laneVisitId?: string }
export interface OperationReceipt { operationId: string; conflictingRevision?: number; status: 'received' | 'duplicate' | 'conflict' | 'blocked' | 'rejected'; revision?: number; receivedAt?: string; reason?: string; retry?: 'concurrent-change' | 'predecessor-pending' | 'declaration-pending' }
export interface CohortDefinition {name:string;archerIds:string[];coachIds:string[]}
export interface CohortRevision {id:string;version:number;at:string|null;actorId:string|null;reason:string;requestHash:string;definition:CohortDefinition;legacy?:true}
export interface Cohort extends CohortDefinition {id:string;revision?:number;history?:CohortRevision[]}
export interface Evidence {
  pauseSharing?:{reason:'wrong-archer';actorId:string;at:string;originalVersion:number};
  /** Computed for the original scan and its copies, never persisted. */
  sharingPaused?:true;
  /** Organizer projection for a scan previously bound to another entry. */
  reassigned?:true;
  restoredPageVersions?:{from:number;through:number}; id: string; name: string; mimeType: string; bytes: number; hash: string; eventId: string; roundId?: string; entryId: string | null; slot: RecordSlot | null; kind: 'scorecard' | 'photo'; extract?:import('./card-extract').CardExtract; cardPart?:import('./card-extract').CardPart; withdrawal?:import('./card-areas').Withdrawal; photoContext?:PhotoContext; deletion?:{id:string;requestedAt:string;deletedAt?:string}; /** Computed access projection only; never persist or export. */ retention?:{expiresAt:string|null;holdReason:string|null}; pageCount: number; pages: import('./evidence-pages').EvidencePage[]; createdAt: string; expiresAt: string | null; hold: boolean; keep: boolean; jobStatus: 'received' | 'review' | 'complete' | 'failed'; actorId: string }
export interface Bootstrap {
  /** Revision barriers only. A corrected card and its marks belong to the other entry. */
  retiredScores?:Pick<ScoreEnd,'id'|'eventId'|'roundId'|'entryId'|'keeperId'|'slot'|'end'|'revision'|'lastOperationId'>[];
  /** Read-only access projection. The page number belongs to the original sheet. */
  cardCopies?:{id:string;eventId:string;roundId:string;entryId:string;slot:RecordSlot;page:number;
    part?:{number:number;total:number};parts?:{id:string;page:number}[];version?:string}[];
 orderPreferences?:OrderPreference[]; orderRecords?:OrderRecord[]; demo?:{accountLimit:number}; fieldClubs?:{id:string;name:string;active:boolean}[]; eventHosts?:EventHost[]; eventAuthorities?:EventAuthority[]; eventRegistrations?:EventRegistration[]; hasEventAccess?:boolean; hasClubAccess?:boolean; clubs?:Club[]; clubMemberships?:ClubMembership[]; clubAuthorities?:ClubAuthority[]; auth?:WorkspaceAuthContext; cohortMemberships?:CohortMembership[]; comparisonViews?:ComparisonView[]; reviewSettings?:ReviewSettings[]; activityDeclarations?:ActivityDeclaration[]; goalEvidence?:GoalEvidence[]; coachingRestrictions?:{entryId:string;eventId:string;roundId:string;reason:string}[]; fieldDefinitions?:FieldDefinition[];profileFieldValues?:ProfileFieldValue[];classificationSchemes?:ClassificationScheme[];classificationAssignments?:ClassificationAssignment[]; siteId: string; generation: number; revision: number; user: User; people: Person[]; presets: Preset[]; events: Event[]; rounds?: Round[]; entries: Entry[]; arrivals?: Arrival[]; groups: Group[]; lanes: Lane[]; laneVisits: LaneVisit[]; movements?: Movement[]; grants: Grant[]; scores: ScoreEnd[]; notes: Note[]; goals: Goal[]; cohorts: Cohort[]; evidence: Evidence[] }
export interface MetricSample { route: string; method: string; status: number; durationMs: number; at: string; requestId: string }
export interface Health { status: 'healthy' | 'attention'; database: 'ok' | 'error'; build: string; generation: number; receivedOperations: number; conflicts: number; rejectedOperations: number; waitingScores: { eventId: string; name: string; count: number }[]; pendingEvidence: number; evidenceBytes: number; lastReceiptAt: string | null; lastExportAt: string | null; lastRestoreAt: string | null; /** This club is still empty, so another club can be imported. */ canImport: boolean; requests: MetricSample[]; alerts: { severity: 'warning' | 'error'; code: string; message: string }[] }
export type HealthResponse = Health | (Pick<Health,'database'|'build'> & {status:'limited'});

export const scoreKey = (entryId: string, keeperId: string, end: number) => `${entryId}:${keeperId}:${end}`;
/** Omitted round context refers only to the stable first round, never the selected round. */
export const roundIdOf = (record: { eventId: string; roundId?: string }): string => record.roundId ?? record.eventId;
/** Keep pre-round encrypted vault keys and queued predecessor identities unchanged. */
export const scoreRecordKey = (record: { eventId: string; roundId?: string; entryId: string; keeperId: string; end: number }): string => roundIdOf(record) === record.eventId ? scoreKey(record.entryId, record.keeperId, record.end) : JSON.stringify([roundIdOf(record), record.entryId, record.keeperId, record.end]);

// Legacy grants authorize scoring only. Other tasks require an explicit capability.
export const grantAllows = (grant: Pick<Grant, 'actions'>, action: GrantAction) => (grant.actions ?? ['score']).includes(action);
