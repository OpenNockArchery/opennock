import {hasShootingOrder} from './sorted-import';
import {needsPaperCheck} from './paper-check';
import type { Entry, LaneVisit, Mark, Preset, RecordPolicy, Round, ScoreEnd } from './types';
import { roundIdOf } from './types';
import { capturedEntryProjection, plannedEntryProjection } from './assignments';
import {divisionPath,effectiveDivisionSetup,latestClassification,type ClassificationAssignment,type ClassificationScheme,type ClassificationStatus} from './classification';

export interface MarkValidation { valid: boolean; complete: boolean; errors: string[]; total: number; knownCount: number; unknownCount: number }
export interface Comparison { status: 'awaiting' | 'agreed' | 'disputed' | 'invalid'; scoreAgrees: boolean | null; orderAgrees: boolean | null; reasons: string[] }
export interface EndResult { end: number; score?: ScoreEnd; partner?: ScoreEnd; total: number; complete: boolean; received: boolean; valid: boolean; comparison: Comparison; errors: string[] }
export interface EntryResult { entryId: string; total: number; completeEnds: number; receivedEnds: number; status: 'unscored' | 'partial' | 'awaiting' | 'disputed' | 'valid' | 'invalid'; ends: EndResult[]; xCount: number; topRingCount: number; missCount: number }
export interface Standing extends EntryResult { entry: Entry; rank: number | null; gap: number | null; tied: boolean; contextStatus: 'unchecked' | 'known' | 'mixed' | 'unknown' | 'review'; contextReason: string | null; divisionKey: string; classificationStatus: 'legacy' | ClassificationStatus }
export interface StandingsClassification {round: Round; assignments: readonly ClassificationAssignment[]; schemes?: readonly ClassificationScheme[]}

export function validatePreset(preset: Preset): string[] {
  const errors: string[] = [];
  if (!preset || typeof preset !== 'object') return ['A round preset is required.'];
  if (!preset.id || !preset.name?.trim()) errors.push('Preset identity and name are required.');
  for (const [name, value] of [['version', preset.version], ['ends', preset.ends], ['arrowsPerEnd', preset.arrowsPerEnd]] as const) {
    if (!Number.isSafeInteger(value) || value < 1) errors.push(`${name} must be a positive integer.`);
  }
  if (!Number.isFinite(preset.distance) || preset.distance <= 0) errors.push('Distance must be positive.');
  if (!['m', 'yd'].includes(preset.unit)) errors.push('Distance unit must be m or yd.');
  if (!['single', 'double'].includes(preset.recordPolicy)) errors.push('Unknown record policy.');
  if (!Array.isArray(preset.marks) || preset.marks.length === 0) errors.push('At least one scoring mark is required.');
  const symbols = new Set<string>();
  for (const mark of Array.isArray(preset.marks) ? preset.marks : []) {
    if (!mark || typeof mark.symbol !== 'string' || !mark.symbol.trim() || mark.symbol === '?' || mark.symbol !== mark.symbol.trim()) errors.push('Mark symbols must be nonempty, trimmed, and cannot use the unknown marker ?.');
    else if (symbols.has(mark.symbol)) errors.push(`Duplicate mark symbol: ${mark.symbol}.`);
    else symbols.add(mark.symbol);
    if (!Number.isFinite(mark?.points) || mark.points < 0) errors.push('Mark points must be a finite nonnegative number.');
    if (!Number.isFinite(mark?.tieOrder)) errors.push('Mark display order must be finite.');
  }
  for (const [name, value] of [['openingEnds', preset.openingEnds], ['closingEnds', preset.closingEnds]] as const) {
    if (!Number.isSafeInteger(value) || value < 1 || value > preset.ends) errors.push(`${name} must identify a nonempty range within the round.`);
  }
  for (const [name, value] of [['lowShotThreshold', preset.lowShotThreshold], ['recoveryTrigger', preset.recoveryTrigger], ['recoveryTarget', preset.recoveryTarget]] as const) {
    if (!Number.isFinite(value) || value < 0) errors.push(`${name} must be a finite nonnegative value.`);
  }
  if (typeof preset.recoveryAcrossEnds !== 'boolean') errors.push('Recovery boundary policy is required.');
  return errors;
}

