import type { Bootstrap, Preset } from './types';

/** A starter configuration, not a universal scoring or coaching rule. */
export const defaultPreset: Preset = {
  id: 'target-30', name: 'Target practice · 30 arrows', version: 1, ends: 10, arrowsPerEnd: 3,
  marks: [{ symbol: 'X', points: 10, tieOrder: 11 }, ...Array.from({ length: 10 }, (_, index) => ({ symbol: String(10 - index), points: 10 - index, tieOrder: 10 - index })), { symbol: 'M', points: 0, tieOrder: 0 }],
  distance: 18, unit: 'm', face: '40 cm', recordPolicy: 'single', openingEnds: 2, closingEnds: 2,
  lowShotThreshold: 6, recoveryTrigger: 6, recoveryTarget: 8, recoveryAcrossEnds: true,
};
export type SampleData = Pick<Bootstrap, 'people' | 'presets' | 'events' | 'entries' | 'groups' | 'lanes' | 'laneVisits' | 'grants' | 'scores' | 'notes' | 'goals' | 'cohorts' | 'evidence'>;

/** Explicit opt-in synthetic examples. Never creates an account, session or authority. */
export function createSampleData(siteId = 'local-sample'): SampleData {
  const prefix = `${siteId}:sample`, eventId = `${prefix}:event`, groupId = `${prefix}:group`, laneId = `${prefix}:lane`;
  const people = Array.from({ length: 9 }, (_, index) => ({ id: `${prefix}:archer:${index + 1}`, name: `Sample Archer ${index + 1}`, externalId: `sample-${index + 1}`, source: 'explicit-sample-data', bowTypes: ['Recurve'], fields: { experience: 'Beginner' }, coachIds: [], guardianIds: [] }));
  const preset = { ...defaultPreset, id: `${prefix}:target-30`, marks: defaultPreset.marks.map(mark => ({ ...mark })) };
  return {
    people, presets: [preset, { ...preset, marks: preset.marks.map(mark => ({ ...mark })), id: `${prefix}:target-36`, name: 'Target practice · 36 arrows', ends: 6, arrowsPerEnd: 6, openingEnds: 1, closingEnds: 1 }],
    events: [{ id: eventId, name: 'Sample club practice', date: '2026-11-24', timezone: 'America/Los_Angeles', status: 'draft', presetId: preset.id, presetVersion: 1, recordPolicy: 'single', participantLive: false, spectatorLive: false, venueLive: false, spectatorIdentity: 'numbers', venueIdentity: 'numbers' }],
    entries: people.map((person, index) => ({ id: `${prefix}:entry:${index + 1}`, eventId, archerId: person.id, name: person.name, archerNumber: String(index + 1), bow: 'Recurve', division: 'Open', groupId: index < 8 ? groupId : null, laneId, distance: 18, unit: 'm', face: preset.face, status: 'accepted', shootingOrder: false })),
    groups: [{ id: groupId, eventId, name: 'Sample group · 8 archers', laneId, entryIds: people.slice(0, 8).map((_, index) => `${prefix}:entry:${index + 1}`) }],
    lanes: [{ id: laneId, name: 'Sample lane 1', distance: 18, unit: 'm', face: '40 cm' }], laneVisits: [], grants: [], scores: [], notes: [], goals: [], cohorts: [], evidence: [],
  };
}
