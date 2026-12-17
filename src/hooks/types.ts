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
  delta?: number;
  uncertain?: boolean;
};

export type Turn = { edits: Edit[]; id?: string };