/** An absent/unreadable mark is not a miss. Unknowns have no numeric value. */
export function markValue(symbol: string, preset: Preset): number | null {
  if (symbol === '' || symbol === '?') return null;
  return preset.marks.find(mark => mark.symbol === symbol)?.points ?? null;
}

export function validateMarks(marks: readonly Mark[], preset: Preset): MarkValidation {
  const errors: string[] = [];
  if (!Array.isArray(marks)) return { valid: false, complete: false, errors: ['Marks must be an array.'], total: 0, knownCount: 0, unknownCount: preset.arrowsPerEnd };
  if (marks.length > preset.arrowsPerEnd) errors.push(`This end allows ${preset.arrowsPerEnd} arrows.`);
  const ids = new Set<string>();
  let total = 0, knownCount = 0;
  for (const mark of marks) {
    if (!mark || typeof mark.id !== 'string' || !mark.id) { errors.push('Every mark needs a stable identity.'); continue; }
    if (ids.has(mark.id)) errors.push('Mark identities must be unique within an end.');
    ids.add(mark.id);
    if (typeof mark.symbol !== 'string') { errors.push('Mark symbols must be strings.'); continue; }
    const points = markValue(mark.symbol, preset);
    if (points === null) {
      if (mark.symbol !== '' && mark.symbol !== '?') errors.push(`Unknown scoring symbol: ${mark.symbol}.`);
    } else { total += points; knownCount++; }
  }
  const valid = errors.length === 0;
  return { valid, complete: valid && marks.length === preset.arrowsPerEnd && knownCount === preset.arrowsPerEnd, errors, total, knownCount, unknownCount: Math.max(0, preset.arrowsPerEnd - knownCount) };
}

/** A ruling is active only while every scoring and source fact it reviewed still matches. */
export function writtenTotalRulingActive(score:ScoreEnd,preset:Preset):boolean{
  const ruling=score.writtenTotalRuling;if(!ruling)return false;
  const checked=validateMarks(score.marks,preset),sameMarks=hasSameMarkSet(score.marks,ruling.marks);
  const sameSource=score.source==='paper'
    ?ruling.source===undefined&&!!score.evidenceId&&Number.isSafeInteger(score.evidencePage)&&score.evidencePage!>0
    :score.source==='digital'&&ruling.source==='digital'&&score.evidenceId===undefined&&score.evidencePage===undefined;
  return sameSource&&score.id===ruling.scoreId&&Number.isSafeInteger(ruling.scoreRevision)&&ruling.scoreRevision>0&&ruling.scoreRevision<=score.revision&&
    score.writtenTotal===ruling.writtenTotal&&score.evidenceId===ruling.evidenceId&&score.evidencePage===ruling.evidencePage&&
    preset.id===ruling.presetId&&preset.version===ruling.presetVersion&&sameMarks&&checked.valid&&checked.complete&&checked.total===ruling.calculatedTotal&&ruling.writtenTotal!==ruling.calculatedTotal;
}

/** Mark order can be corrected independently of a total ruling. Keep
 * the ruling's original ordered marks for audit, but require the same unique
 * mark IDs and symbols so deletion, replacement, or duplication invalidates it. */
function hasSameMarkSet(left:readonly Mark[],right:readonly Mark[]):boolean{
  if(left.length!==right.length)return false;
  const leftById=new Map<string,string>(),rightById=new Map<string,string>();
  for(const mark of left){if(leftById.has(mark.id))return false;leftById.set(mark.id,mark.symbol);}
  for(const mark of right){if(rightById.has(mark.id))return false;rightById.set(mark.id,mark.symbol);}
  if(leftById.size!==rightById.size)return false;
  for(const [id,symbol] of leftById)if(rightById.get(id)!==symbol)return false;
  return true;
}

/** Partial sum only; inspect validateMarks().complete before presenting as a finished end. */
export function scoreTotal(marks: readonly Mark[], preset: Preset): number { return validateMarks(marks, preset).total; }

