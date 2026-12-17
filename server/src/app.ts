import nodeCrypto from "node:crypto";
// REST + live WebSocket per CONTRACT.md, plus the Telnyx webhook and media socket.

import type { Server, ServerWebSocket } from "bun";
import { isPriceRule, uiText } from "./call/ui-text.ts";
import { parseErrand } from "./call/style.ts";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Clarify, FeedbackInput, LiveCommand, Plan, Profile, TaskInput } from "../../shared/contract.ts";
import { timingSafeEqual } from "node:crypto";
import { callLangFor } from "./call/lines.ts";
import { MockLine } from "./call/mock-line.ts";
import { MockLlm } from "./llm/mock.ts";
import { CallSession } from "./call/session.ts";
import { CompareMockLine, CompareMockLlm, INFO_APPROVALS, compares, createCompare, stateOf } from "./call/compare.ts";
import { TelnyxLine, telnyxBalance } from "./call/telnyx-line.ts";
import { ElksLine, elksSecretOk } from "./call/elks-line.ts";
import { VonageLine } from "./call/vonage-line.ts";
import { createInbound, rememberOutbound, takeIncoming, vonageSigned } from "./call/inbound.ts";
import { config } from "./config.ts";
import { lookup } from "./directory.ts";
import { createLlm } from "./llm/index.ts";
import type { LlmProvider, TaskForLlm } from "./llm/types.ts";
import { EMERGENCY_ALTERNATIVE, checkGoal, checkNumber, disclosureLine, ensureDisclosure } from "./safety.ts";
import { calls, canTakeCallSlots, profile as defaultProfile, purge, setProfile, takeCallSlots, tasks } from "./store.ts";
import { FallbackDb, isDeviceId, type Db } from "./db.ts";
import { createAuth, type Auth } from "./auth.ts";
import { audioHub } from "./call/audio-hub.ts";
import { designVoice, listVoices, voiceForCall } from "./voice/voices.ts";

// Words that come up on service calls in Norwegian; boosted in Scribe on every call.
// "sjefen" was heard as "rektor" on call #3.
const CALL_LEXICON = [
  "KI", "sjef", "sjefen", "sjefen min", "bestille", "bestilling", "bestillingen", "henting", "hente", "levering",
  "levere", "pepperoni", "pizza", "kroner", "klokka", "navnet", "navn", "telefonnummer", "adresse", "betale",
  "betaling", "kort", "vipps", "kontant", "ett øyeblikk", "vent litt", "på vent", "minutter", "time", "timen",
  "avbestille", "reservere", "bord", "ledig", "stengt", "åpent", "allergi", "glutenfri", "laktosefri",
];
// The same for English calls. Norwegian names from the task (Storo, Grünerløkka) still come first.
const CALL_LEXICON_EN = [
  "AI", "pickup", "pick up", "delivery", "order", "pepperoni", "pizza", "kroner", "o'clock", "name",
  "phone number", "address", "pay", "card", "Vipps", "cash", "one moment", "hold on", "on hold", "minutes",
  "appointment", "cancel", "reserve", "table", "available", "closed", "open", "allergy", "gluten-free", "lactose-free",
];

type WsData = { kind: "live"; callId: string; unsub?: () => void } | { kind: "media"; callId: string; line: TelnyxLine } | { kind: "elks"; line?: ElksLine } | { kind: "vonage"; line: VonageLine };

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Spoken-User, X-Spoken-Passcode, X-Spoken-Device, Authorization",
};

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: CORS });
const err = (status: number, error: string) => json({ error }, status);

async function body(req: Request): Promise<any> {
  try { return await req.json(); } catch { return null; }
}

