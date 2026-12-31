/** Stable reasons on durable rejection receipts, including devices with queued
 * work from before change review was available. Never infer one from a prefix. */
export const changedRecordReasons={
 scan:'Score changes must retain this record’s original source, evidence file and page. The submitted work is retained for official review.',
 setup:'Score changes cannot change an existing record’s captured assignment. Keep this work for an attributable context correction.'
} as const;
