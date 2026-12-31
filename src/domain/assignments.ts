import type { Entry, LaneVisit, LaneVisitSetup, Preset, ScoreEnd } from './types';
import { roundIdOf } from './types';

export interface AssignmentScope { eventId: string; roundId?: string; entryId: string; end: number }
export interface AssignmentData { laneVisits: readonly LaneVisit[] }
export interface CapturedSetup extends LaneVisitSetup { distance: number; unit: 'm' | 'yd'; face: string }
export type AssignmentResult = { status: 'resolved'; visit: LaneVisit; setup: CapturedSetup | undefined } | { status: 'missing' | 'ambiguous'; reason: string };
export type ScoreContext = { status: 'resolved'; visit: LaneVisit; setup: CapturedSetup } | { status: 'unknown'; reason: string; visit?: LaneVisit };

const inScope = (visit: LaneVisit, ref: AssignmentScope) => visit.eventId === ref.eventId && roundIdOf(visit) === roundIdOf(ref) && visit.entryId === ref.entryId;
/** Earlier same-end reassignment retained an empty, inactive legacy interval. */
export const isEmptyLegacyVisit = (visit: LaneVisit) => visit.sequence === undefined && Number.isSafeInteger(visit.firstEnd) && visit.firstEnd >= 1 && visit.lastEnd === visit.firstEnd - 1;
const validBounds = (visit: LaneVisit) => Number.isSafeInteger(visit.firstEnd) && visit.firstEnd >= 1 && (visit.lastEnd === null || Number.isSafeInteger(visit.lastEnd) && (visit.lastEnd >= visit.firstEnd || isEmptyLegacyVisit(visit)));
const covers = (visit: LaneVisit, end: number) => visit.firstEnd <= end && (visit.lastEnd === null || end <= visit.lastEnd);
const capturedSetup = (visit: LaneVisit): CapturedSetup | undefined => visit.setup && typeof visit.setup.bow === 'string' && !!visit.setup.bow.trim() && typeof visit.setup.division === 'string' && typeof visit.setup.archerNumber === 'string' && Number.isFinite(visit.distance) && visit.distance > 0 && ['m', 'yd'].includes(visit.unit) && typeof visit.face === 'string' && !!visit.face.trim() ? {...visit.setup, distance: visit.distance, unit: visit.unit, face: visit.face} : undefined;

/** Resolve declared end scope, not wall-clock order or today's entry defaults. */
export function assignmentAt(data: AssignmentData, ref: AssignmentScope): AssignmentResult {
  if (!Number.isSafeInteger(ref.end) || ref.end < 1) return {status: 'missing', reason: 'Choose an end in this round.'};
  const visits = data.laneVisits.filter(visit => inScope(visit, ref));
  if (!visits.length) return {status: 'missing', reason: 'No assignment is recorded for this end.'};
  const byId = new Map<string, LaneVisit>();
  for (const visit of visits) {
    if (byId.has(visit.id) || !validBounds(visit)) return {status: 'ambiguous', reason: 'Assignment identities or end ranges conflict.'};
    byId.set(visit.id, visit);
  }
  const children = new Map<string, LaneVisit>();
  for (const visit of visits) {
    if (visit.sequence === undefined) {
      if (visit.previousVisitId) return {status: 'ambiguous', reason: 'An assignment predecessor has no sequence.'};
      continue;
    }
    if (!Number.isSafeInteger(visit.sequence) || visit.sequence < 1) return {status: 'ambiguous', reason: 'Assignment sequence is invalid.'};
    const previous = visit.previousVisitId ? byId.get(visit.previousVisitId) : undefined;
    if ((visit.sequence === 1 && visit.previousVisitId && (!previous || previous.sequence !== undefined)) || (visit.sequence > 1 && (!previous || previous.sequence !== visit.sequence - 1)) || (previous && previous.firstEnd > visit.firstEnd)) return {status: 'ambiguous', reason: 'Assignment predecessor history is incomplete or inconsistent.'};
    if (previous) {
      if (children.has(previous.id)) return {status: 'ambiguous', reason: 'Two assignment changes compete for the same predecessor.'};
      children.set(previous.id, visit);
    }
  }
  const candidates = visits.filter(visit => !visit.supersededAt && covers(visit, ref.end) && (!children.has(visit.id) || children.get(visit.id)!.firstEnd > ref.end));
  if (!candidates.length) return {status: 'missing', reason: 'No assignment covers this end.'};
  if (candidates.length !== 1) return {status: 'ambiguous', reason: 'More than one unrelated assignment covers this end.'};
  return {status: 'resolved', visit: candidates[0], setup: capturedSetup(candidates[0])};
}

/** Historical provenance resolves the captured ID even after a successor starts. */
export function scoreContext(data: AssignmentData, score: Pick<ScoreEnd, 'eventId' | 'roundId' | 'entryId' | 'end' | 'laneVisitId'>): ScoreContext {
  if (!score.laneVisitId) return {status: 'unknown', reason: 'Shooting setup unknown.'};
  const matches = data.laneVisits.filter(visit => visit.id === score.laneVisitId && inScope(visit, score));
  if (matches.length !== 1) return {status: 'unknown', reason: 'Can’t identify the setup for this end.'};
  const visit = matches[0];
  if (!validBounds(visit) || !covers(visit, score.end)) return {status: 'unknown', reason: 'This end falls outside the recorded setup.', visit};
  const setup = capturedSetup(visit);
  return setup ? {status: 'resolved', visit, setup} : {status: 'unknown', reason: 'Equipment or setup unknown.', visit};
}