const id = (p: string) => `${p}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

/** Who is calling, for limits: the real client IP (Cloudflare's header), never a client-chosen value. */
function userKey(req: Request, server: Server<WsData>): string {
  return req.headers.get("cf-connecting-ip") || server.requestIP(req)?.address || "local";
}

/** Requests through the public tunnel carry cf-connecting-ip; local tools and tests don't. */
const isPublic = (req: Request) => req.headers.has("cf-connecting-ip");

// Per-IP limits on the routes that spend LLM or ElevenLabs credit.
const hits = new Map<string, number[]>();
/** The longest window any limiter in this file uses; older hits can never count again. */
const LONGEST_WINDOW_MS = 60 * 60_000;

/** Drops limiter keys with no hit inside the longest window, so one-off IPs don't pile up for the server's lifetime. */
export function sweepLimits(now = Date.now()) {
  for (const m of [hits, passFails]) {
    for (const [key, ts] of m) if (!ts.some((t) => now - t < LONGEST_WINDOW_MS)) m.delete(key);
  }
}

function overLimit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) { hits.set(key, recent); return true; }
  recent.push(now);
  hits.set(key, recent);
  return false;
}

/** Telnyx signs each webhook with ed25519 over "timestamp|body". Checked when TELNYX_PUBLIC_KEY is set. */
function telnyxSigned(req: Request, raw: string): boolean {
  const key = process.env.TELNYX_PUBLIC_KEY;
  if (!key) return true;
  const sig = req.headers.get("telnyx-signature-ed25519");
  const ts = req.headers.get("telnyx-timestamp");
  if (!sig || !ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  try {
    const pub = nodeCrypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key, "base64")]), format: "der", type: "spki" });
    return nodeCrypto.verify(null, Buffer.from(`${ts}|${raw}`), pub, Buffer.from(sig, "base64"));
  } catch { return false; }
}

function taskForLlm(input: TaskInput, profile: Profile): TaskForLlm {
  return { text: input.text, lang: input.lang, callLang: input.callLang ?? callLangFor(input.text, config.callLang), phone: input.phone, profile };
}

/** Requests carrying a valid Bearer token → the account's data key (set in fetch, read by deviceOf). */
const accountKey = new WeakMap<Request, string>();
/** Account-scoped rate-limit key (IP limits stay as they are). */
const acctKey = (req: Request) => `acct:${accountKey.get(req) ?? "none"}`;
const REAL_CALLS_PER_ACCOUNT_DAY = 10;

/** The app's device id (header, or ?device= for GET /api/calls). */
/** Valid 2–3 distinct places for a parallel info call: the planner's targets, else numbers typed in the request. */
function planTargets(fromLlm: { name: string; phone?: string }[] | undefined, text: string): { name: string; phone: string }[] | undefined {
  const raw = (fromLlm ?? []).map((t) => ({ name: t.name, phone: t.phone ?? "" }));
  if (raw.filter((t) => t.phone).length < 2) {
    raw.length = 0;
    for (const m of text.match(/\+?\d[\d \-]{6,16}\d/g) ?? []) raw.push({ name: "", phone: m });
  }
  const out: { name: string; phone: string }[] = [];
  for (const t of raw) {
    const n = checkNumber(t.phone.replace(/[ \-]/g, ""));
    if (!n.ok || out.some((o) => o.phone === n.e164)) continue;
    out.push({ name: t.name.trim().slice(0, 80) || n.e164.replace(/^\+47(\d{2})(\d{2})(\d{2})(\d{2})$/, "$1 $2 $3 $4"), phone: n.e164 });
  }
  return out.length >= 2 ? out.slice(0, 3) : undefined;
}

function deviceOf(req: Request): string | undefined {
  // Every data route is behind the login gate: the account's data key, whatever device this is.
  // (X-Spoken-Device is only a hint for linking, in /api/auth/verify.)
  return accountKey.get(req);
}

function validTask(b: any): TaskInput | string {
  if (!b || typeof b.text !== "string" || !b.text.trim()) return "text is required";
  if (b.text.length > 1000) return "text is too long (max 1000)";
  if (b.lang !== undefined && b.lang !== "no" && b.lang !== "en") return "lang must be no or en";
  if (b.callLang !== undefined && b.callLang !== "no" && b.callLang !== "en") return "callLang must be no or en";
  if (b.phone !== undefined && typeof b.phone !== "string") return "phone must be a string";
  return { text: b.text.trim(), lang: b.lang ?? "no", ...(b.callLang ? { callLang: b.callLang } : {}), phone: b.phone?.trim() || undefined, contactId: b.contactId };
}

function validFeedback(b: any): FeedbackInput | string {
  if (!b || typeof b !== "object") return "body is required";
  if (b.source !== "call" && b.source !== "profile") return "source must be call or profile";
  if (b.rating !== undefined && b.rating !== null && b.rating !== "up" && b.rating !== "down") return "rating must be up or down";
  if (b.comment !== undefined && b.comment !== null && typeof b.comment !== "string") return "comment must be a string";
  if (b.callId !== undefined && b.callId !== null && (typeof b.callId !== "string" || !/^[\w-]{1,64}$/.test(b.callId))) return "callId is invalid";
  const comment = typeof b.comment === "string" ? b.comment.trim() : "";
  if (comment.length > 1000) return "comment is too long (max 1000)";
  const rating = b.rating ?? undefined;
  if (!rating && !comment) return "rating or comment is required";
  return { source: b.source, ...(rating ? { rating } : {}), ...(comment ? { comment } : {}), ...(b.callId ? { callId: b.callId } : {}) };
}

function validProfile(b: any): Profile | string {
  if (!b || typeof b.name !== "string") return "name is required";
  if (b.personality && !["warm", "neutral", "short"].includes(b.personality)) return "bad personality";
  if (b.lang && !["no", "en"].includes(b.lang)) return "bad lang";
  const str = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
  if (b.reason != null && !["deaf", "hard_of_hearing", "speech", "anxiety", "other"].includes(b.reason)) return "bad reason";
  if (b.reasonMode != null && !["always", "when_helpful", "never"].includes(b.reasonMode)) return "bad reasonMode";
  const reason = b.reason ?? undefined;
  return {
    name: b.name.trim().slice(0, 80),
    phone: str(b.phone, 20),
    address: str(b.address),
    email: str(b.email),
    allergies: str(b.allergies),
    hearCall: b.hearCall !== false,
    voiceId: str(b.voiceId, 64),
    personality: b.personality ?? "warm",
    lang: b.lang ?? "no",
    ...(reason ? { reason, reasonText: reason === "other" ? str(b.reasonText, 60) : undefined, reasonMode: b.reasonMode ?? "when_helpful" } : {}),
  };
}

export function createApp(llm: LlmProvider = createLlm(), db: Db = new FallbackDb(null), auth: Auth = createAuth(db)) {
  /** The device's saved profile, or the default one (demo without a device id). */
  async function profileFor(device?: string): Promise<Profile> {
    if (!device) return defaultProfile;
    return (await db.getProfile(device)) ?? { ...defaultProfile, name: "" };
  }

  const inbound = createInbound(llm, db);
  void llm.warm?.(); // open the LLM connection before the first call
  setInterval(() => { purge(); sweepLimits(); auth.sweep(); }, 60_000).unref?.();

  async function createTask(req: Request) {
    const v = validTask(await body(req));
    if (typeof v === "string") return err(400, v);
    const taskId = id("t");
    const device = deviceOf(req);
    const profile = await profileFor(device);
    const goal = checkGoal(v.text);
    const num = v.phone ? checkNumber(v.phone) : null;
    let clarify: Clarify;
    let blocked: { reason: string; alternative?: string } | undefined;
    if (!goal.ok) blocked = { reason: goal.reason };
    else if (num && !num.ok) blocked = { reason: num.reason, alternative: num.alternative };
    if (blocked) {
      clarify = { taskId, summary: blocked.reason, questions: [] };
    } else {
      const c = await llm.clarify(taskForLlm(v, profile));
      clarify = { taskId, summary: c.summary, questions: c.questions };
    }
    if (blocked?.reason.startsWith("Nødnummer")) blocked.alternative = EMERGENCY_ALTERNATIVE;
    tasks.set(taskId, { id: taskId, input: v, clarify, blocked, createdAt: Date.now(), device, profile });
    return json(clarify);
  }

  async function answerTask(taskId: string, req: Request) {
    const t = tasks.get(taskId);
    if (!t || t.device !== deviceOf(req)) return err(404, "unknown task");
    const b = await body(req);
    const answers: Record<string, string> = {};
    if (b?.answers && typeof b.answers === "object") {
      for (const [k, val] of Object.entries(b.answers)) if (typeof val === "string") answers[k.slice(0, 40)] = val.slice(0, 300);
    }
    t.answers = answers;
    const profile = t.profile;
    const voiceId = profile.voiceId || config.elevenlabs.defaultVoice;
    const callLang = t.input.callLang ?? callLangFor(t.input.text, config.callLang);
    const opening = ensureDisclosure("", profile, callLang);
    if (t.blocked) {
      t.plan = { taskId, callee: { name: "", phone: "", source: "user" }, goal: t.input.text, opening, willShare: [], needsApprovalFor: [], voiceId, blocked: t.blocked };
      return json(t.plan);
    }
    const p = await llm.plan(taskForLlm(t.input, profile), answers);
    // A saved contact (TaskInput.contactId) gives the number and the name.
    const contact = t.device && t.input.contactId ? (await db.listContacts(t.device)).find((c) => c.id === t.input.contactId) : undefined;
    if (contact) p.calleeName = contact.name;
    const rawPhone = contact?.phone || t.input.phone || answers.phone || p.phone || lookup(t.input.text)?.phone;
    const source: Plan["callee"]["source"] = contact ? "contact" : t.input.phone || answers.phone ? "user" : lookup(t.input.text) ? "lookup" : "user";
    // 2–3 named places/numbers (or "cheapest"): the plan lists all of them and the app POSTs /api/compare.
    const targets = planTargets(p.targets, t.input.text);
    if (targets) {
      p.calleeName = targets[0]!.name;
      p.goal = callLang === "en"
        ? `ask ${targets.length} places for the price and the earliest time: ${t.input.text}`
        : `spørre ${targets.length} steder om pris og tidligste tid: ${t.input.text}`;
      p.needsApprovalFor = [...INFO_APPROVALS[callLang]];
    }
    let blocked: Plan["blocked"];
    let phone = "";
    if (targets) phone = targets[0]!.phone;
    else if (!rawPhone) blocked = { reason: uiText(t.input.lang).noNumber };
    else {
      const n = checkNumber(rawPhone);
      if (n.ok) phone = n.e164;
      else blocked = { reason: n.reason, alternative: n.alternative };
    }
    const goalCheck = checkGoal(targets ? t.input.text : p.goal);
    if (!goalCheck.ok) blocked = { reason: goalCheck.reason };
    t.plan = {
      taskId,
      callee: { name: p.calleeName, phone, source },
      ...(targets && !blocked ? { targets } : {}),
      goal: p.goal,
      opening,
      willShare: p.willShare.includes("name") ? p.willShare : ["name", ...p.willShare],
      needsApprovalFor: (targets || p.needsApprovalFor.some(isPriceRule)) ? p.needsApprovalFor : [uiText(t.input.lang).anyPrice, ...p.needsApprovalFor],
      voiceId,
      callLang,
      ...(blocked ? { blocked } : {}),
    };
    return json(t.plan);
  }

  async function startCall(taskId: string, req: Request, server: Server<WsData>) {
    const t = tasks.get(taskId);
    if (!t || t.device !== deviceOf(req)) return err(404, "unknown task");
    const b = await body(req);
    if (b?.approved !== true) return err(400, "approved: true is required (the user must tap OK)");
    if (!t.plan) return err(409, "answer the questions first (POST /api/tasks/:id/answers)");
    if (t.plan.blocked) return err(403, t.plan.blocked.reason + (t.plan.blocked.alternative ? ` ${t.plan.blocked.alternative}` : ""));
    const num = checkNumber(t.plan.callee.phone);
    if (!num.ok) return err(403, num.reason);
    // No (or a wrong) demo passcode → this call runs in mock mode: scripted callee, mock agent.
    // Wrong passcodes are limited per client IP so the code can't be guessed.
    const passKey = `pass:${userKey(req, server)}`;
    if (wrongPasscodes(passKey) >= 5) return err(429, "For mange feil koder. Prøv igjen om en time.");
    const pass = passcodeCheck(req.headers.get("x-spoken-passcode"));
    if (pass === "wrong") noteWrongPasscode(passKey);
    const realProvider = config.callProvider === "telnyx" || config.callProvider === "46elks" || config.callProvider === "vonage";
    const real = realProvider && pass === "ok";
    if (realProvider && !real) console.log(`[call] passcode ${pass}: mock mode`);
    // CALL_ALLOWLIST=* lets passcode holders call any number (emergency numbers stay blocked in checkNumber).
    if (real && !config.callAllowlist.includes("*") && !config.callAllowlist.includes(num.e164)) {
      return err(403, "Dette nummeret er ikke på CALL_ALLOWLIST for ekte samtaler.");
    }
    if (real && config.callProvider === "telnyx") {
      // Prepaid Telnyx balance: log it before every real call, refuse when it can't cover one.
      const bal = await telnyxBalance();
      console.log(`[telnyx] balance before call: ${bal === null ? "unknown" : `$${bal.toFixed(2)}`}`);
      if (bal !== null && bal < config.minBalanceUsd) {
        return err(402, `Telnyx-saldoen er for lav ($${bal.toFixed(2)}, minst $${config.minBalanceUsd.toFixed(2)} trengs). Fyll på før neste samtale.`);
      }
    }
    const slotErr = takeSlots(req, server, real, 1);
    if (slotErr) return slotErr;

    // The call language can still be changed on the plan screen (POST …/start {callLang}).
    if (b.callLang === "no" || b.callLang === "en") t.plan.callLang = b.callLang;
    const maxSec = typeof b.maxSec === "number" && b.maxSec > 10 ? Math.min(b.maxSec, config.maxCallSec) : config.maxCallSec;
    const callId = id("c");
    const keyt = keyterms(t.input.text, t.plan.callee.name, t.profile.name, t.plan.goal, t.plan.callLang);
    const line = real && config.callProvider === "vonage"
      ? new VonageLine({ callId, to: num.e164, voiceId: voiceForCall(t.plan.voiceId, t.plan.callLang ?? "no"), lang: t.plan.callLang ?? "no", keyterms: keyt, maxSec })
      : real && config.callProvider === "46elks"
      ? new ElksLine({ callId, to: num.e164, voiceId: voiceForCall(t.plan.voiceId, t.plan.callLang ?? "no"), lang: t.plan.callLang ?? "no", keyterms: keyt, maxSec })
      : real
      ? new TelnyxLine({ callId, to: num.e164, voiceId: voiceForCall(t.plan.voiceId, t.plan.callLang ?? "no"), lang: t.plan.callLang ?? "no", keyterms: keyterms(t.input.text, t.plan.callee.name, t.profile.name, t.plan.goal, t.plan.callLang), maxSec })
      : new MockLine(realProvider ? 1 : config.mockSpeed, "pizza", t.plan.callLang ?? "no");
    const fnr = typeof b.fnr === "string" && /^\d{11}$/.test(b.fnr) && t.plan.willShare.includes("fnr") ? b.fnr : undefined;
    const callLlm = realProvider && !real ? new MockLlm(15) : llm; // the mock callee follows the mock agent's script
    const session = new CallSession({ callId, taskId, plan: structuredClone(t.plan), profile: { ...t.profile, lang: t.input.lang ?? t.profile.lang }, line, llm: callLlm, secrets: { fnr }, maxSec, taskText: t.input.text });
    // History: the call's summary (never the transcript) is saved for the device when it ends.
    if (t.device) {
      const device = t.device, calleeName = t.plan.callee.name;
      const unsub = session.subscribe((ev) => {
        if (ev.type !== "result") return;
        unsub();
        void db.saveResult(device, ev.result, calleeName).catch((e) => console.warn("[db] saveResult:", (e as Error).message));
      });
    }
    calls.set(callId, session);
    // "Hear the call": the owner's app may listen on /api/calls/:id/audio until the call ends.
    audioHub.open(callId, t.device, t.profile.hearCall !== false);
    const endAudio = session.subscribe((ev) => { if (ev.type === "result") { endAudio(); audioHub.close(callId); } });
    if (real && config.callProvider === "vonage") rememberOutbound({ callee: num.e164, calleeName: t.plan.callee.name, device: t.device, taskText: t.input.text, profile: t.profile, callId, lang: t.plan.callLang ?? "no" });
    void session.start();
    const mode = real ? "real" : "mock";
    return json({ callId, mode, ...(pass === "wrong" ? { passcode: "wrong" } : {}) });
  }

  /** Counts `count` calls against the IP, the account and (real calls) the account's real-call cap, all or none. */
  function takeSlots(req: Request, server: Server<WsData>, real: boolean, count: number): Response | undefined {
    const base = [{ user: userKey(req, server), max: config.maxCallsPerDay }, { user: acctKey(req), max: config.maxCallsPerDay }];
    const realCap = { user: `real:${acctKey(req)}`, max: REAL_CALLS_PER_ACCOUNT_DAY };
    if (takeCallSlots(real ? [...base, realCap] : base, count)) return undefined;
    return canTakeCallSlots(base, count)
      ? err(429, `Maks ${REAL_CALLS_PER_ACCOUNT_DAY} ekte samtaler per dag.`)
      : err(429, `Maks ${config.maxCallsPerDay} samtaler per dag.`);
  }

  /** Compare: 2–3 info-only calls at once. Same checks as startCall, applied to every leg. */
  async function startCompare(req: Request, server: Server<WsData>) {
    const b = await body(req);
    const v = validTask({ text: b?.text, lang: b?.lang, callLang: b?.callLang });
    if (typeof v === "string") return err(400, v);
    const ts = b?.targets;
    if (!Array.isArray(ts) || ts.length < 2 || ts.length > 3) return err(400, "targets must have 2–3 entries");
    const targets: { name: string; e164: string }[] = [];
    for (const t of ts) {
      if (typeof t?.name !== "string" || !t.name.trim() || typeof t?.phone !== "string") return err(400, "each target needs name and phone");
      const n = checkNumber(t.phone);
      if (!n.ok) return err(403, n.reason + (n.alternative ? ` ${n.alternative}` : ""));
      targets.push({ name: t.name.trim().slice(0, 80), e164: n.e164 });
    }
    const goal = checkGoal(v.text);
    if (!goal.ok) return err(403, goal.reason);
    const passKey = `pass:${userKey(req, server)}`;
    if (wrongPasscodes(passKey) >= 5) return err(429, "For mange feil koder. Prøv igjen om en time.");
    const pass = passcodeCheck(req.headers.get("x-spoken-passcode"));
    if (pass === "wrong") noteWrongPasscode(passKey);
    const realProvider = config.callProvider === "telnyx" || config.callProvider === "46elks" || config.callProvider === "vonage";
    const real = realProvider && pass === "ok";
    if (real && !config.callAllowlist.includes("*")) {
      const bad = targets.find((t) => !config.callAllowlist.includes(t.e164));
      if (bad) return err(403, "Dette nummeret er ikke på CALL_ALLOWLIST for ekte samtaler.");
    }
    if (overLimit(`compare:${userKey(req, server)}`, 6, 10 * 60_000)) return err(429, "For mange sammenligninger. Vent litt og prøv igjen.");
    const slotErr = takeSlots(req, server, real, targets.length);
    if (slotErr) return slotErr;

    const profile = await profileFor(deviceOf(req));
    const callLang = v.callLang ?? callLangFor(v.text, config.callLang);
    const voiceId = voiceForCall(profile.voiceId, callLang);
    const maxSec = Math.min(90, config.maxCallSec); // info calls stay short
    const id_ = id("cmp");
    const legs = targets.map((t, i) => {
      const callId = id("c");
      const keyt = keyterms(v.text, t.name, profile.name, v.text, callLang);
      const opts = { callId, to: t.e164, voiceId, lang: callLang, keyterms: keyt, maxSec };
      const line = real
        ? config.callProvider === "vonage" ? new VonageLine(opts) : config.callProvider === "46elks" ? new ElksLine(opts) : new TelnyxLine(opts)
        : new CompareMockLine(i, t.name, realProvider ? 1 : config.mockSpeed, callLang);
      return { name: t.name, phone: t.e164, callId, line, llm: real ? llm : new CompareMockLlm(callLang) };
    });
    const c = createCompare({
      id: id_, text: v.text, lang: v.lang, callLang, mode: real ? "real" : "mock", device: deviceOf(req), profile, voiceId,
      opening: ensureDisclosure("", profile, callLang), maxSec, legs,
    });
    return json({ compareId: c.id, mode: c.mode, legs: c.legs.map((l) => ({ name: l.name, callId: l.callId })), ...(pass === "wrong" ? { passcode: "wrong" } : {}) });
  }

  function keyterms(text: string, callee: string, userName: string, goal = "", lang: "no" | "en" = "no"): string[] {
    // Names and nouns from the task, then the call lexicon. Scribe realtime allows 50.
    const fromTask = `${callee} ${text}`.match(/[A-ZÆØÅ][\wæøåÆØÅ']{2,}|\b[\wæøå]{6,}\b/g) ?? [];
    // The ordered item as one phrase: «cola zero» was heard as «barne-gulag, zero» (c_cc7521a0c46d).
    const item = parseErrand(goal, userName).item?.replace(/^(en|ei|et|én|to|tre|fire|fem|seks|\d+)\s+/i, "").trim();
    return [...new Set([lang === "en" ? "AI assistant" : "KI-assistent", userName, ...(item && item.length <= 40 ? [item] : []), ...fromTask.map((w) => w.trim()), ...(lang === "en" ? CALL_LEXICON_EN : CALL_LEXICON)].filter(Boolean))].slice(0, 50);
  }

  async function route(req: Request, server: Server<WsData>): Promise<Response | undefined> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const m = req.method;
    if (m === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (path === "/health") return json({ ok: true, callProvider: config.callProvider, llm: llm.name });
    // Ops only: read a finished call on the box itself (tunnel requests carry cf-connecting-ip and are refused).
    {
      const m2 = path.match(/^\/internal\/calls\/([\w-]+)$/);
      if (m2 && m === "GET") {
        if (isPublic(req) || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(server.requestIP(req)?.address ?? "")) return err(404, "not found");
        const s = calls.get(m2[1]!);
        return s ? json({ status: s.status, result: s.result, transcript: s.transcript, events: s.events.filter((e: any) => e.type === "debug" || e.type === "note").slice(-200) }) : err(404, "unknown call");
      }
    }

    // Every /api route except /api/auth/* needs a valid session (Authorization header, or ?token= for
    // websockets). Webhooks and media sockets (/vonage, /telnyx, /elks) keep their own per-call tokens.
    if (path.startsWith("/api/") && !path.startsWith("/api/auth/") && !accountKey.has(req)) {
      return err(401, "login required");
    }

    // Live audio, binary frames (see call/audio-hub.ts). Browsers can't set headers on a websocket,
    // so the device and the optional session token come in the query string.
    const audio = path.match(/^\/api\/calls\/([\w-]+)\/audio$/);
    if (audio && m === "GET") {
      const callId = audio[1]!;
      const q = url.searchParams;
      const key = accountKey.get(req);
      if (!audioHub.allows(callId, key)) return err(403, "no live audio for this call");
      if (server.upgrade(req, { data: { kind: "audio", callId } satisfies WsData })) return undefined;
      return err(426, "websocket upgrade required");
    }

    const live = path.match(/^\/api\/calls\/([\w-]+)\/live$/);
    if (live && m === "GET") {
      const callId = live[1]!;
      if (!calls.has(callId)) return err(404, "unknown call");
      if (server.upgrade(req, { data: { kind: "live", callId } satisfies WsData })) return undefined;
      return err(426, "websocket upgrade required");
    }

    if (path === "/telnyx/media") {
      const line = TelnyxLine.authorize(url.searchParams.get("call") ?? "", url.searchParams.get("t") ?? "");
      if (!line) return new Response("forbidden", { status: 403 });
      if (server.upgrade(req, { data: { kind: "media", callId: url.searchParams.get("call")!, line } satisfies WsData })) return undefined;
      return new Response("upgrade required", { status: 426 });
    }

    // Vonage Voice API websocket: per-call token in the URI of the NCCO connect action.
    if (path === "/vonage/media") {
      const line = VonageLine.authorize(url.searchParams.get("call") ?? "", url.searchParams.get("t") ?? "");
      console.log(`[vonage] media socket request: ${line ? "ok" : "refused"} upgrade=${req.headers.get("upgrade") ?? "-"} proto=${req.headers.get("sec-websocket-protocol") ?? "-"}`);
      if (!line) return new Response("forbidden", { status: 403 });
      if (server.upgrade(req, { data: { kind: "vonage", line } satisfies WsData })) return undefined;
      return new Response("upgrade required", { status: 426 });
    }

    // Inbound: the shop rings our number back (answer URL). Returns the NCCO; see call/inbound.ts.
    if (path === "/vonage/answer" && (m === "GET" || m === "POST")) return inbound.handleAnswer(req);
    // The app polls this while open; 204 = nothing, else {callId, callerName, topic} once.
    if (path === "/api/incoming" && m === "GET") {
      const device = deviceOf(req);
      if (!device) return err(400, "device is required");
      const c = takeIncoming(device);
      return c ? json(c) : new Response(null, { status: 204, headers: CORS });
    }

    // Vonage call events (JSON): started/ringing/answered/completed/busy/… ; token is per call.
    if (path === "/vonage/event" && m === "POST") {
      if (!vonageSigned(req)) return new Response("bad signature", { status: 401 });
      const b = await body(req);
      if (!url.searchParams.has("call")) { inbound.handleEvent(b); return new Response("ok"); } // inbound leg: matched by uuid
      if (url.searchParams.get("leg") === "ws") { console.log(`[vonage] ws leg event: ${JSON.stringify(b).slice(0, 400)}`); return new Response("ok"); }
      const ok = VonageLine.handleEvent(url.searchParams.get("call") ?? "", url.searchParams.get("t") ?? "", b);
      return ok ? new Response("ok") : new Response("forbidden", { status: 403 });
    }

    // 46elks Realtime Voice: the websocket number's websocket_url is wss://…/elks/media?t=<ELKS_WS_SECRET>.
    // The call is matched to a pending ElksLine by the `hello` message.
    if (path === "/elks/media") {
      if (config.callProvider !== "46elks" || !elksSecretOk(url.searchParams.get("t"))) return new Response("forbidden", { status: 403 });
      if (server.upgrade(req, { data: { kind: "elks" } satisfies WsData })) return undefined;
      return new Response("upgrade required", { status: 426 });
    }

    // whenhangup: form-encoded call result (state, cost, duration). Token is per call.
    if (path === "/elks/whenhangup" && m === "POST") {
      const form = Object.fromEntries(new URLSearchParams(await req.text())) as Record<string, string>;
      const ok = ElksLine.handleHangup(url.searchParams.get("call") ?? "", url.searchParams.get("t") ?? "", form);
      return ok ? new Response("ok") : new Response("forbidden", { status: 403 });
    }

    if (path === "/telnyx/webhook" && m === "POST") {
      const raw = await req.text();
      if (!telnyxSigned(req, raw)) return new Response("bad signature", { status: 401 });
      let b: any = null;
      try { b = JSON.parse(raw); } catch { /* ignored below */ }
      try { TelnyxLine.handleWebhook(b); } catch (e) { console.error("[telnyx] webhook failed:", (e as Error).message); }
      return new Response("ok");
    }

    if (path === "/api/tasks" && m === "POST") {
      if (overLimit(`task:${userKey(req, server)}`, 30, 10 * 60_000) || overLimit(`task:${acctKey(req)}`, 30, 10 * 60_000)) return err(429, "For mange forespørsler. Vent litt og prøv igjen.");
      return createTask(req);
    }
    let r = path.match(/^\/api\/tasks\/([\w-]+)\/answers$/);
    if (r && m === "POST") return answerTask(r[1]!, req);
    r = path.match(/^\/api\/tasks\/([\w-]+)\/call$/);
    if (r && m === "POST") return startCall(r[1]!, req, server);

    if (path === "/api/compare" && m === "POST") return startCompare(req, server);
    r = path.match(/^\/api\/compare\/([\w-]+)$/);
    if (r && m === "GET") {
      const c = compares.get(r[1]!);
      return c ? json(stateOf(c)) : err(404, "unknown comparison (kept 30 min, in memory only)");
    }

    r = path.match(/^\/api\/calls\/([\w-]+)\/hangup$/);
    if (r && m === "POST") {
      const s = calls.get(r[1]!);
      if (!s) return err(404, "unknown call");
      s.command({ type: "hangup" });
      return json({ ok: true });
    }
    r = path.match(/^\/api\/calls\/([\w-]+)$/);
    if (r && m === "GET") {
      const s = calls.get(r[1]!);
      if (!s) return err(404, "unknown call (results are kept 30 min, in memory only)");
      if (!s.result) return json({ status: s.status, inProgress: true }, 202);
      return json(s.result);
    }

    if (path.startsWith("/api/auth/")) {
      const authz = req.headers.get("authorization");
      if (path === "/api/auth/start" && m === "POST") {
        const b = await body(req);
        const r = await auth.start(b?.phone, userKey(req, server));
        return r.ok ? json(r.value) : err(r.status, r.error);
      }
      if (path === "/api/auth/verify" && m === "POST") {
        const b = await body(req);
        const r = await auth.verify(b?.phone, b?.code, b?.device ?? req.headers.get("x-spoken-device"));
        return r.ok ? json({ token: r.value.token, phone: r.value.phone, expiresAt: r.value.expiresAt }) : err(r.status, r.error);
      }
      if (path === "/api/auth/me" && m === "GET") {
        const me = await auth.resolve(authz);
        return me ? json({ phone: me.phone }) : err(401, "not logged in");
      }
      if (path === "/api/auth/logout" && m === "POST") {
        await auth.logout(authz);
        return json({ ok: true });
      }
      return err(404, "not found");
    }

    // Erase the account and all its data (GDPR). Bearer token only; 204 on success.
    if (path === "/api/account" && m === "DELETE") {
      const r = await auth.deleteAccount(req.headers.get("authorization"));
      return r.ok ? new Response(null, { status: 204, headers: CORS }) : err(r.status, r.error);
    }

    if (path === "/api/feedback" && m === "POST") {
      if (overLimit(`feedback:${userKey(req, server)}`, 20, 10 * 60_000)) return err(429, "For mange tilbakemeldinger. Prøv igjen senere.");
      const device = deviceOf(req);
      if (!device) return err(400, "X-Spoken-Device header (a UUID) is required");
      const v = validFeedback(await body(req));
      if (typeof v === "string") return err(400, v);
      try { await db.saveFeedback(device, v); } catch (e) { console.warn("[db] saveFeedback:", (e as Error).message); return err(500, "Kunne ikke lagre tilbakemeldingen."); }
      return json({ ok: true }, 201);
    }

    if (path === "/api/voices" && m === "GET") return json(listVoices());
    if (path === "/api/voices/design" && m === "POST") {
      if (overLimit(`voice:${userKey(req, server)}`, 5, 60 * 60_000)) return err(429, "For mange stemmer laget. Prøv igjen om en time.");
      const b = await body(req);
      if (typeof b?.description !== "string" || b.description.trim().length < 5) return err(400, "description is required");
      return json(await designVoice(b.description));
    }

    if (path === "/api/profile" && m === "GET") {
      const device = deviceOf(req);
      return json(device ? await profileFor(device) : defaultProfile);
    }
    if (path === "/api/profile" && m === "PUT") {
      const raw = await body(req);
      const v = validProfile(raw);
      if (typeof v === "string") return err(400, v);
      const device = deviceOf(req);
      // Screens that don't know about the voice must not erase it: keep the saved one unless sent.
      if (device && (raw?.voiceId === undefined || raw?.voiceId === null)) {
        const prev = await db.getProfile(device);
        if (prev?.voiceId) v.voiceId = prev.voiceId;
      }
      // Same for the reason: absent key = keep, explicit null = the user cleared it.
      if (device && raw?.reason === undefined) {
        const prev = await db.getProfile(device);
        if (prev?.reason) Object.assign(v, { reason: prev.reason, reasonText: prev.reasonText, reasonMode: prev.reasonMode });
      }
      if (device) await db.putProfile(device, v);
      else if (isPublic(req)) return err(400, "X-Spoken-Device is required");
      else setProfile(v);
      return json(v);
    }

    // The built web app (web/dist) is served from here, so the phone uses one origin for
    // the page, REST and the live socket.
    if (m === "GET" && !path.startsWith("/api/") && !path.startsWith("/telnyx/") && !path.startsWith("/elks/") && !path.startsWith("/vonage/")) {
      const page = await webFile(path);
      if (page) return page;
    }
    // Contacts and call history are per device.
    if (path === "/api/contacts" || path.startsWith("/api/contacts/") || (path === "/api/calls" && m === "GET")) {
      const device = deviceOf(req);
      if (!device) return err(400, "X-Spoken-Device header (a UUID) is required");
      if (path === "/api/calls") {
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") ?? 20) || 20));
        return json(await db.listResults(device, limit));
      }
      if (path === "/api/contacts" && m === "GET") return json(await db.listContacts(device));
      if (path === "/api/contacts" && m === "POST") {
        const b = await body(req);
        const name = typeof b?.name === "string" ? b.name.trim().slice(0, 80) : "";
        if (!name) return err(400, "name is required");
        const n = checkNumber(typeof b?.phone === "string" ? b.phone : "");
        if (!n.ok) return err(400, n.reason);
        const kind = b?.kind === "person" ? "person" : "business";
        return json(await db.addContact(device, { name, phone: n.e164, kind }), 201);
      }
      const del = path.match(/^\/api\/contacts\/([\w-]+)$/);
      if (del && m === "DELETE") return (await db.deleteContact(device, del[1]!)) ? json({ ok: true }) : err(404, "unknown contact");
      return err(405, "method not allowed");
    }

    if (path === "/") return json({ name: "spoken-server", disclosure: disclosureLine(defaultProfile.name) });
    return err(404, "not found");
  }

  return {
    async fetch(req: Request, server: Server<WsData>) {
      try {
        const u = new URL(req.url);
        if (!u.pathname.startsWith("/api/auth/")) {
          const qt = u.searchParams.get("token");
          const authz = req.headers.get("authorization") ?? (qt ? `Bearer ${qt}` : null);
          if (authz) {
            const me = await auth.resolve(authz);
            if (me) { accountKey.set(req, me.device); }
          }
        }
        return await route(req, server);
      } catch (e) {
        console.error("[http]", req.method, new URL(req.url).pathname, (e as Error).message);
        return err(500, "internal error");
      }
    },
    websocket: {
      open(ws: ServerWebSocket<WsData>) {
        const d = ws.data;
        if (d.kind === "media") { d.line.attach(ws); return; }
        if (d.kind === "vonage") { d.line.attach(ws); return; }
        if (d.kind === "elks") { setTimeout(() => { if (!d.line) ws.close(1008, "no hello"); }, 5000); return; }
        if (d.kind === "audio") {
          d.unsub = audioHub.listen(d.callId, { send: (b) => ws.sendBinary(b), close: (c, r) => ws.close(c, r), getBufferedAmount: () => ws.getBufferedAmount() });
          if (!d.unsub || !audioHub.listenerCount(d.callId)) ws.close(1008, "call ended");
          return;
        }
        const s = calls.get(d.callId);
        if (!s) { ws.close(1008, "unknown call"); return; }
        for (const ev of s.events) ws.send(JSON.stringify(ev)); // replay for late joiners
        d.unsub = s.subscribe((ev) => ws.send(JSON.stringify(ev)));
      },
      message(ws: ServerWebSocket<WsData>, msg: string | Buffer) {
        const d = ws.data;
        if (d.kind === "media") { d.line.onMedia(String(msg)); return; }
        if (d.kind === "vonage") { d.line.onMedia(typeof msg === "string" ? msg : new Uint8Array(msg)); return; }
        if (d.kind === "elks") {
          if (d.line) d.line.onMedia(String(msg));
          else if (!(d.line = ElksLine.accept(ws, String(msg)))) ws.close(1008, "no matching call");
          return;
        }
        const s = calls.get(d.callId);
        const cmd = parseCommand(String(msg));
        if (!s || !cmd) { ws.send(JSON.stringify({ type: "note", text: "Ukjent kommando.", level: "warn", at: Date.now() })); return; }
        s.command(cmd);
      },
      close(ws: ServerWebSocket<WsData>) {
        const d = ws.data;
        if (d.kind === "media") d.line.onSocketClosed();
        else if (d.kind === "vonage") d.line.onSocketClosed();
        else if (d.kind === "elks") d.line?.onSocketClosed();
        else d.unsub?.();
      },
    },
  };
}

// Next.js static export (web/out, `SPOKEN_EXPORT=1 next build`); web/dist for the older Vite build.
const WEB_DIST = resolve(process.env.WEB_DIST ?? (existsSync(join(import.meta.dir, "../../web/out")) ? join(import.meta.dir, "../../web/out") : join(import.meta.dir, "../../web/dist")));

/** Static file from web/dist; unknown paths get index.html (hash routes, deep links). */
async function webFile(path: string): Promise<Response | undefined> {
  const index = Bun.file(join(WEB_DIST, "index.html"));
  if (!(await index.exists())) return undefined;
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { decoded = "/"; } // a stray «%» is a deep link to nothing, not a 500
  const target = resolve(WEB_DIST, "." + decoded);
  if (target.startsWith(WEB_DIST + "/") && !target.endsWith("/")) {
    const f = Bun.file(target);
    if (await f.exists()) {
      const immutable = target.includes("/assets/") || target.includes("/_next/static/");
      return new Response(f, { headers: { "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache" } });
    }
  }
  return new Response(index, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
}

/** "ok" | "missing" | "wrong" | "off" (no DEMO_PASSCODE configured → every call is real). */
const passFails = new Map<string, number[]>();
function wrongPasscodes(key: string): number {
  const recent = (passFails.get(key) ?? []).filter((t) => Date.now() - t < 60 * 60_000);
  passFails.set(key, recent);
  return recent.length;
}
function noteWrongPasscode(key: string) {
  passFails.set(key, [...(passFails.get(key) ?? []), Date.now()]);
}

function passcodeCheck(given: string | null): "ok" | "missing" | "wrong" {
  const want = config.demoPasscode;
  if (!want) return "ok";
  if (!given) return "missing";
  const a = Buffer.from(given.trim()), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b) ? "ok" : "wrong";
}

export function parseCommand(raw: string): LiveCommand | null {
  let c: any;
  try { c = JSON.parse(raw); } catch { return null; }
  switch (c?.type) {
    case "approval_response": return typeof c.id === "string" && typeof c.choice === "string" ? { type: c.type, id: c.id, choice: c.choice } : null;
    case "instruction": return typeof c.text === "string" ? { type: c.type, text: c.text } : null;
    case "say_simpler": return { type: c.type };
    case "tone": return ["friendly", "firm", "hurry"].includes(c.tone) ? { type: c.type, tone: c.tone } : null;
    case "hangup": return { type: c.type };
    default: return null;
  }
}
