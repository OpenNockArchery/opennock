import type { Bootstrap, Event, RecordPolicy, Round } from './types';
import { roundIdOf } from './types';

/** A stable compatibility view; reads never rewrite queued operations or source history. */
function legacyRound(event: Event): Round {
  return {
    id: event.id, eventId: event.id, name: 'Round 1', ordinal: 1,
    presetId: event.presetId, presetVersion: event.presetVersion,
    status: event.status === 'closed' || event.status === 'published' ? 'closed' : 'open',
    policyDeclarations: [{ id: `${event.id}:initial`, policy: event.recordPolicy, kind: 'initial',
      effectiveAt: `${event.date}T00:00:00.000Z`, actorId: 'legacy', scope: 'whole-round' }],
  };
}

export function roundsForEvent(data: Pick<Bootstrap, 'rounds'>, event: Event): Round[] {
  const rounds = (data.rounds ?? []).filter(round => round.eventId === event.id);
  if (!rounds.some(round => round.id === event.id)) rounds.push(legacyRound(event));
  return rounds.sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
}

export function findRound(data: Pick<Bootstrap, 'events' | 'rounds'>, ref: { eventId: string; roundId?: string }): Round | undefined {
  const event = data.events.find(candidate => candidate.id === ref.eventId);
  return event ? roundsForEvent(data, event).find(round => round.id === roundIdOf(ref)) : undefined;
}

export function roundPreset(data: Pick<Bootstrap, 'presets'>, round: Round) {
  return data.presets.find(preset => preset.id === round.presetId && preset.version === round.presetVersion);
}

/** Declaration append order is authoritative; client clocks cannot reorder a ruling. */
export function roundPolicy(round: Round): RecordPolicy {
  const declaration = round.policyDeclarations.at(-1);
  if (!declaration) throw new Error('A round must contain its initial policy declaration.');
  return declaration.policy;
}