/** The caller supplies permitted entries; membership never adds authority. */
export function effectiveGroupEntries(data: AssignmentData & {entries: readonly Entry[]}, ref: {eventId: string; roundId?: string; groupId: string | null; end: number}): Entry[] {
  return data.entries.filter(entry => entry.eventId === ref.eventId && (() => {const assignment = assignmentAt(data, {...ref, entryId: entry.id}); return assignment.status === 'resolved' && assignment.visit.groupId === ref.groupId;})());
}

/** Labels, group membership and archer numbers do not establish comparability. */
export function comparableSetupKey(setup: CapturedSetup, preset?: Pick<Preset, 'id' | 'version'>): string {
  return JSON.stringify([setup.bow, setup.distance, setup.unit, setup.face, ...(preset ? [preset.id, preset.version] : [])]);
}

/** A captured division always wins. Only a blank one takes the division an official added later. */
export const capturedDivision = (entry: Pick<Entry, 'division' | 'divisionAdded'>, captured: string) => captured || (entry.divisionAdded ? entry.division : '');
/** What a new setup records. An added division is left blank here, so capturedDivision() supplies the current one
 * and it can still be corrected. A different name is a real capture, and a setup that already named it keeps the name. */
export const setupDivision = (entry: Pick<Entry, 'division' | 'divisionAdded'>, division: string, previous?: Pick<LaneVisit, 'setup'>) =>
  entry.divisionAdded && division === entry.division && previous?.setup?.division !== division ? '' : division;

export interface CapturedEntryProjection { entry: Entry; contextStatus: 'known' | 'mixed' | 'unknown' | 'review'; reason: string | null }
/** Historical classifications must not borrow a mutable entry's future defaults. */
export function capturedEntryProjection(entry: Entry, scores: readonly ScoreEnd[], laneVisits: readonly LaneVisit[], roundId: string = entry.eventId, options: {classificationOverlay?: boolean} = {}): CapturedEntryProjection {
  const latest = new Map<string, ScoreEnd>();
  for (const score of scores.filter(score => score.eventId === entry.eventId && score.entryId === entry.id && roundIdOf(score) === roundId)) {
    const key = JSON.stringify([score.keeperId, score.slot, score.end]);
    if (!latest.has(key) || latest.get(key)!.revision < score.revision) latest.set(key, score);
  }
  const records = [...latest.values()], contexts = records.map(score => scoreContext({laneVisits}, score));
  const review = records.some(score => score.contextReview || records.some(partner => partner.end === score.end && partner.slot !== score.slot && partner.laneVisitId !== score.laneVisitId));
  const known = contexts.flatMap(context => context.status === 'resolved' ? [options.classificationOverlay ? context.setup : {...context.setup, division: capturedDivision(entry, context.setup.division)}] : []);
  // A reviewed round classification is distinct from the shooting setup. Retain
  // original labels in the visits without allowing those labels to overrule it.
  const keys = new Set(known.map(setup => JSON.stringify([setup.bow, ...(options.classificationOverlay ? [] : [setup.division]), setup.archerNumber, setup.distance, setup.unit, setup.face])));
  const contextStatus = review ? 'review' : !records.length || contexts.some(context => context.status === 'unknown') ? 'unknown' : keys.size > 1 ? 'mixed' : 'known';
  const reason = contextStatus === 'review' ? 'Captured setup needs review.' : contextStatus === 'unknown' ? 'Historical setup or classification is unknown.' : contextStatus === 'mixed' ? 'This result contains more than one captured setup or classification.' : null;
  const historical = contextStatus === 'known' ? known[0] : {bow: '', division: '', archerNumber: entry.archerNumber, distance: 0, unit: undefined, face: undefined};
  return {entry: {...entry, ...historical}, contextStatus, reason};
}

/** What an entry with no records is due to shoot first. This is a plan, not
 * history: its context stays unknown and it can never enter a ranking. */
export function plannedEntryProjection(entry: Entry, laneVisits: readonly LaneVisit[], roundId: string = entry.eventId): CapturedEntryProjection {
  const visits = laneVisits.filter(visit => inScope(visit, {eventId: entry.eventId, roundId, entryId: entry.id, end: 1}));
  if (!visits.length) return {entry, contextStatus: 'unknown', reason: null};
  const starts = visits.filter(visit => !visit.supersededAt && !isEmptyLegacyVisit(visit)).map(visit => visit.firstEnd);
  const assignment = assignmentAt({laneVisits: visits}, {eventId: entry.eventId, roundId, entryId: entry.id, end: starts.length ? Math.min(...starts) : 1});
  if (assignment.status !== 'resolved') return {entry: {...entry, bow: '', division: '', distance: 0, unit: undefined, face: undefined}, contextStatus: 'unknown', reason: 'Assignment needs review.'};
  const {distance, unit, face} = assignment.visit;
  const division = assignment.setup ? capturedDivision(entry, assignment.setup.division) : entry.division;
  return {entry: {...entry, distance, unit, face, ...assignment.setup, division}, contextStatus: 'unknown', reason: null};
}
