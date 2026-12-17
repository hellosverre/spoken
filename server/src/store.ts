// In-memory state only (no transcript or audio persistence, by design).

import type { Clarify, Plan, Profile, TaskInput, Voice } from "../../shared/contract.ts";
import type { CallSession } from "./call/session.ts";

export interface Task {
  id: string;
  input: TaskInput;
  clarify: Clarify;
  blocked?: { reason: string; alternative?: string };
  answers?: Record<string, string>;
  plan?: Plan;
  createdAt: number;
  /** X-Spoken-Device of the app that created it (history and profile are per device). */
  device?: string;
  /** Profile at task time (the device's, or the default one). */
  profile: Profile;
}

export const tasks = new Map<string, Task>();
export const calls = new Map<string, CallSession>();
export const designedVoices: Voice[] = [];

export let profile: Profile = {
  name: "Sverre",
  hearCall: true,
  personality: "warm",
  lang: "no",
};
export function setProfile(p: Profile) { profile = p; }

const daily = new Map<string, { day: string; n: number }>();

/** The calendar day in Oslo: the daily cap resets at Norwegian midnight, not at 00:00 UTC. */
export function osloDay(at = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Oslo", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** Counts a call for this user today; false if over the limit. */
export function takeCallSlot(user: string, max: number, now = Date.now()): boolean {
  return takeCallSlots([{ user, max }], 1, now);
}

/**
 * Takes `count` calls from every bucket, or from none: a start refused by one limit
 * (the account's, or the last leg of a compare) must not burn the others' slots.
 */
export function takeCallSlots(buckets: { user: string; max: number }[], count = 1, now = Date.now()): boolean {
  if (!canTakeCallSlots(buckets, count, now)) return false;
  const day = osloDay(now);
  for (const b of buckets) daily.set(b.user, { day, n: usedToday(b.user, day) + count });
  return true;
}

/** Whether takeCallSlots would succeed, without counting anything. */
export function canTakeCallSlots(buckets: { user: string; max: number }[], count = 1, now = Date.now()): boolean {
  const day = osloDay(now);
  return buckets.every((b) => usedToday(b.user, day) + count <= b.max);
}

function usedToday(user: string, day: string): number {
  const d = daily.get(user);
  return d && d.day === day ? d.n : 0;
}

export function resetLimits() { daily.clear(); }

/** Drop finished calls after 30 min, old tasks after 2 h and call counters from earlier days. */
export function purge(now = Date.now()) {
  const today = osloDay(now);
  for (const [user, d] of daily) if (d.day !== today) daily.delete(user);
  for (const [id, c] of calls) if (c.isEnded && now - endedAt(c) > 30 * 60_000) calls.delete(id);
  for (const [id, t] of tasks) if (now - t.createdAt > 2 * 3600_000) tasks.delete(id);
}

function endedAt(c: CallSession): number {
  const st = c.events.findLast((e) => e.type === "status" && e.status === "ended") as { at: number } | undefined;
  return st?.at ?? now0();
}

const now0 = () => Date.now();