export function validateScore(score: ScoreEnd, preset: Preset): MarkValidation {
  const result = validateMarks(score.marks, preset);
  const errors = [...result.errors];
  if (!Number.isInteger(score.end) || score.end < 1 || score.end > preset.ends) errors.push('End number is outside the round.');
  if (score.conflict) errors.push('This record has an unresolved concurrent edit.');
  if (score.contextReview) errors.push(`Captured setup needs review: ${score.contextReview.reason}`);
  if (score.writtenTotal !== undefined && (!Number.isFinite(score.writtenTotal) || (result.complete && score.writtenTotal !== result.total && !writtenTotalRulingActive(score,preset)))) errors.push('Written total does not match the marks.');
  return { ...result, valid: errors.length === 0, complete: result.complete && errors.length === 0, errors };
}

const multiset = (marks: readonly Mark[]) => marks.map(mark => mark.symbol).sort().join('\u0000');
const sequence = (marks: readonly Mark[]) => JSON.stringify(marks.map(mark => mark.symbol));
export function compareEnds(a: ScoreEnd | undefined, b: ScoreEnd | undefined, preset: Preset): Comparison {
  if (!a || !b) return { status: 'awaiting', scoreAgrees: null, orderAgrees: null, reasons: ['Awaiting the second independent record.'] };
  const av = validateScore(a, preset), bv = validateScore(b, preset);
  const reasons = [...av.errors, ...bv.errors];
  if (a.eventId !== b.eventId || roundIdOf(a) !== roundIdOf(b) || a.entryId !== b.entryId || a.end !== b.end) reasons.push('Records do not describe the same event, round, entry and end.');
  if (a.keeperId === b.keeperId || a.slot === b.slot) reasons.push('Two distinct keepers and independent record slots are required.');
  if (a.laneVisitId !== b.laneVisitId) reasons.push('Independent records captured different assignment or setup visits.');
  if (reasons.length) return { status: 'invalid', scoreAgrees: null, orderAgrees: null, reasons };
  if (!av.complete || !bv.complete || !a.receivedAt || !b.receivedAt) return { status: 'awaiting', scoreAgrees: null, orderAgrees: null, reasons: ['Both current records must be complete and durably received.'] };
  const scoreAgrees = multiset(a.marks) === multiset(b.marks);
  const orderAgrees = hasShootingOrder(a) && hasShootingOrder(b) ? sequence(a.marks) === sequence(b.marks) : null;
  return { status: scoreAgrees ? 'agreed' : 'disputed', scoreAgrees, orderAgrees, reasons: scoreAgrees ? (orderAgrees === false ? ['Score values agree; actual shooting-order claims differ.'] : []) : ['Independent records contain different marks or counts.'] };
}

// Double scoring requires a paper check. With a whole-round single-record ruling,
// still compare both retained records for unresolved errors or differences.
export function receivedComparison(a:ScoreEnd|undefined,b:ScoreEnd|undefined,preset:Preset,policy:RecordPolicy):Comparison {
 const comparison=compareEnds(a,b,preset);
 if(policy==='double'&&a&&b&&comparison.status==='agreed'&&needsPaperCheck(a,b)){
  return {...comparison,status:'awaiting',reasons:['Paper check pending.',...comparison.reasons]};
 }
 return comparison;
}

/** Retransmitted copies of the same record are one record, never independent keepers. */
export function latestScores(scores: readonly ScoreEnd[]): ScoreEnd[] {
  const records = new Map<string, ScoreEnd>();
  for (const score of scores) {
    const key = JSON.stringify([score.eventId, roundIdOf(score), score.entryId, score.keeperId, score.slot, score.end]);
    const previous = records.get(key);
    if (!previous || score.revision > previous.revision) records.set(key, score);
    else if (score.revision === previous.revision && JSON.stringify([score.marks, score.sortedImport, score.orderKnown, score.orderDeclaration?[score.orderDeclaration.recordId,score.orderDeclaration.declarationId]:null, score.outOfOrder, score.laneVisitId, score.contextReview]) !== JSON.stringify([previous.marks, previous.sortedImport, previous.orderKnown, previous.orderDeclaration?[previous.orderDeclaration.recordId,previous.orderDeclaration.declarationId]:null, previous.outOfOrder, previous.laneVisitId, previous.contextReview])) records.set(key, { ...previous, conflict: true });
  }
  return [...records.values()];
}

