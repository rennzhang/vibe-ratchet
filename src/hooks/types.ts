// Only the adapters inspect provider-specific JSON.
export type HookEvent = Record<string, any>;
export type Edit = {
  path: string;
  before?: string | null;
  after?: string;
  added?: boolean;
  fullWrite?: boolean;
  diff?: string;
  applyPatch?: (before: string[]) => string[] | undefined;
  priorPatches?: () => Edit[];
  delta?: number;
  uncertain?: boolean;
  evidenceGap?: "truncated" | "batch-unconfirmed";
};

export type Turn = { edits: Edit[]; id?: string };
