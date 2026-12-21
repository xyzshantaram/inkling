// Things waiting for a person's yes before they happen: an email, a Google invite, or a change to the assistant
// itself. Code shows them exactly what will happen; confirm_send (agent.ts) only acts in a later message that starts
// with a yes, before the draft expires. Kept in memory, one per person.

export type Draft = {
  kind: "email" | "invite" | "change" | "deploy" | "undo";
  /** Email address, event id or change id. */
  to: string;
  name: string;
  subject?: string;
  from?: string;
  text: string;
  /** For a Google Calendar invite: the call to make once they say yes. */
  invite?: Record<string, unknown>;
  createdAt: number;
  /** How long the yes counts for; 30 minutes unless set. */
  ttlMs?: number;
};

export const drafts = new Map<string, Draft>();

export const YES = /^\s*(yes|yeah|yep|yup|ya|y|sure|ok|okay|send( it)?|go( ahead)?|do it|deploy( it)?|please do|👍|✅)\b/i;

export const draftExpired = (d: Draft) => Date.now() - d.createdAt > (d.ttlMs ?? 30 * 60_000);