export function entryResult(entry: Pick<Entry, 'id' | 'eventId'>, scores: readonly ScoreEnd[], preset: Preset, policy: RecordPolicy = preset.recordPolicy, roundId: string = entry.eventId): EntryResult {
  const selected = latestScores(scores.filter(score => score.entryId === entry.id && score.eventId === entry.eventId && roundIdOf(score) === roundId));
  const ends: EndResult[] = [];
  let total = 0, xCount = 0, topRingCount = 0, missCount = 0;
  const maximum = Math.max(...preset.marks.map(mark => mark.points));
  for (let end = 1; end <= preset.ends; end++) {
    const records = selected.filter(score => score.end === end).sort((a, b) => a.slot.localeCompare(b.slot) || a.keeperId.localeCompare(b.keeperId));
    const score = records[0], partner = records.find(record => record.slot !== score?.slot);
    const validation = score ? validateScore(score, preset) : undefined;
    const errors = [...(validation?.errors ?? [])];
    if (records.filter(record => record.slot === 'A').length > 1 || records.filter(record => record.slot === 'B').length > 1) errors.push('Multiple keeper records occupy the same slot.');
    // A later single-record ruling cannot erase an already submitted partner's disagreement.
    let comparison: Comparison = policy === 'double' || !!partner ? receivedComparison(score, partner, preset, policy) : { status: validation?.complete && score?.receivedAt ? 'agreed' : 'awaiting', scoreAgrees: validation?.complete && score?.receivedAt ? true : null, orderAgrees: null, reasons: [] };
    if (errors.length) comparison = { status: 'invalid', scoreAgrees: null, orderAgrees: null, reasons: errors };
    const complete = !!validation?.complete && errors.length === 0;
    ends.push({ end, score, partner, total: validation?.total ?? 0, complete, received: !!score?.receivedAt, valid: !!validation?.valid && errors.length === 0, comparison, errors });
    total += validation?.total ?? 0;
    for (const mark of score?.marks ?? []) {
      const value = markValue(mark.symbol, preset);
      if (value === null) continue;
      if (mark.symbol === 'X') xCount++;
      if (value === maximum) topRingCount++;
      if (mark.symbol === 'M') missCount++;
    }
  }
  const invalid = selected.some(score => !Number.isInteger(score.end) || score.end < 1 || score.end > preset.ends) || ends.some(end => end.comparison.status === 'invalid');
  const completeEnds = ends.filter(end => end.complete).length, receivedEnds = ends.filter(end => end.received).length;
  const status: EntryResult['status'] = invalid ? 'invalid' : ends.some(end => end.comparison.status === 'disputed') ? 'disputed' : selected.length === 0 ? 'unscored' : completeEnds < preset.ends ? 'partial' : ends.some(end => end.comparison.status !== 'agreed') ? 'awaiting' : 'valid';
  return { entryId: entry.id, total, completeEnds, receivedEnds, status, ends, xCount, topRingCount, missCount };
}

type DivisionDisplayOrder = readonly {order:number;id:string}[];
/** Follow at most the supported hierarchy depth, never caller-provided cycles. */
function divisionDisplayOrder(scheme:ClassificationScheme,id:string):DivisionDisplayOrder|null {
  if(scheme.nodes.length>500)return null;
  const nodes=new Map(scheme.nodes.map(node=>[node.id,node]));
  if(nodes.size!==scheme.nodes.length)return null;
  const path:{order:number;id:string}[]=[],seen=new Set<string>();let current:string|null=id;
  while(current!==null){
    if(seen.has(current)||path.length>=20)return null;
    const node=nodes.get(current);if(!node||!Number.isSafeInteger(node.order)||node.order<0)return null;
    seen.add(current);path.unshift({order:node.order,id:node.id});current=node.parentId;
  }
  return path;
}
function compareDivisionOrder(a:DivisionDisplayOrder,b:DivisionDisplayOrder):number {
  for(let index=0;index<Math.min(a.length,b.length);index++){
    const difference=a[index].order-b[index].order||a[index].id.localeCompare(b[index].id);
    if(difference)return difference;
  }
  return a.length-b.length;
}

/** Group raw inputs without losing order or duplicates. Callers still check
 * the event, round and visibility for each entry. */
export function byEntryId<T extends {entryId:string}>(records:readonly T[]){
  const groups=new Map<string,T[]>();
  for(const item of records){
    const group=groups.get(item.entryId);
    if(group)group.push(item);else groups.set(item.entryId,[item]);
  }
  return groups;
}

/** Total-only ranking until a declared tournament tie-break policy is implemented. */
export function standings(entries: readonly Entry[], scores: readonly ScoreEnd[], preset: Preset, policy: RecordPolicy = preset.recordPolicy, roundId?: string, laneVisits?: readonly LaneVisit[], classification?: StandingsClassification): Standing[] {
  const records=byEntryId(scores),visits=laneVisits&&byEntryId(laneVisits);
  const rows: Standing[] = entries.map(entry => {
    const own=records.get(entry.id)??[];
    const configured = !!classification?.round.classificationPolicy;
    const projection = laneVisits === undefined ? {entry, contextStatus: 'unchecked' as const, reason: null} : capturedEntryProjection(entry, latestScores(own), visits?.get(entry.id)??[], roundId, {classificationOverlay: configured});
    let divisionKey = projection.entry.division ? JSON.stringify(['legacy',entry.eventId,roundId??entry.eventId,projection.entry.division]) : '';
    let classificationStatus: Standing['classificationStatus'] = 'legacy';
    if (configured && classification) {
      divisionKey = '';
      projection.entry = {...projection.entry, division: ''};
      const pinned = classification.round.classificationPolicy!;
      const selected = latestClassification(classification.assignments,{eventId:entry.eventId,roundId:roundId??entry.eventId,entryId:entry.id});
      classificationStatus = selected.status === 'ambiguous' ? 'conflict' : 'unknown';
      if (selected.status === 'resolved') {
        const assignment = selected.assignment;
        const matchesRound = classification.round.eventId === entry.eventId && classification.round.id === (roundId??entry.eventId);
        const scheme = classification.schemes?.find(item=>item.id===pinned.id&&item.version===pinned.version);
        const matchesPolicy = assignment.scheme.id===pinned.id && assignment.scheme.version===pinned.version;
        const matchesPath = !classification.schemes || !!scheme && (!scheme.eventId || scheme.eventId===entry.eventId) && (assignment.divisionId===null ? assignment.path.length===0 : !scheme.nodes.some(node=>node.parentId===assignment.divisionId) && JSON.stringify(divisionPath(scheme,assignment.divisionId))===JSON.stringify(assignment.path));
        const required = scheme && assignment.divisionId ? effectiveDivisionSetup(scheme,assignment.divisionId) : undefined;
        const matchesRequirements = !scheme || assignment.divisionId===null || !!required && Object.entries(required).every(([key,value])=>assignment.setup[key as keyof typeof assignment.setup]===value);
        classificationStatus = matchesRound && matchesPolicy && matchesPath && matchesRequirements ? assignment.status : 'conflict';
        const physicalMatches = projection.contextStatus==='known' && (['bow','distance','unit','face'] as const).every(key=>projection.entry[key]===assignment.setup[key]);
        if (classificationStatus==='eligible' && projection.contextStatus==='known' && !physicalMatches) classificationStatus='conflict';
        if (classificationStatus==='eligible' && assignment.divisionId && assignment.path.length) {
          projection.entry = {...projection.entry, division:assignment.path.join(' / ')};
          // Identity is independent of labels, including same-label siblings.
          divisionKey=JSON.stringify(['classification',pinned.id,pinned.version,assignment.divisionId]);
        } else if (classificationStatus==='eligible') classificationStatus='conflict';
      }
    }
    return { ...entryResult(entry, own, preset, policy, roundId), entry: projection.entry, contextStatus: projection.contextStatus, contextReason: projection.reason, divisionKey, classificationStatus, rank: null, gap: null, tied: false };
  });
  return rankStandingRows(rows,classification);
}

/** Standings for reading. Entries without a record show their planned setup.
 * Publication keeps using standings(), whose frozen rows must not change.
 * Pass every scoped record, including any withheld from the rows, so a scored
 * entry only ever shows the setup captured with its scores. */
export function displayStandings(rows:readonly Standing[],entries:readonly Entry[],scores:readonly ScoreEnd[],laneVisits?:readonly LaneVisit[],roundId?:string,classification?:StandingsClassification):Standing[] {
  if(!laneVisits)return [...rows];
  const records=byEntryId(scores),visits=byEntryId(laneVisits),original=new Map(entries.map(entry=>[entry.id,entry]));
  const configured=!!classification?.round.classificationPolicy;
  return rankStandingRows(rows.map(row=>{
    const entry=original.get(row.entryId);
    if(row.status!=='unscored'||!entry)return row;
    const round=roundId??entry.eventId,history=visits.get(entry.id)??[];
    const own=(records.get(entry.id)??[]).filter(score=>score.eventId===entry.eventId&&roundIdOf(score)===round);
    const view=own.length?capturedEntryProjection(entry,latestScores(own),history,round,{classificationOverlay:configured}):plannedEntryProjection(entry,history,round);
    // A round with a division scheme takes its division only from that scheme.
    const division=configured?row.entry.division:view.entry.division;
    return {...row,entry:{...view.entry,division},contextStatus:view.contextStatus,contextReason:view.reason,
      divisionKey:configured?row.divisionKey:division?JSON.stringify(['legacy',entry.eventId,round,division]):''};
  }),classification);
}

/** Shared ranking of full standings and compact frozen publication summaries. */
export type RankInput=Pick<Standing,'divisionKey'|'classificationStatus'|'contextStatus'|'rank'|'gap'|'tied'|'status'|'total'>&{
 entry:Pick<Entry,'id'|'status'|'division'|'archerNumber'>;
};
export function rankStandingRows<T extends RankInput>(input:readonly T[],classification?:StandingsClassification):T[] {
  const rows=input.map(row=>({...row,rank:null,gap:null,tied:false})) as T[];
  const displayOrders=new Map<string,DivisionDisplayOrder>(),pinned=classification?.round.classificationPolicy;
  const scheme=pinned&&classification?.schemes?.find(item=>item.id===pinned.id&&item.version===pinned.version);
  if(scheme&&pinned)for(const node of scheme.nodes){const order=divisionDisplayOrder(scheme,node.id);if(order)displayOrders.set(JSON.stringify(['classification',pinned.id,pinned.version,node.id]),order);}
  const compareDivisions=(a:T,b:T)=>{
    const first=displayOrders.get(a.divisionKey),second=displayOrders.get(b.divisionKey);
    if(first&&second)return compareDivisionOrder(first,second)||a.divisionKey.localeCompare(b.divisionKey);
    if(first||second)return first?-1:1;
    return (a.entry.division||'\uffff').localeCompare(b.entry.division||'\uffff')||a.divisionKey.localeCompare(b.divisionKey);
  };
  rows.sort((a, b) => (a.entry.status === 'accepted' ? 0 : 1) - (b.entry.status === 'accepted' ? 0 : 1) || compareDivisions(a,b) || b.total - a.total || a.entry.archerNumber.localeCompare(b.entry.archerNumber, undefined, { numeric: true }) || a.entry.id.localeCompare(b.entry.id));
  const divisions = new Map<string, T[]>();
  for (const row of rows) {
    if (row.entry.status !== 'accepted' || !row.divisionKey || row.classificationStatus!=='legacy'&&(row.classificationStatus!=='eligible'||row.contextStatus!=='known') || ['unscored', 'invalid', 'disputed'].includes(row.status)) continue;
    const group = divisions.get(row.divisionKey) ?? [];
    group.push(row); divisions.set(row.divisionKey, group);
  }
  for (const group of divisions.values()) {
    for (let index = 0; index < group.length; index++) {
      const row = group[index], previous = group[index - 1];
      row.rank = previous?.total === row.total ? previous.rank : index + 1;
      row.gap = group[0].total - row.total;
      row.tied = group.some(other => other !== row && other.total === row.total);
    }
  }
  return rows;
}

export function sortMarks(marks: readonly Mark[], preset: Preset, order: 'low' | 'entered' = 'low'): Mark[] {
  if (order === 'entered') return [...marks];
  return marks.map((mark, index) => ({ mark, index })).sort((a, b) => (markValue(a.mark.symbol, preset) ?? Infinity) - (markValue(b.mark.symbol, preset) ?? Infinity) || (preset.marks.find(mark => mark.symbol === a.mark.symbol)?.tieOrder ?? Infinity) - (preset.marks.find(mark => mark.symbol === b.mark.symbol)?.tieOrder ?? Infinity) || a.index - b.index).map(item => item.mark);
}
