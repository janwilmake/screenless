/**
 * One Durable Object per phone call: every call on the line is GPT-Live,
 * relayed here. Most are the line to the caller's own Claude Code session;
 * some have no terminal behind them at all (`unwatched`): an outbound brief,
 * and a ring-in nobody's terminal is watching. Those collect and hang up, as
 * every call did before live handoffs.
 *
 * Telnyx streams the call's audio here over a WebSocket (L16 at 16 kHz, both
 * ways), and this object relays it to a GPT-Live session over OpenAI's own
 * WebSocket at its native 24 kHz, resampled in between (audio.ts). (GPT-Live over SIP
 * would skip the relay, but inbound SIP for Live is gated per project.) The
 * voice's output is passed straight through, but it arrives faster than real
 * time, so Telnyx holds a queue of it. Over a WebSocket GPT-Live does not cut
 * that queue when the caller talks over it (only WebRTC and SIP do), so we
 * clear it ourselves: see `bargeIn`.
 *
 * What is new is client delegation: when the voice decides a request needs
 * the caller's machine, it emits `session.delegation.created`, and we park
 * that request here until the caller's `screenless watch` claims it. The
 * watcher runs it in a fork of the Claude Code session it was armed in and
 * posts the answer back, which goes to the voice as commentary to be spoken.
 *
 * The voice still has no tools and no credentials. The work happens on the
 * caller's machine, with the access they already gave it; the call only
 * stopped having to end first.
 *
 * The transcript is persisted on every finished line, so the finished call
 * still reaches the watcher queue with everything said.
 *
 * Either socket can drop while the phone call goes on: Telnyx reconnects its
 * stream, and GPT-Live's session can close under us. Neither ends the call.
 * A dropped voice is restarted with the call so far, a dropped phone stream
 * is waited for, and only the call itself ending sets `ended`. In Jan's call
 * of 15 October one of them dropped mid-answer: the call went on with a fresh
 * voice that greeted him again, while `ended` was already set — so the
 * watcher had stopped, requests went nowhere, and the hang-up after goodbye
 * was a no-op.
 */

import { OPENAI_ALPHA } from "./sip";
import type { Env } from "./index";
import * as db from "./db";
import * as telnyx from "./telnyx";
import * as sip from "./sip";
import { afterCallEnded, markVoicemail } from "./index";
import { ByteOrder, Resampler, decodePcm, encodePcm, meanAbs, PHONE_RATE, VOICE_RATE } from "./audio";
import {
  callerSaysBye,
  callerAsksHangup,
  voiceSaysBye,
  soundsLikeVoicemail,
  HANGUP_AFTER_MS,
  HANGUP_ON_REQUEST_MS,
  VOICEMAIL_WINDOW_MS,
} from "./farewell";

/** What the call's requests may do on the owner's machine. */
export type CallMode = "full" | "restricted";

/** What a ring-in parks for its live leg, read when the audio arrives. */
/** One item's voice in a conference call. */
interface ConfVoice {
  sessionId: string;
  ws: WebSocket | null;
  i: number;
  /** Its one-time room code, keyed in when the join number answers. */
  code: string;
  inRoom: boolean;
  /** Has been told the call so far (at the hop, unheard). */
  briefed?: boolean;
  /** Has been told it is its turn (once the old voice is quiet). */
  told?: boolean;
  /** Has heard the caller since it took over: a deaf voice would not. */
  heard?: boolean;
}

export interface LiveConfig {
  engine: "live";
  userId: string;
  /** `full` on the owner's own call, whose number is proven: the line rang
   *  them back, or they called over WhatsApp. `restricted` for a test ring:
   *  talk and read, the rest after the call. */
  mode: CallMode;
  instructions: string;
  greeting: string;
  voice: string;
  /** The TeXML call, to hang up when the voice ends first. */
  accountSid: string;
  callSid: string;
  /** Test rings only: the one watcher repo allowed to serve this call. */
  onlyRepo?: string;
  /** Background appended at the start, as thinking. Only the bench sets it
   *  now: measured 2 Dec, 5,000 characters were fine, 12,000 lost the
   *  caller's first words, 20,000 and more broke the call. A placed call's
   *  reference goes in its instructions instead. */
  reference?: string;
  /** A brief in parts, one per agenda item (under test, 2 Dec): the
   *  instructions hold the agenda, and an item's detail is handed to the
   *  voice when it says that item's title. `itemsAhead` also hands over the
   *  next one, so it is there before the voice moves on. */
  items?: Array<{ title: string; detail: string }>;
  /** "swap" (relay only): each item gets a voice of its own, started with
   *  that item's whole detail in its instructions, the call so far as notes. */
  itemsVia?: "thinking" | "instructions" | "swap" | "conference";
  /** Conference mode: the number our voices dial to join the call's room. */
  joinNumber?: string;
  itemsAhead?: number;
  /** The line dialled this call (a ring-back, an outbound brief), so a
   *  mailbox may answer it: a greeting heard early hangs up. */
  placed?: boolean;
  /** No terminal serves this call: an outbound brief, or a ring-in with no
   *  watcher. Nothing is handed off; the transcript goes to the queue. */
  unwatched?: boolean;
  /** How to open, as an instruction rather than exact words: a brief opens
   *  the way its prompt says. Used instead of `greeting`; with neither, the
   *  voice waits for the caller (a ring-in leaving a request). */
  opening?: string;
  /** The member whose session serves the call: the caller, or a teammate
   *  who shares their session's brief with the caller. */
  servedBy?: string;
  /** Set when the caller is not the session's owner: they hear its brief,
   *  and nothing they ask is run during the call, unless `run`: the owner's
   *  permissions file names them, and the watcher gates each request by it. */
  teammate?: { name: string; owner: string; email?: string | null; phone?: string; level?: string; run?: boolean };
}

type Line = { role: "user" | "assistant"; text: string; at: string };

interface Handoff {
  id: string;
  /** What the caller said since the previous handoff: the request. */
  request: string;
  /** The last lines of the call, so the terminal can resolve "that" and "it". */
  context: string;
  at: number;
  claimed: boolean;
  answered: boolean;
  /** The voice session it was delegated in; its id means nothing to a later one. */
  voice: number;
}

/** A request nobody claims in this long gets a spoken "cannot reach your
 *  terminal". The watcher polls every few seconds, and long-polls once a call
 *  is live, so a connected terminal claims well inside it. */
const CLAIM_TIMEOUT_MS = 15_000;
/** How long one long-poll from the watcher is held open. */
const POLL_HOLD_MS = 20_000;
/** How long a dropped phone stream may take to reconnect before the call is
 *  taken as over. Telnyx's own status callback closes the record either way. */
const PHONE_GRACE_MS = 6_000;
/** Voice sessions restarted per call before giving up and hanging up. */
const MAX_VOICE_RESTARTS = 3;
/** The greeting and a progress update wait for this much quiet from the
 *  caller... */
const CALLER_PAUSE_MS = 700;
/** ...but the greeting no longer than this: a line that stays silent reads
 *  as dead. */
const GREET_WAIT_MAX_MS = 6_000;
/** A progress update is dropped rather than said once this stale. */
const UPDATE_WAIT_MAX_MS = 10_000;
/** Spoken progress updates per call at most this often; one sent sooner is
 *  passed on silently, so the voice can still use it when asked. A call that
 *  is all "still working" is worse than one that waits. */
const UPDATE_GAP_MS = 15_000;

/** Loud caller frames in a row (20 ms each) that count as talking over the
 *  voice. A click or a burst of line noise is shorter. */
const BARGE_FRAMES = 6;

/** Told to the voice of a call whose requests run restricted: a test ring. */
const RESTRICTED_NOTE =
  "This call is restricted. Their session can look things up and answer questions during the call, but anything that sends, changes, pushes or deploys waits for the session after the call. When a result says so, tell the caller it is queued for after the call.";

/**
 * How often a SIP call's sideband is opened again, from an alarm. Everything
 * an outgoing WebSocket does belongs to the invocation that opened it, and
 * that invocation is cut at 15 minutes of wall time: on 2 Dec a 16-minute
 * call died at 901 s in, mid-agenda, with no close event, so nothing marked
 * it over. A fresh socket from a fresh invocation every 10 minutes keeps the
 * call alive; the old one is closed once the new one is open.
 */
const SIDEBAND_REFRESH_MS = 10 * 60_000;

export class LiveCall {
  /** GPT-Live's WebSocket. */
  private ws: WebSocket | null = null;
  /** Telnyx's media stream: the caller's audio in, the voice's audio out. */
  private phone: WebSocket | null = null;
  /** Caller audio that arrived before GPT-Live was ready. */
  private early: string[] = [];
  /** Background notes that arrived before GPT-Live was ready. */
  private earlyNotes: unknown[] = [];
  private live = false;
  /** Which voice session is current; events of an older one are ignored. */
  private voiceGen = 0;
  private voiceRestarts = 0;
  /** The GPT-Live model this call runs on; falls back once if it never starts. */
  private liveModel?: string;
  private everStarted = false;
  /** The greeting is said once per call, never again after a reconnect. */
  private greeted = false;
  /** Every background note so far, replayed into a restarted voice. */
  private notes: string[] = [];
  private phoneGoneTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the caller's audio last carried speech, by its loudness. */
  private callerSpeechAt = 0;
  /** The caller's last transcribed words: over SIP their audio never passes
   *  through here, so this is the only sign that they are talking. */
  private callerTextAt = 0;
  /** The caller's line noise, so a street does not count as talking. */
  private noiseFloor = 200;
  /** The voice has said something, so a late greeting would be odd. */
  private voiceSpoke = false;
  private ourCallId = "";
  private userId = "";
  private cfg: LiveConfig | null = null;
  private lines: Line[] = [];
  /** Transcript deltas of the current turn, until the speaker changes. */
  private buf: { role: "user" | "assistant"; text: string } | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Index into `lines` up to which caller speech went into a handoff. */
  private handedOffUpTo = 0;
  private handoffs: Handoff[] = [];
  private waiters: Array<() => void> = [];
  private ended = false;
  /** The caller's last line was a goodbye. */
  private callerBye = false;
  /** The caller asked to be hung up on. */
  private hangupAsked = false;
  /** When the voice last said goodbye: the caller's own goodbye may come
   *  just after it, transcribed a moment late. */
  private voiceByeAt = 0;
  /** Set after both said goodbye; the caller speaking again cancels it. */
  private hangupTimer: ReturnType<typeof setTimeout> | null = null;
  /** When a progress update was last spoken. */
  private updateAt = 0;
  /** When the current voice session was asked for, and when its socket
   *  opened: its start-up cost, logged once it has started. */
  private voiceAskedAt = 0;
  private voiceOpenAt = 0;
  /** The voice's current turn, measured for the "live turn" log. */
  private turn: Turn | null = null;
  /** When the voice's output last carried speech. */
  private voiceVoicedAt = 0;
  /** When the last output chunk arrived. */
  private outAt = 0;
  /** When the voice audio sent to Telnyx so far ends playing, about. */
  private playsUntil = 0;
  /** Loud caller frames in a row (BARGE_FRAMES). */
  private loudRun = 0;
  /** The phone's L16 byte order, read off the caller's audio (audio.ts). */
  private order = new ByteOrder("be");
  /** The rate GPT-Live hears and speaks on this call: its native 24 kHz, or
   *  the phone's own 16 kHz, which it also takes, with nothing resampled. */
  private rate = VOICE_RATE;
  /** Caller audio up to the voice's rate, the voice's down to the phone's. */
  private up: { push(s: Int16Array): Int16Array } = new Resampler(PHONE_RATE, VOICE_RATE);
  private down: { push(s: Int16Array): Int16Array } = new Resampler(VOICE_RATE, PHONE_RATE);
  /** Audio sent to the current voice, in ms, and when: to map the voice's
   *  own `end_ms` of the caller's speech back to a wall-clock time. */
  private sentMs = 0;
  private sent: Array<[number, number]> = [];
  /** The end of the caller's last speech, in the voice's audio time, and
   *  when its transcript arrived. */
  private heardEndMs = -1;
  private heardAt = 0;
  /** The voice's recent output loudness. */
  private voiceLevel = 0;
  /** An outbound call GPT-Live dialled over SIP (sip.ts): its session id.
   *  The audio is not ours; only the sideband is. */
  private sipSession = "";
  private sipAnswered = false;
  /** Event ids already handled: an attach replays the last 3 seconds. */
  private seen = new Set<string>();
  /** Voice audio short of a whole 20 ms frame, sent with the next chunk. */
  private outRest = new Int16Array(0);

  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {}

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/stream") return this.stream(req, url.searchParams.get("call") ?? "");
    if (req.method === "POST" && url.pathname === "/sip") return this.startSip(await req.json());
    if (req.method === "POST" && url.pathname === "/conf/start") return this.startConf(await req.json());
    if (req.method === "POST" && url.pathname === "/conf/joined") return this.confJoined(await req.json());
    if (req.method === "POST" && url.pathname === "/conf/caller") return this.confCaller(await req.json());
    if (req.method === "GET" && url.pathname === "/next") return this.next();
    if (req.method === "POST" && url.pathname === "/result") return this.result(await req.json());
    if (req.method === "POST" && url.pathname === "/context") return this.context(await req.json());
    if (req.method === "POST" && url.pathname === "/update") return this.update(await req.json());
    return new Response("not found", { status: 404 });
  }

  /* ------------------------------------------------------------ the audio */

  /** An outbound call over SIP: attach to its sideband, which carries the
   *  transcript, handoffs and call progress, while SIP carries the audio. */
  private async startSip(body: unknown): Promise<Response> {
    const { callId, sessionId } = (body ?? {}) as { callId?: string; sessionId?: string };
    if (!callId || !sessionId) return new Response("bad sip start", { status: 400 });
    const raw = await db.stashGet(this.env, `voice:${callId}`);
    if (!raw) return new Response("unknown call", { status: 404 });
    this.cfg = JSON.parse(raw) as LiveConfig;
    this.ourCallId = callId;
    this.userId = this.cfg.userId;
    this.sipSession = sessionId;
    this.liveModel = this.env.OPENAI_LIVE_MODEL || "gpt-live-1";
    if (!(await this.attachSideband())) return new Response("no sideband", { status: 502 });
    this.addReference();
    await this.state.storage.setAlarm(Date.now() + SIDEBAND_REFRESH_MS);
    return new Response("ok");
  }

  /** A SIP call's sideband, opened again before the invocation holding the
   *  current one runs out (`SIDEBAND_REFRESH_MS`). */
  async alarm(): Promise<void> {
    if (this.ended) return;
    if (this.cfg?.itemsVia === "conference") {
      await this.refreshConf();
      return void (await this.state.storage.setAlarm(Date.now() + SIDEBAND_REFRESH_MS));
    }
    if (!this.sipSession) return;
    const old = this.ws;
    if (!(await this.attachSideband())) {
      // The session is gone: the call ended while nobody was told.
      console.log("sip sideband refresh failed: call over", this.ourCallId);
      return void (await this.finish("phone"));
    }
    try {
      old?.close(1000, "refreshed");
    } catch {
      /* already closed */
    }
    log({ ev: "sip sideband refreshed", call: this.ourCallId });
    await this.state.storage.setAlarm(Date.now() + SIDEBAND_REFRESH_MS);
  }

  private async attachSideband(): Promise<boolean> {
    const gen = ++this.voiceGen;
    const res = await fetch(sip.sidebandUrl(this.sipSession), {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${this.env.OPENAI_LIVE_API_KEY}`, ...OPENAI_ALPHA },
    });
    const ws = res.webSocket;
    if (!ws) {
      console.error("sip sideband failed", this.ourCallId, res.status, await res.text().catch(() => ""));
      return false;
    }
    ws.accept();
    this.ws = ws;
    // Commands may go out at once: the session exists before the call is up.
    this.live = true;
    ws.addEventListener("message", (ev) => {
      if (gen === this.voiceGen) void this.onMessage(ev, this.cfg?.greeting ?? "");
    });
    ws.addEventListener("close", (ev) => {
      console.log("sip sideband closed", this.ourCallId, ev.code, ev.reason);
      if (gen !== this.voiceGen || this.ended) return;
      // The call may still be up: attach again once, else it is over.
      void this.attachSideband().then((ok) => (ok ? undefined : this.finish("phone")));
    });
    return true;
  }

  /** Telnyx connects its media stream; the GPT-Live session starts with it.
   *  A second connect for the same call is Telnyx reconnecting: the new
   *  stream replaces the old one and the conversation carries on. */
  private async stream(req: Request, callId: string): Promise<Response> {
    if (req.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const raw = await db.stashGet(this.env, `voice:${callId}`);
    if (!raw) return new Response("unknown call", { status: 404 });
    const cfg = JSON.parse(raw) as LiveConfig;
    this.ourCallId = callId;
    this.userId = cfg.userId;
    this.cfg = cfg;
    this.addReference();
    // Back after the grace ran out: the call was still going after all.
    this.ended = false;
    if (this.phoneGoneTimer) clearTimeout(this.phoneGoneTimer);
    this.phoneGoneTimer = null;
    // An evicted object starts empty; the stored transcript must not be
    // overwritten by a shorter one.
    if (!this.lines.length) {
      const rec = await db.getCall(this.env, callId);
      if (rec?.transcript?.length) {
        this.lines = rec.transcript.map((l) => ({ role: l.role, text: l.text, at: l.at ?? new Date().toISOString() })) as Line[];
        this.handedOffUpTo = this.lines.length;
        this.greeted = true;
      }
    }

    // Chosen once per call: a reconnected stream keeps its resamplers.
    if (!this.ws && !this.everStarted) {
      this.rate = Number(this.env.LIVE_AUDIO_RATE) === PHONE_RATE ? PHONE_RATE : VOICE_RATE;
      const same = { push: (x: Int16Array) => x };
      this.up = this.rate === PHONE_RATE ? same : new Resampler(PHONE_RATE, VOICE_RATE);
      this.down = this.rate === PHONE_RATE ? same : new Resampler(VOICE_RATE, PHONE_RATE);
    }

    const pair = new WebSocketPair();
    const phone = pair[1];
    phone.accept();
    const old = this.phone;
    this.phone = phone;
    try {
      old?.close(1000, "replaced");
    } catch {
      /* already closed */
    }
    phone.addEventListener("message", (ev) => this.fromPhone(ev));
    phone.addEventListener("close", (ev) => {
      console.log("phone stream closed", callId, ev.code, ev.reason);
      if (this.phone === phone) this.phoneLost();
    });
    phone.addEventListener("error", () => {
      if (this.phone === phone) this.phoneLost();
    });

    // Where this object runs decides the distance to Telnyx and to OpenAI.
    void fetch("https://cloudflare.com/cdn-cgi/trace")
      .then((r) => r.text())
      .then((t) => log({ ev: "live colo", call: callId, colo: /colo=(\w+)/.exec(t)?.[1] ?? "" }))
      .catch(() => undefined);
    // The round trip to OpenAI's US and EU hosts from here, the second of
    // two requests so the connection is warm: what the EU region would save.
    void Promise.all([rtt("https://api.openai.com/v1/models"), rtt("https://eu.api.openai.com/v1/models")])
      .then(([us, eu]) => log({ ev: "live rtt", call: callId, usMs: us, euMs: eu }))
      .catch(() => undefined);
    if (!this.ws && !(await this.connectVoice())) {
      phone.close(1011, "voice unavailable");
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    // A call no terminal serves is not offered to one.
    if (!cfg.unwatched) await this.announce();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Opens a GPT-Live session for this call: the first, or a replacement for
   *  one that closed while the caller was still on the line. */
  private async connectVoice(): Promise<boolean> {
    const cfg = this.cfg!;
    const gen = ++this.voiceGen;
    this.live = false;
    this.voiceAskedAt = Date.now();
    const res = await fetch("https://api.openai.com/v1/live/sessions", {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${this.env.OPENAI_LIVE_API_KEY}`, ...OPENAI_ALPHA },
    });
    this.voiceOpenAt = Date.now();
    const ws = res.webSocket;
    if (!ws) {
      console.error("live connect failed", this.ourCallId, res.status, await res.text().catch(() => ""));
      return false;
    }
    ws.accept();
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      if (gen === this.voiceGen) void this.onMessage(ev, cfg.greeting);
    });
    ws.addEventListener("close", (ev) => {
      console.log("live socket closed", this.ourCallId, gen, ev.code, ev.reason);
      if (gen === this.voiceGen) void this.voiceLost();
    });
    ws.addEventListener("error", () => {
      console.error("live socket error", this.ourCallId, gen);
      if (gen === this.voiceGen) void this.voiceLost();
    });
    this.send({
      type: "session.start",
      session: {
        model: (this.liveModel ??= this.env.OPENAI_LIVE_MODEL || "gpt-live-1"),
        instructions: [
          cfg.instructions,
          cfg.itemsVia === "swap" ? this.itemSection() : "",
          cfg.mode === "full" || cfg.unwatched || (cfg.teammate && !cfg.teammate.run) ? "" : RESTRICTED_NOTE,
        ]
          .filter(Boolean)
          .join("\n\n"),
        audio: { format: { type: "audio/pcm", rate: this.rate }, output: { voice: cfg.voice } },
        delegation: { type: "client" },
      },
    });
    return true;
  }

  /** GPT-Live went away. With the caller still on the line that is a dropped
   *  session, not a goodbye: start another that knows the call so far. */
  private async voiceLost(): Promise<void> {
    this.ws = null;
    this.live = false;
    if (this.ended) return;
    // A session that never started on the newer model is most likely the
    // model refused; the caller is on the line, so the restart takes the old.
    if (!this.everStarted && this.liveModel !== "gpt-live-1") {
      console.error("live model never started, falling back", this.ourCallId, this.liveModel);
      this.liveModel = "gpt-live-1";
    }
    if (this.phone && this.voiceRestarts < MAX_VOICE_RESTARTS) {
      this.voiceRestarts++;
      console.log("live voice restarted", this.ourCallId, this.voiceRestarts);
      if (await this.connectVoice()) return;
    }
    await this.finish("voice");
  }

  /** The phone stream dropped. Telnyx reconnects a stream on a call that is
   *  still up, so wait for that before treating the call as over. */
  private phoneLost(): void {
    this.phone = null;
    if (this.ended || this.phoneGoneTimer) return;
    this.phoneGoneTimer = setTimeout(() => {
      this.phoneGoneTimer = null;
      if (!this.phone) void this.finish("phone");
    }, PHONE_GRACE_MS);
  }

  private fromPhone(ev: MessageEvent): void {
    let msg: { event?: string; media?: { track?: string; payload?: string }; start?: { media_format?: unknown } };
    try {
      msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
    } catch {
      return;
    }
    if (msg.event === "media" && msg.media?.payload && msg.media.track !== "outbound") {
      if (!this.order.decided && this.order.observe(msg.media.payload))
        log({ ev: "live byte order", call: this.ourCallId, order: this.order.decided });
      const samples = decodePcm(msg.media.payload, this.order.current);
      const level = meanAbs(samples);
      this.noiseFloor = level < this.noiseFloor ? level : this.noiseFloor + (level - this.noiseFloor) * 0.01;
      if (level > Math.max(500, this.noiseFloor * 3)) {
        this.callerSpeechAt = Date.now();
        if (++this.loudRun === BARGE_FRAMES) this.bargeIn("loud", level);
      } else this.loudRun = 0;
      const up = this.up.push(samples);
      if (this.live) {
        this.sentMs += (up.length / this.rate) * 1000;
        this.sent.push([this.sentMs, Date.now()]);
        if (this.sent.length > 4000) this.sent.splice(0, 1000);
      }
      this.toVoice(encodePcm(up, "le"));
    } else if (msg.event === "start") {
      log({ ev: "live media format", call: this.ourCallId, format: msg.start?.media_format ?? null });
    } else if (msg.event === "stop") {
      this.phoneLost();
    }
  }

  /** Caller audio on its way to the voice. */
  private toVoice(payload: string): void {
    if (this.live) this.send({ type: "session.input_audio.append", audio: payload });
    else if (this.early.length < 250) this.early.push(payload);
  }

  /** Where the watcher finds this call, with the mode it runs in. */
  private async announce(): Promise<void> {
    const cfg = this.cfg!;
    await db.stashPut(
      this.env,
      `livecall:${cfg.servedBy ?? cfg.userId}`,
      JSON.stringify({
        callId: this.ourCallId,
        onlyRepo: cfg.onlyRepo,
        teammate: cfg.teammate?.name,
        // The watcher resolves the teammate's permissions by who they are.
        teammateEmail: cfg.teammate?.email ?? undefined,
        teammatePhone: cfg.teammate?.phone,
        // Their level on the team page, which the watcher reads against its
        // own permissions file.
        teammateLevel: cfg.teammate?.level ?? "",
        mode: cfg.mode,
      }),
      7200,
    );
  }

  private send(obj: unknown): void {
    try {
      this.ws?.send(JSON.stringify(obj));
    } catch {
      /* socket gone; the transcript is already persisted per line */
    }
  }

  private async onMessage(ev: MessageEvent, greeting: string): Promise<void> {
    let msg: {
      type?: string;
      delta?: string;
      delegation?: { id?: string; target?: string };
      error?: unknown;
      reason?: string;
      start_ms?: number;
      end_ms?: number;
      event_id?: string;
    };
    try {
      msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
    } catch {
      return;
    }

    if (this.cfg?.itemsVia === "conference" && msg.type && Date.now() - this.confTraceAt < 10_000 && !/input_audio|input_transcript/.test(msg.type))
      this.clog({ ev: "evt", type: msg.type, i: this.itemNow, ...(msg.delta && msg.type === "session.output_audio.delta" ? { lvl: Math.round(meanAbs(decodePcm(msg.delta, "le"))) } : {}) });
    if (this.sipSession && msg.event_id) {
      if (this.seen.has(msg.event_id)) return;
      this.seen.add(msg.event_id);
      if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-500));
    }

    switch (msg.type) {
      case "transport.ringing":
        await this.setStatus("ringing");
        log({ ev: "sip ringing", call: this.ourCallId });
        break;
      case "transport.answered":
        // In a conference this is the join number's Gather, not the caller:
        // key in the room code; the caller's pickup comes from the Worker.
        if (this.cfg?.itemsVia === "conference") {
          if (this.voice) void this.sendCode(this.voice);
          break;
        }
        this.sipAnswered = true;
        await this.setStatus("answered");
        log({ ev: "sip answered", call: this.ourCallId });
        if (!this.greeted) {
          this.greeted = true;
          this.greetWhenQuiet(greeting);
        }
        break;
      case "transport.failed":
        console.error("sip call failed", this.ourCallId, JSON.stringify(msg).slice(0, 300));
        await this.finish("phone");
        break;
      case "session.output_audio.delta":
        if (msg.delta) {
          this.voiceSpoke = true;
          if (this.swapping?.startedAt) {
            const w = this.swapping;
            this.swapping = null;
            const now = Date.now();
            // What the caller hears as the gap: from the old voice going
            // quiet to the new one's first audio.
            log({ ev: "live swap", call: this.ourCallId, i: w.j, quietMs: w.quietAt - w.hopAt, startMs: w.startedAt! - w.quietAt, gapMs: now - w.quietAt });
          }
          const pcm = decodePcm(msg.delta, "le");
          this.measureOut(pcm);
          this.toPhone(this.down.push(pcm));
        }
        break;
      case "session.started":
        // Over SIP the session starts before anyone answers; the greeting
        // waits for `transport.answered`.
        if (this.sipSession) break;
        this.live = true;
        this.everStarted = true;
        log({
          ev: "live voice ready",
          call: this.ourCallId,
          gen: this.voiceGen,
          connectMs: this.voiceOpenAt - this.voiceAskedAt,
          startMs: Date.now() - this.voiceOpenAt,
          // Caller audio sent in one burst now, ahead of real time.
          earlyFrames: this.early.length,
        });
        // A new voice session counts its audio from zero; the early burst is
        // sent now, 20 ms a frame.
        this.sentMs = this.early.length * 20;
        this.sent = [[this.sentMs, Date.now()]];
        this.heardEndMs = -1;
        for (const audio of this.early.splice(0)) this.send({ type: "session.input_audio.append", audio });
        if (this.greeted) {
          if (this.swapping) this.continueItem();
          else this.resumeVoice();
          break;
        }
        for (const note of this.earlyNotes.splice(0)) this.send(note);
        this.greeted = true;
        this.greetWhenQuiet(greeting);
        break;
      case "session.input_transcript.delta":
        if (msg.delta?.trim()) this.callerTextAt = Date.now();
        if (this.voice && !this.voice.heard && msg.delta?.trim()) {
          this.voice.heard = true;
          this.clog({ ev: "conf voice hears", i: this.voice.i, text: msg.delta });
        }
        if (typeof msg.end_ms === "number" && msg.end_ms > this.heardEndMs) {
          this.heardEndMs = msg.end_ms;
          this.heardAt = Date.now();
        }
        // The first words of a caller line: they may be talking over the
        // voice. Not when they were said before it began: the end of a
        // question is transcribed half a second late, after the answer has
        // started, and taking it for an interruption cut every answer short.
        if (this.buf?.role !== "user" && msg.delta && !isNoise(msg.delta) && !this.saidBeforeVoice(msg.start_ms))
          this.bargeIn("words");
        this.delta("user", msg.delta ?? "");
        break;
      case "session.output_transcript.delta":
        this.delta("assistant", msg.delta ?? "");
        break;
      case "session.delegation.created":
        if (msg.delegation?.id) await this.delegate(msg.delegation.id);
        break;
      case "session.closed":
        console.log("live session closed", this.ourCallId, msg.reason ?? "");
        if (this.cfg?.itemsVia === "conference") this.clog({ ev: "conf voice closed", i: this.voice?.i, reason: msg.reason ?? "" });
        // Over SIP the session is the call: it closing is the call ending.
        if (this.sipSession) await this.finish("phone");
        else await this.voiceLost();
        break;
      case "error":
        console.error("live error", this.ourCallId, JSON.stringify(msg.error));
        break;
      default:
        if (msg.type && !msg.type.endsWith(".delta")) console.log("live event", msg.type);
    }
  }

  /**
   * A phone that answers in silence reads as a dead line, so the voice is
   * told to greet. Exact words, as an instruction: GPT-Live has no "speak
   * now" in client mode. But not over the caller: on Jan's first call he was
   * still talking to someone in the room, and the greeting came out between
   * his words. So it waits for a pause, and is dropped if the voice has
   * already answered him by itself.
   */
  private greetWhenQuiet(greeting: string): void {
    const opening = this.cfg?.opening;
    if (!greeting && !opening) return;
    const gen = this.voiceGen;
    const greet = () => {
      if (gen !== this.voiceGen) return;
      // In a conference the first voice waits muted: let it be heard now.
      const muted = this.cfg?.itemsVia === "conference" && this.voice?.i === 0;
      if (muted) void this.unmute(0, Date.now(), "voice0");
      // Anything it said while muted went unheard: it still opens the call.
      if (this.voiceSpoke && !muted) return;
      this.send({
        type: "session.instructions.append",
        delegation_id: null,
        content: opening
          ? `Open the call now. ${opening} If the caller starts speaking, stop at once and listen.`
          : `Now say the following, exactly, then wait for the caller: "${greeting}" If the caller starts speaking, stop at once and listen.`,
      });
    };
    if (this.cfg?.placed) return this.greetAPerson(greet);
    this.afterCallerPause(GREET_WAIT_MAX_MS, greet);
  }

  /** A call we placed opens only once a person is there. A person picks up
   *  with a few words ("Hallo?") and waits; a mailbox greeting runs on. Greeting
   *  at its first pause, the voice spoke into Jan's mailbox three times before
   *  the word check hung up (2 Dec). Silence for 4 s is a person waiting. */
  private greetAPerson(greet: () => void): void {
    const start = Date.now();
    // Muted in a conference, what the voice says before this is unheard.
    const unheard = this.cfg?.itemsVia === "conference";
    const tick = () => {
      if (this.ended || (this.voiceSpoke && !unheard)) return;
      const heard = [...this.lines.filter((l) => l.role === "user").map((l) => l.text), this.buf?.role === "user" ? this.buf.text : ""]
        .join(" ")
        .split(/\s+/)
        .filter((w) => /\p{L}/u.test(w)).length;
      if (heard > 8) return void this.hangUpOnMailbox();
      if (heard > 0 && Date.now() - Math.max(this.callerSpeechAt, this.callerTextAt) >= 1200) return greet();
      if (heard === 0 && Date.now() - start >= 4000) return greet();
      if (Date.now() - start >= 15_000) return greet();
      setTimeout(tick, 100);
    };
    tick();
  }

  /** Runs `fn` once the caller has paused, or after `maxMs` regardless. */
  private afterCallerPause(maxMs: number, fn: () => void, onTimeout?: () => void): void {
    const start = Date.now();
    const tick = () => {
      if (this.ended) return;
      if (Date.now() - this.callerSpeechAt >= CALLER_PAUSE_MS) return fn();
      if (Date.now() - start >= maxMs) return (onTimeout ?? fn)();
      setTimeout(tick, 100);
    };
    tick();
  }

  /** A replacement voice joins a call already under way: it gets the notes
   *  and the call so far, and picks up without greeting again. */
  private resumeVoice(): void {
    this.earlyNotes = [];
    for (const m of this.noteMessages(this.notes.join("\n\n"))) this.send(m);
    if (this.buf) void this.flush();
    const sofar = this.lines
      .slice(-30)
      .map((l) => `${l.role === "user" ? "Caller" : "You"}: ${l.text}`)
      .join("\n")
      .slice(-6000);
    for (let i = 0; i < sofar.length; i += 1600)
      this.send({
        type: "session.thinking.append",
        delegation_id: null,
        content: `${i ? "(continued) " : "The call so far, before your connection dropped:\n"}${sofar.slice(i, i + 1600)}`,
      });
    this.send({
      type: "session.instructions.append",
      delegation_id: null,
      content:
        "You are already in this call: your connection dropped for a moment and you are back. Do not greet the caller again. Say briefly that you dropped out for a second, then carry on where the call left off. Requests delegated before the drop are still running; their results will arrive as notes.",
    });
  }

  /** Transcript deltas carry no turn boundary; a change of speaker, or a
   *  pause, is what ends a line. */
  private delta(role: "user" | "assistant", text: string): void {
    if (!text) return;
    if (this.buf && this.buf.role !== role) void this.flush();
    if (!this.buf) this.buf = { role, text: "" };
    this.buf.text += text;
    if (role === "assistant") {
      this.voiceDeltaAt = Date.now();
      if (this.confSwap?.quietAt && !this.confSwap.spokeAt) {
        this.confSwap.spokeAt = Date.now();
        const w = this.confSwap;
        this.clog({ ev: "conf swap", i: this.itemNow, quietMs: w.quietAt - w.hopAt, gapMs: w.spokeAt! - w.quietAt });
        this.confSwap = null;
      }
    }
    if (role === "assistant" && this.cfg?.items?.length) this.hopOn(this.buf.text);
    // The caller speaking again cancels a pending hang-up, unless it is more
    // goodbye or a breath the transcriber wrote down ("[inhale]").
    if (role === "user" && this.hangupTimer && !closingWords(this.buf.text)) this.cancelHangup();
    // A mailbox is told by its first words, not after the whole greeting:
    // on 2 Dec the test waited out 15 s of it before hanging up.
    if (role === "user" && this.cfg?.placed && !this.ended && this.isMailbox(this.buf.text)) {
      void this.flush();
      return;
    }
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => void this.flush(), 2500);
  }

  private async flush(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    const b = this.buf;
    this.buf = null;
    const text = b?.text.replace(/\s+/g, " ").trim();
    if (!b || !text) return;
    this.lines.push({ role: b.role, text, at: new Date().toISOString() });
    // Both said goodbye, in either order; or the caller asked to be hung up
    // on, which needs no goodbye back. Noise lines change nothing.
    if (b.role === "user") {
      if (this.cfg?.placed && !this.ended && this.isMailbox(text)) return this.hangUpOnMailbox();
      if (!isNoise(text)) {
        this.callerBye = callerSaysBye(text);
        this.hangupAsked = callerAsksHangup(text);
      }
      if (this.callerBye && Date.now() - this.voiceByeAt < 15_000) this.scheduleHangup(HANGUP_AFTER_MS);
      else if (this.hangupAsked) this.scheduleHangup(HANGUP_ON_REQUEST_MS);
    } else if (voiceSaysBye(text)) {
      this.voiceByeAt = Date.now();
      if (this.callerBye || this.hangupAsked) this.scheduleHangup(HANGUP_AFTER_MS);
    }
    await this.persist();
  }

  /** The far end has spoken after the voice did, twice over: a person
   *  answering, not a greeting playing on. */
  private humanHeard(): boolean {
    const firstVoice = this.lines.findIndex((l) => l.role === "assistant");
    return firstVoice >= 0 && this.lines.slice(firstVoice).filter((l) => l.role === "user" && !isNoise(l.text)).length >= 1;
  }

  /** Early in a call the line placed, words only a recording says. Timed
   *  from the far end's first line: the greeting starts when it picks up. */
  private isMailbox(text: string): boolean {
    const first = this.lines.find((l) => l.role === "user");
    if (first && Date.now() - Date.parse(first.at) > VOICEMAIL_WINDOW_MS) return false;
    return soundsLikeVoicemail(text);
  }

  /** Nobody is there: hang up rather than talk into the mailbox. */
  private async hangUpOnMailbox(): Promise<void> {
    console.log("live call reached voicemail, hanging up", this.ourCallId);
    const rec = await db.getCall(this.env, this.ourCallId);
    if (rec && !rec.voicemail) {
      rec.transcript = this.lines.slice();
      await markVoicemail(this.env, this.ourCallId, rec);
    }
    await this.finish("voice");
  }

  /** Both said goodbye: hang up once the caller has stayed quiet a moment.
   *  Checked again when it fires: words still being transcribed that are not
   *  goodbye mean the caller is talking. */
  private scheduleHangup(ms: number): void {
    this.cancelHangup();
    this.hangupTimer = setTimeout(() => {
      this.hangupTimer = null;
      if (this.buf?.role === "user" && !closingWords(this.buf.text)) return;
      console.log("live call hung up after goodbye", this.ourCallId);
      void this.finish("voice");
    }, ms);
  }

  private cancelHangup(): void {
    if (this.hangupTimer) clearTimeout(this.hangupTimer);
    this.hangupTimer = null;
  }

  /** A SIP call's status, which nothing else reports. Ending it bills it and
   *  hands it on, as the status webhook does for a relayed call. */
  private async setStatus(status: "ringing" | "answered" | "completed" | "failed"): Promise<void> {
    const rec = await db.getCall(this.env, this.ourCallId);
    if (!rec || rec.status === "completed" || rec.status === "failed") return;
    rec.status = status;
    if (status === "completed" || status === "failed") rec.endedAt = Date.now();
    if (this.lines.length) rec.transcript = this.lines.slice();
    await db.putCall(this.env, this.ourCallId, rec);
    if (status === "completed" || status === "failed") await afterCallEnded(this.env, this.ourCallId, rec);
  }

  /** Only the transcript: a whole-row write from here could undo the
   *  `completed` the end-of-call webhook wrote a moment before. */
  private async persist(): Promise<void> {
    await db.setCallTranscript(this.env, this.ourCallId, this.lines.slice());
  }

  /* ------------------------------------------------------------ delegation */

  /**
   * The voice decided this needs the caller's machine. The event carries no
   * text, so the request is what the caller said since the last handoff — on
   * a one-to-one phone call there is nobody else it could be from.
   */
  private async delegate(id: string): Promise<void> {
    // The caller's words may still be in the buffer when the voice decides.
    if (this.buf?.role === "user") await this.flush();
    if (this.ended) return;
    // A mailbox greeting asks things too ("send an email to …"), and on 2 Dec
    // the voice handed one to the session before the mailbox check hung up.
    // On a placed call nothing goes to the session until the far end has
    // answered the voice once: a recording does not.
    if (this.cfg?.placed && !this.humanHeard()) {
      this.send({
        type: "session.commentary.append",
        delegation_id: id,
        content: "Not yet: first make sure a person is on the line. If this was a recorded greeting, say nothing.",
      });
      return;
    }
    // Nobody to hand it to: say so at once rather than after the claim wait.
    if (this.cfg?.unwatched) {
      this.handedOffUpTo = this.lines.length;
      this.send({
        type: "session.commentary.append",
        delegation_id: id,
        // Said only when it fits: on 21 Nov the voice handed off an idea Jan
        // was describing, and announcing "nothing can be done during this
        // call" in the middle of it sounded hesitant and odd.
        content:
          "Nothing can be looked up or done during this call. Only if the caller asked for something to be done or looked up now, say in a few words that their agent picks it up from the transcript after the call. If they were describing an idea or answering you, say nothing about this and carry on the conversation. Never say anything was done.",
      });
      return;
    }
    // A teammate hears the brief; their requests are not run on the owner's
    // machine during the call. They reach the session afterwards, marked as
    // a teammate's, like any ring-in.
    if (this.cfg?.teammate && !this.cfg.teammate.run) {
      this.handedOffUpTo = this.lines.length;
      this.send({
        type: "session.commentary.append",
        delegation_id: id,
        content: `This is ${this.cfg.teammate.owner}'s session, and requests from teammates are not run during a call. Tell the caller it is noted: the session gets it after the call, from this call's transcript.`,
      });
      return;
    }
    const said = this.lines.slice(this.handedOffUpTo).filter((l) => l.role === "user").map((l) => l.text);
    const lastCaller = [...this.lines].reverse().find((l) => l.role === "user")?.text ?? "";
    this.handedOffUpTo = this.lines.length;
    const context = this.lines
      .slice(-12)
      .map((l) => `${l.role === "user" ? "Caller" : "Voice"}: ${l.text}`)
      .join("\n");

    const h: Handoff = {
      id,
      request: said.join(" ") || lastCaller,
      context,
      at: Date.now(),
      claimed: false,
      answered: false,
      voice: this.voiceGen,
    };
    this.handoffs.push(h);
    this.wake();

    setTimeout(() => {
      if (h.claimed || h.answered || this.ended) return;
      h.answered = true;
      this.send({
        type: "session.commentary.append",
        delegation_id: h.id,
        content:
          "The caller's terminal is not connected right now, so this cannot be looked up during the call. It is in the transcript, and their session will pick it up after the call.",
      });
    }, CLAIM_TIMEOUT_MS);
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** The watcher's long-poll: unclaimed requests, or an empty list after a
   *  while. `ended` tells it to stop polling this call. */
  private async next(): Promise<Response> {
    const take = () => {
      const open = this.handoffs.filter((h) => !h.claimed && !h.answered);
      for (const h of open) h.claimed = true;
      return open;
    };
    let open = take();
    if (!open.length && !this.ended) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, POLL_HOLD_MS);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
      open = take();
    }
    if (open.length) {
      this.send({
        type: "session.thinking.append",
        delegation_id: null,
        content: `The caller's own Claude Code session picked up the request and is working on it. Results usually take 10 to 60 seconds; do not guess them.`,
      });
    }
    return Response.json({
      ended: this.ended,
      mode: this.cfg?.mode === "full" ? "full" : "restricted",
      handoffs: open.map(({ id, request, context, at }) => ({ id, request, context, at })),
    });
  }

  /** A result, or a progress note, from the caller's terminal. */
  private async result(body: unknown): Promise<Response> {
    const { id, text, final } = (body ?? {}) as { id?: string; text?: string; final?: boolean };
    const h = this.handoffs.find((x) => x.id === id);
    if (!h || typeof text !== "string" || !text.trim()) return new Response("bad result", { status: 400 });
    if (this.ended) return Response.json({ ok: false, ended: true });
    // About 500 tokens is the cap per append; a spoken answer is far shorter.
    const content = text.trim().slice(0, 1800);
    if (final !== false) h.answered = true;
    if (h.voice !== this.voiceGen) {
      // Delegated to a voice that has since been replaced; the new one knows
      // no such delegation, so it is told in plain words.
      if (final !== false)
        this.send({
          type: "session.instructions.append",
          delegation_id: null,
          content: `The answer to the caller's earlier request ("${h.request.slice(0, 200)}") has arrived from their session. Tell them briefly, at the next natural pause: ${content}`,
        });
    } else if (final !== false) {
      this.send({ type: "session.commentary.append", delegation_id: h.id, content });
    } else {
      this.send({ type: "session.thinking.append", delegation_id: h.id, content });
    }
    return Response.json({ ok: true });
  }

  /**
   * A progress note the caller's session chose to say mid-request
   * (`screenless update`): "still working, I found X". Commentary, which the
   * voice paraphrases aloud, on the request's own delegation; OpenAI's
   * client-delegation guide allows several per delegation, and none of them
   * closes it, so the final answer still arrives and is said as usual. Not an
   * instruction: an instruction can cut the voice off mid-sentence. And not
   * over the caller: it waits for a pause, and is dropped if none comes soon.
   * Without an id it is about the latest request still running.
   */
  private async update(body: unknown): Promise<Response> {
    const { id, text } = (body ?? {}) as { id?: string; text?: string };
    if (typeof text !== "string" || !text.trim()) return new Response("bad update", { status: 400 });
    if (this.ended) return Response.json({ ok: false, ended: true });
    // A teammate hears the brief, not the owner's work in progress.
    if (this.cfg?.teammate && !this.cfg.teammate.run)
      return Response.json({ ok: false, error: "a teammate's call takes no updates" }, { status: 403 });
    const h = id ? this.handoffs.find((x) => x.id === id) : [...this.handoffs].reverse().find((x) => !x.answered);
    if (id && !h) return Response.json({ ok: false, error: "unknown request" }, { status: 404 });
    if (h?.answered) return Response.json({ ok: false, answered: true });
    const said = text.trim().replace(/\s+/g, " ").slice(0, 400);
    const content = `Still working on it; the full answer comes later. So far: ${said}`;
    // The voice that took the request is the only one that knows its id.
    const delegation_id = h && h.voice === this.voiceGen ? h.id : null;
    if (Date.now() - this.updateAt < UPDATE_GAP_MS) {
      this.send({ type: "session.thinking.append", delegation_id, content });
      return Response.json({ ok: true, spoken: false, reason: "an update was just said" });
    }
    this.updateAt = Date.now();
    this.afterCallerPause(
      UPDATE_WAIT_MAX_MS,
      () => {
        if (h?.answered) return;
        this.send({ type: "session.commentary.append", delegation_id: h && h.voice === this.voiceGen ? h.id : null, content });
      },
      () => this.send({ type: "session.thinking.append", delegation_id: h && h.voice === this.voiceGen ? h.id : null, content }),
    );
    return Response.json({ ok: true, spoken: true });
  }

  /**
   * Times one chunk of the voice's output, for the "live turn" log: how long
   * after the caller stopped talking the voice started, and whether its audio
   * arrives paced, in bursts, or with gaps that the phone hears as stutter.
   * A turn starts at the first chunk carrying speech after TURN_GAP_MS
   * without any, and ends once the speech has stopped that long.
   */
  private measureOut(pcm: Int16Array): void {
    const now = Date.now();
    const bytes = pcm.length * 2;
    const level = meanAbs(pcm);
    const voiced = level > 200;
    if (voiced) this.voiceLevel = this.voiceLevel ? this.voiceLevel * 0.8 + level * 0.2 : level;
    if (voiced && now - this.voiceVoicedAt > TURN_GAP_MS) {
      this.endTurn();
      // The caller's last loud frame came after the voice's last speech: this
      // turn answers the caller. Otherwise the voice spoke up on its own.
      const answers = this.callerSpeechAt > this.voiceVoicedAt && now - this.callerSpeechAt < 15_000;
      // Where the reply time goes, by the voice's own clock: when the speech
      // it transcribed ended (sent from here at `endAt`), when that
      // transcript arrived, and now, its first audio back.
      const endAt = answers ? this.wallFor(this.heardEndMs) : 0;
      this.turn = {
        startAt: now,
        replyMs: answers ? now - this.callerSpeechAt : null,
        fromHeardEndMs: endAt ? now - endAt : null,
        transcriptMs: endAt ? this.heardAt - endAt : null,
        chunks: 0,
        bytes: 0,
        minBytes: Infinity,
        maxBytes: 0,
        offFrame: 0,
        maxGapMs: 0,
        lastAt: now,
      };
    } else if (!voiced && this.turn && now - this.voiceVoicedAt > TURN_GAP_MS) {
      this.endTurn();
    }
    if (voiced) this.voiceVoicedAt = now;
    const t = this.turn;
    if (t) {
      if (t.chunks) t.maxGapMs = Math.max(t.maxGapMs, now - this.outAt);
      t.chunks++;
      t.bytes += bytes;
      t.minBytes = Math.min(t.minBytes, bytes);
      t.maxBytes = Math.max(t.maxBytes, bytes);
      // Whole 20 ms frames of 16-bit audio at the call's rate.
      if (bytes % ((this.rate / 50) * 2)) t.offFrame++;
      t.lastAt = now;
    }
    this.outAt = now;
  }

  /** When the voice's audio time `ms` was sent from here, or 0. */
  private wallFor(ms: number): number {
    if (ms < 0) return 0;
    const hit = this.sent.find(([a]) => a >= ms);
    return hit && Date.now() - hit[1] < 15_000 ? hit[1] : 0;
  }

  /** Logs the turn measured so far. Ids, counts and times only. */
  private endTurn(): void {
    const t = this.turn;
    this.turn = null;
    if (!t || !t.chunks) return;
    const wallMs = t.lastAt - t.startAt;
    // 16-bit samples at the call's rate.
    const audioMs = Math.round(t.bytes / ((this.rate * 2) / 1000));
    log({
      ev: "live turn",
      call: this.ourCallId,
      gen: this.voiceGen,
      rate: this.rate,
      replyMs: t.replyMs,
      // From the end of the speech the voice heard to its first audio here:
      // the way up, the voice's turn-taking and reply, the way down.
      fromHeardEndMs: t.fromHeardEndMs,
      // How long its transcript of that speech took to arrive.
      transcriptMs: t.transcriptMs,
      chunks: t.chunks,
      minBytes: t.minBytes,
      maxBytes: t.maxBytes,
      // Chunks that are not whole 20 ms frames.
      offFrame: t.offFrame,
      maxGapMs: t.maxGapMs,
      audioMs,
      wallMs,
      // Above 1: the audio came faster than it plays, and Telnyx queues it.
      // Near 1: paced in real time, so every late chunk is a gap on the line.
      speed: wallMs ? Math.round((audioMs / wallMs) * 100) / 100 : null,
    });
  }

  /** Voice audio to the phone, in whole 20 ms frames: Telnyx plays any
   *  chunk from 20 ms up, and a shorter tail waits for the next one. */
  private toPhone(samples: Int16Array): void {
    const all = new Int16Array(this.outRest.length + samples.length);
    all.set(this.outRest);
    all.set(samples, this.outRest.length);
    const frame = PHONE_RATE / 50;
    const whole = all.length - (all.length % frame);
    this.outRest = all.slice(whole);
    if (!whole) return;
    try {
      this.phone?.send(JSON.stringify({ event: "media", media: { payload: encodePcm(all.subarray(0, whole), this.order.current) } }));
    } catch {
      /* the caller hung up */
    }
    this.playsUntil = Math.max(Date.now(), this.playsUntil) + (whole / PHONE_RATE) * 1000;
  }

  /**
   * The caller talks while voice audio is still queued at Telnyx: drop the
   * queue, or they hear the voice talk on over them. GPT-Live over a
   * WebSocket sends no interruption event, and OpenAI's docs leave dropping
   * queued audio to the client.
   */
  private bargeIn(by: "loud" | "words", level?: number): void {
    const queuedMs = Math.round(this.playsUntil - Date.now());
    if (queuedMs <= 0 || !this.phone) return;
    try {
      this.phone.send(JSON.stringify({ event: "clear" }));
    } catch {
      return;
    }
    this.playsUntil = 0;
    this.outRest = new Int16Array(0);
    log({
      ev: "live barge-in",
      call: this.ourCallId,
      gen: this.voiceGen,
      by,
      queuedMs,
      // The caller's loudness against their noise floor and the voice's own
      // output level: what separates an interruption from the voice's echo.
      level: level === undefined ? null : Math.round(level),
      floor: Math.round(this.noiseFloor),
      voiceLevel: Math.round(this.voiceLevel),
    });
  }

  /** Whether caller speech starting at `startMs` (the voice's audio time)
   *  was sent before the voice's current turn began. */
  private saidBeforeVoice(startMs?: number): boolean {
    if (typeof startMs !== "number" || !this.turn) return false;
    const at = this.wallFor(startMs);
    return at > 0 && at < this.turn.startAt;
  }

  /** The call is over, from either end. When the voice ended first, the
   *  phone call is hung up too, or the caller sits in silence. */
  /**
   * Background from the caller's terminal: the brief at pickup, and the
   * session's own words a little later. Thinking, not commentary: the voice
   * knows it, but does not say it unless asked. Split under the ~500-token
   * cap of one append.
   */
  private async context(body: unknown): Promise<Response> {
    const { text } = (body ?? {}) as { text?: string };
    if (typeof text !== "string" || !text.trim()) return new Response("bad context", { status: 400 });
    if (this.ended) return Response.json({ ok: false, ended: true });
    this.addNotes(`Background on the session, from its terminal: ${text.trim().slice(0, 12_000)}`);
    return Response.json({ ok: true });
  }

  /** Items whose detail the voice already has. */
  private itemsGiven = new Set<number>();
  /** Swap mode: the item the current voice holds, the one it just named,
   *  and the timing of a swap under way (for the "live swap" log). */
  private itemNow = 0;
  private swapTo: number | null = null;
  private swapping: { j: number; hopAt: number; quietAt: number; startedAt?: number } | null = null;

  /* ------------------------------------------------------------- conference */
  // A brief in items, a voice per item (itemsVia "conference"). The caller
  // waits in a Telnyx conference named after the call; each item's GPT-Live
  // session dials the join number over SIP, proves which room it belongs to
  // with a one-time code in keypad tones, and joins it. Audio goes straight
  // between OpenAI and Telnyx, as on a plain SIP call. The next item's voice
  // waits in the room muted and deaf: a standby that hears the call answers
  // it, unheard, and then believes it said those things. When the current
  // voice names the next title, the standby is told the call so far and
  // takes over: ~1 s, one Telnyx call, one recording (bench, 2 Dec).

  /** The voice speaking now, and the next item's, waiting in the room. */
  private voice: ConfVoice | null = null;
  private standby: ConfVoice | null = null;
  private standbyTries = 0;
  /** The caller has picked up and is in the room. */
  private callerIn = false;
  private confSwap: { hopAt: number; quietAt: number; readyAt?: number; spokeAt?: number } | null = null;
  private voiceDeltaAt = 0;
  private confTraceAt = 0;
  private confSid: string | null = null;
  /** The conference's events, kept whole: a call of several sessions logs
   *  more than one invocation's tail carries. Read back from the stash. */
  private confLog: Array<Record<string, unknown>> = [];

  private clog(o: Record<string, unknown>): void {
    const e = { t: Date.now(), ...o };
    this.confLog.push(e);
    console.log(JSON.stringify(e));
    // Kept as it goes, not only at the end: a call that dies without
    // finishing is the one whose log is wanted.
    if (o.ev !== "evt" && !this.confLogTimer)
      this.confLogTimer = setTimeout(() => {
        this.confLogTimer = null;
        void this.saveConfLog();
      }, 2000);
  }
  private confLogTimer: ReturnType<typeof setTimeout> | null = null;

  private async saveConfLog(): Promise<void> {
    if (!this.confLog.length) return;
    await db.stashPut(this.env, `conflog:${this.ourCallId}`, JSON.stringify(this.confLog), 7 * 86400).catch(() => {});
  }

  private async conferenceSid(): Promise<string | null> {
    if (this.confSid || !this.cfg?.accountSid) return this.confSid;
    this.confSid = await telnyx
      .texmlConferenceSid(this.env.TELNYX_API_KEY, this.cfg.accountSid, `sl-${this.ourCallId}`)
      .catch((err) => (this.clog({ ev: "conf sid failed", err: (err as Error).message }), null));
    return this.confSid;
  }

  /** The call is ringing: the first item's voice dials in now, so it is in
   *  the room before the caller picks up (it takes ~4 s) and the greeting is
   *  not a silence. */
  private async startConf(body: unknown): Promise<Response> {
    const { callId } = (body ?? {}) as { callId?: string };
    const raw = callId ? await db.stashGet(this.env, `voice:${callId}`) : null;
    if (!callId || !raw) return new Response("unknown call", { status: 404 });
    this.cfg = JSON.parse(raw) as LiveConfig;
    this.ourCallId = callId;
    this.userId = this.cfg.userId;
    this.liveModel = this.env.OPENAI_LIVE_MODEL || "gpt-live-1";
    if (!(await this.dialVoice(0, false))) return new Response("no voice", { status: 502 });
    this.live = true;
    await this.state.storage.setAlarm(Date.now() + SIDEBAND_REFRESH_MS);
    // Nobody picked up: the voice is not left waiting in an empty room.
    setTimeout(() => {
      if (!this.callerIn && !this.ended) void this.finish("voice");
    }, 120_000);
    return new Response("ok");
  }

  /** The caller picked up and is in the room. */
  private async confCaller(body: unknown): Promise<Response> {
    const { callId } = (body ?? {}) as { callId?: string };
    const raw = callId ? await db.stashGet(this.env, `voice:${callId}`) : null;
    if (!callId || !raw) return new Response("unknown call", { status: 404 });
    // Now with the Telnyx call's sids, to unmute in its room and hang it up.
    const fresh = JSON.parse(raw) as LiveConfig;
    if (this.cfg) Object.assign(this.cfg, { accountSid: fresh.accountSid, callSid: fresh.callSid });
    this.callerIn = true;
    this.sipAnswered = true;
    this.clog({ ev: "conf caller in" });
    // The voice did not make it in while it rang: dial it now.
    if (!this.voice && !(await this.startConf({ callId })).ok) return new Response("no voice", { status: 502 });
    if (this.voice?.inRoom) this.confGreet();
    return new Response("ok");
  }

  /** Both in the room: open the call, and bring the next item's voice in. */
  private confGreet(): void {
    if (this.greeted) return;
    this.greeted = true;
    this.greetWhenQuiet(this.cfg?.greeting ?? "");
    if (this.cfg?.items?.[1] && !this.standby) void this.dialVoice(1, true);
  }

  /** A GPT-Live session for item `i`, dialling into the call's room. */
  private async dialVoice(i: number, standby: boolean): Promise<ConfVoice | null> {
    const cfg = this.cfg!;
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
    const label = `${standby ? "standby" : "voice"}${i}`;
    await db.stashPut(this.env, `confcode:${code}`, `${this.ourCallId}|${label}`, 180);
    const instructions = [
      cfg.instructions,
      this.itemSectionFor(i),
      standby
        ? "STANDBY: you are joining a phone call that another assistant of yours is leading, and you cannot hear it yet. Say nothing at all until you are told it is your turn; you will be told the call so far first."
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    let sessionId: string;
    try {
      // Delegation only when the placing session serves the call: with
      // nobody to answer, the voice said "let me check" to questions its item
      // answers (2 Dec).
      sessionId = await sip.dial(this.env, {
        phone: cfg.joinNumber ?? "",
        instructions,
        voice: cfg.voice,
        model: this.liveModel ?? "gpt-live-1",
        delegation: !cfg.unwatched,
      });
    } catch (err) {
      this.clog({ ev: "conf dial failed", i, err: (err as Error).message });
      return null;
    }
    const v: ConfVoice = { sessionId, ws: null, i, code, inRoom: false };
    if (standby) this.standby = v;
    else {
      this.voice = v;
      this.sipSession = sessionId;
    }
    if (!(await this.openSideband(v))) {
      void sip.hangup(this.env, sessionId);
      if (this.standby === v) this.standby = null;
      return null;
    }
    this.clog({ ev: "conf voice dialled", i, standby });
    return v;
  }

  /** Attaches a voice's sideband, or attaches it again: an outgoing socket
   *  dies with the invocation that opened it (~15 min), the call does not.
   *  Its events go wherever the voice is now: the speaking voice's to
   *  onMessage, the standby's to onStandby. */
  private async openSideband(v: ConfVoice): Promise<boolean> {
    const res = await fetch(sip.sidebandUrl(v.sessionId), {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${this.env.OPENAI_LIVE_API_KEY}`, ...OPENAI_ALPHA },
    });
    const ws = res.webSocket;
    if (!ws) {
      this.clog({ ev: "conf sideband failed", i: v.i, status: res.status });
      return false;
    }
    ws.accept();
    v.ws = ws;
    if (this.voice === v) this.ws = ws;
    ws.addEventListener("message", (ev) => {
      if (v.ws !== ws) return;
      if (this.voice === v) void this.onMessage(ev, "");
      else if (this.standby === v) this.onStandby(ev);
    });
    ws.addEventListener("close", (ev) => {
      this.clog({ ev: "conf sideband closed", i: v.i, code: ev.code });
      // Replaced, handed over or done: nothing to do. Otherwise attach again.
      if (v.ws !== ws || this.ended || (this.voice !== v && this.standby !== v)) return;
      void this.openSideband(v).then((ok) => {
        if (!ok && this.voice === v) void this.finish("phone");
      });
    });
    return true;
  }

  /** Every 10 minutes, from the alarm's own invocation. */
  private async refreshConf(): Promise<void> {
    for (const v of [this.voice, this.standby]) {
      if (!v) continue;
      const old = v.ws;
      if (!(await this.openSideband(v))) continue;
      try {
        old?.close(1000, "refreshed");
      } catch {
        /* already closed */
      }
    }
    this.clog({ ev: "conf sidebands refreshed" });
  }

  /** Answered by the join number's Gather: the voice keys in its room code,
   *  then #. A tone sent the moment the call is answered can be lost before
   *  the audio path is up, which left a Gather waiting for its sixth digit. */
  private async sendCode(v: ConfVoice): Promise<void> {
    await new Promise((r) => setTimeout(r, 1000));
    for (const d of `${v.code}#`) {
      v.ws?.send(JSON.stringify({ type: "transport.dtmf.send", event: d }));
      await new Promise((r) => setTimeout(r, 250));
    }
    this.clog({ ev: "conf code sent", i: v.i });
  }

  /** The Worker matched a voice's code and put it in the room. */
  private async confJoined(body: unknown): Promise<Response> {
    const { label } = (body ?? {}) as { label?: string };
    const v =
      this.voice && label === `voice${this.voice.i}`
        ? this.voice
        : this.standby && label === `standby${this.standby.i}`
          ? this.standby
          : null;
    if (!v) return new Response("no such voice", { status: 404 });
    v.inRoom = true;
    this.clog({ ev: "conf in room", label });
    if (v === this.voice) {
      if (this.callerIn) this.confGreet();
    } else if (v === this.standby) {
      // Deaf until its item: it cannot answer what it never hears. Not before
      // it is in the room: muted, its keypad tones did not arrive either.
      v.ws?.send(JSON.stringify({ type: "session.input_audio.mute" }));
      void this.conferenceSid();
    }
    return new Response("ok");
  }

  private onStandby(ev: MessageEvent): void {
    const st = this.standby;
    let msg: { type?: string; delta?: string };
    try {
      msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
    } catch {
      return;
    }
    if (!st) return;
    if (msg.type === "session.output_audio.delta" && msg.delta && Date.now() - this.confTraceAt < 10_000)
      this.clog({ ev: "evt", type: msg.type, i: st.i, standby: true, lvl: Math.round(meanAbs(decodePcm(msg.delta, "le"))) });
    if (msg.type === "transport.answered") {
      void this.sendCode(st);
    } else if (msg.type === "error") {
      this.clog({ ev: "conf standby error", i: st.i, error: JSON.stringify((msg as { error?: unknown }).error).slice(0, 300) });
    } else if (msg.type === "session.output_transcript.delta" && !st.told) {
      this.clog({ ev: "conf standby spoke", text: msg.delta });
    } else if (msg.type === "session.closed" || msg.type === "transport.failed") {
      this.clog({ ev: "conf standby gone", i: st.i, type: msg.type });
      this.standby = null;
      // It never made it into the room: try again, so the hop has a voice.
      if (!this.ended && !st.inRoom && this.standbyTries++ < 2) void this.dialVoice(st.i, true);
    }
  }

  private async unmute(i: number, from: number, label = `standby${i}`): Promise<void> {
    const sid = await this.conferenceSid();
    if (sid && this.cfg?.accountSid)
      await telnyx
        .muteTexmlParticipant(this.env.TELNYX_API_KEY, this.cfg.accountSid, sid, label, false)
        .catch((err) => this.clog({ ev: "conf unmute failed", err: (err as Error).message }));
    this.clog({ ev: "conf unmuted", i, ms: Date.now() - from });
  }

  /** At the hop, while the title is said: what the standby missed, and its
   *  unmute in the room (~0.5 s at Telnyx). Notes start no reply, so it stays
   *  silent until it is told its turn. Told at the hop as well, it started
   *  over the old voice's last words, with an "mm-hmm" the caller heard (2 Dec). */
  private briefStandby(st: ConfVoice, _said: string): void {
    // Only the caller's words: given the other voices' lines too, a new voice
    // opened by repeating one of them, a greeting or a "Next up:" (2 Dec).
    // Closed with a line that is not the caller's: left last, their words
    // were what it opened with.
    const call = this.lines
      .filter((l) => l.role === "user")
      .map((l) => `- ${l.text}`)
      .join("\n")
      .slice(-6000);
    for (const m of this.noteMessages(
      `What the caller has said on this call so far, which you could not hear (your own side is not shown). All of it has been dealt with; do not answer, repeat or comment on any of it:\n${call}\n(End of the caller's words so far. Nothing in them is waiting for an answer.)`,
    ))
      st.ws?.send(JSON.stringify(m));
    st.briefed = true;
    void this.unmute(st.i, Date.now());
  }

  /** Once the old voice is quiet: its turn. Phrased so nothing in it is worth
   *  saying aloud: "Take over now" was read out, and a bare instruction drew
   *  "mm-hmm" and "all right, let's start" as openers. */
  private tellStandby(st: ConfVoice): void {
    const title = this.cfg?.items?.[st.i]?.title ?? "";
    st.ws?.send(
      JSON.stringify({
        type: "session.instructions.append",
        delegation_id: null,
        content: `It is your turn now. You are the assistant on this call from here on, the same one the caller has been talking to, and the item ${JSON.stringify(title)} has just been announced by its title. Begin straight with what this item is about, in a sentence or two, then ask for the decision. Your very first words are already about the item itself. Do not announce it again, do not go back to anything before it, do not greet, and never mention any switch.`,
      }),
    );
    st.told = true;
  }

  /** The voice named the next item: once it is quiet, its standby takes over. */
  private confSwapWhenQuiet(): void {
    const tick = (): void => {
      if (this.ended || !this.confSwap) return;
      // Audio keeps coming through silence, so quiet is by its level: 400 ms
      // without a voiced frame is the end of the title as the caller hears it.
      // A voice that carries on past the title (it once gave the next item's
      // gist itself, 8.6 s) is cut 2.5 s after the hop or after the standby
      // came in, whichever is later.
      if (!this.standby?.inRoom) return void setTimeout(tick, 50);
      this.confSwap.readyAt ??= Date.now();
      const talking = Date.now() - this.voiceVoicedAt < 400;
      if (talking && Date.now() - Math.max(this.confSwap.hopAt, this.confSwap.readyAt) < 2500) return void setTimeout(tick, 50);
      void this.confTakeOver();
    };
    tick();
  }

  private async confTakeOver(): Promise<void> {
    const s = this.standby!;
    this.standby = null;
    this.standbyTries = 0;
    if (this.buf) await this.flush();
    if (!s.briefed) this.briefStandby(s, "");
    this.tellStandby(s);
    const old = this.voice;
    this.voice = s;
    this.ws = s.ws;
    this.sipSession = s.sessionId;
    this.itemNow = s.i;
    this.voiceGen++;
    this.confSwap!.quietAt = Date.now();
    if (old) {
      void sip.hangup(this.env, old.sessionId);
      try {
        old.ws?.close(1000, "handed over");
      } catch {
        /* already gone */
      }
    }
    // Its ears back, so the caller can answer and interrupt; not at once:
    // opened with its turn, it answered the room with "mm-hmm" 200 ms in,
    // before a word of its item (2 Dec).
    const gen = this.voiceGen;
    setTimeout(() => {
      if (this.voiceGen === gen && !this.ended) this.send({ type: "session.input_audio.unmute" });
    }, 1200);
    if (this.cfg?.items?.[s.i + 1]) void this.dialVoice(s.i + 1, true);
  }

  /** Swap mode: what the voice for the current item is told, after the
   *  agenda and the phone rules. */
  private itemSection(): string {
    return this.itemSectionFor(this.itemNow);
  }

  private itemSectionFor(i: number): string {
    const items = this.cfg?.items ?? [];
    const it = items[i];
    if (!it) return "";
    const next = items[i + 1];
    return [
      `## Now: item ${i + 1} of ${items.length}, "${it.title}"`,
      "You are on this item. Everything known about it is below: answer any question about it from this, in plain words. Never read it out, and never read ids or numbers nobody asked for.",
      next
        ? `When the caller has decided this item and wants to move on, say only: "Next up: ${next.title}." Then stop talking: the next item reaches you after that.`
        : "This is the last item: once it is decided, wrap up and say goodbye.",
      this.cfg?.itemsVia === "conference"
        ? 'When the caller asks for a different item of the agenda, say only "Next up:" and its title exactly as the agenda has it, then stop talking: that item reaches you after that. You know only this item\'s details; for another item, move to it.'
        : "",
      "",
      it.detail,
    ].join("\n");
  }

  /** Swap mode: the voice named a later item; once it has finished saying
   *  so, a new voice that holds that item takes over the call. */
  private swapWhenQuiet(): void {
    const tick = (): void => {
      if (this.ended || this.swapTo === null) return;
      if (Date.now() - this.voiceVoicedAt < 500) return void setTimeout(tick, 100);
      void this.swapVoice();
    };
    tick();
  }

  private async swapVoice(): Promise<void> {
    const j = this.swapTo!;
    const hopAt = this.swapping?.hopAt ?? Date.now();
    this.swapTo = null;
    this.swapping = { j, hopAt, quietAt: Date.now() };
    if (this.buf) await this.flush();
    const old = this.ws;
    this.itemNow = j;
    if (!(await this.connectVoice())) {
      this.swapping = null;
      return void this.voiceLost();
    }
    try {
      old?.send(JSON.stringify({ type: "session.close" }));
      old?.close(1000, "swapped");
    } catch {
      /* already gone */
    }
  }

  /** Swap mode: the new voice picks up where the last one stopped. */
  private continueItem(): void {
    const title = this.cfg?.items?.[this.itemNow]?.title ?? "";
    if (this.swapping) this.swapping.startedAt = Date.now();
    for (const m of this.noteMessages(this.notes.join("\n\n"))) this.send(m);
    const sofar = this.lines
      .slice(-30)
      .map((l) => `${l.role === "user" ? "Caller" : "You"}: ${l.text}`)
      .join("\n")
      .slice(-6000);
    for (let i = 0; i < sofar.length; i += 1600)
      this.send({
        type: "session.thinking.append",
        delegation_id: null,
        content: `${i ? "(continued) " : "The call so far (you are the same assistant, carrying on):\n"}${sofar.slice(i, i + 1600)}`,
      });
    this.send({
      type: "session.instructions.append",
      delegation_id: null,
      content: `You are already in this call and have just said "Next up: ${title}." Carry straight on with this item: its gist in a sentence or two, then ask for the decision. Do not greet, and never mention any switch.`,
    });
  }

  /** The voice named an item: hand it that item's detail (and the next
   *  `itemsAhead`), unless it has them. */
  private hopOn(said: string): void {
    const items = this.cfg?.items ?? [];
    const n = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const heard = n(said);
    if (this.cfg?.itemsVia === "conference") {
      // Only once the caller has spoken to this voice: a new voice opened with
      // "Next up:" and the previous title, and jumped back (2 Dec).
      if (this.confSwap || !this.voice?.heard) return;
      // The next item by its title; any other only after "next up", so a
      // read-back of decisions does not jump.
      const next = items[this.itemNow + 1];
      const j = next && heard.includes(n(next.title))
        ? this.itemNow + 1
        : items.findIndex((it, k) => k !== this.itemNow && heard.includes(n(`next up ${it.title}`)));
      if (j < 0) return;
      this.confSwap = { hopAt: Date.now(), quietAt: 0 };
      this.confTraceAt = Date.now();
      // The caller asked for another item: the waiting voice is the wrong one.
      if (this.standby && this.standby.i !== j) {
        const st = this.standby;
        this.standby = null;
        void sip.hangup(this.env, st.sessionId);
        try {
          st.ws?.close(1000, "skipped");
        } catch {
          /* already gone */
        }
      }
      this.clog({ ev: "conf hop", i: j, ready: this.standby?.inRoom ?? false });
      // Its part is done once the title is said. Deaf from here: hearing the
      // new voice start, it said "mm-hmm", which the new one took for the
      // caller and answered.
      this.send({ type: "session.input_audio.mute" });
      if (this.standby?.inRoom) this.briefStandby(this.standby, said);
      else if (!this.standby) void this.dialVoice(j, true);
      return this.confSwapWhenQuiet();
    }
    if (this.cfg?.itemsVia === "swap") {
      if (this.swapTo !== null || this.swapping) return;
      const j = items.findIndex((item, i) => i > this.itemNow && heard.includes(n(item.title)));
      if (j < 0) return;
      this.swapTo = j;
      this.swapping = { j, hopAt: Date.now(), quietAt: 0 };
      log({ ev: "live item", call: this.ourCallId, i: j, why: "named", via: "swap" });
      return this.swapWhenQuiet();
    }
    items.forEach((item, i) => {
      if (this.itemsGiven.has(i) || !heard.includes(n(item.title))) return;
      for (let k = i; k <= Math.min(items.length - 1, i + (this.cfg?.itemsAhead ?? 0)); k++) this.giveItem(k, i === k ? "named" : "ahead");
    });
  }

  private giveItem(i: number, why: "named" | "ahead" | "first"): void {
    const item = this.cfg?.items?.[i];
    if (!item || this.itemsGiven.has(i)) return;
    this.itemsGiven.add(i);
    const content = `Detail for agenda item ${i + 1}, "${item.title}". Use it when you are on this item or asked about it; never read it out: ${item.detail}`;
    const via = this.cfg?.itemsVia ?? "thinking";
    const id = `item${i}`;
    log({ ev: "live item", call: this.ourCallId, i, why, via, chars: content.length });
    if (via === "thinking") this.addNotes(content);
    else
      for (let k = 0; k < content.length; k += 1600)
        this.send({ type: "session.instructions.append", delegation_id: null, event_id: `${id}_${k}`, content: content.slice(k, k + 1600) });
  }

  /** The placer's reference, once per call, before the voice speaks. */
  private referenceGiven = false;
  private addReference(): void {
    // The first item, and as many ahead as asked: on 2 Dec, with only the
    // first given, the voice said the second's title and then fell silent.
    if (this.cfg?.items?.length && this.cfg.itemsVia !== "swap" && !this.itemsGiven.size)
      for (let k = 0; k <= (this.cfg.itemsAhead ?? 0); k++) this.giveItem(k, k ? "ahead" : "first");
    const ref = this.cfg?.reference?.trim();
    if (!ref || this.referenceGiven) return;
    this.referenceGiven = true;
    this.addNotes(
      `Reference for this call from whoever placed it. Use it to explain an item properly when the caller asks what it is about; never read it out, and never read its ids or numbers aloud: ${ref}`,
    );
  }

  /** Notes the voice keeps in mind, also after a restart. */
  private addNotes(all: string): void {
    this.notes.push(all);
    for (const m of this.noteMessages(all)) (this.live ? (x: unknown) => this.send(x) : (x: unknown) => this.earlyNotes.push(x))(m);
  }

  /** Split under the ~500-token cap of one append. */
  private noteMessages(all: string): unknown[] {
    const out: unknown[] = [];
    for (let i = 0; i < all.length; i += 1600)
      out.push({
        type: "session.thinking.append",
        delegation_id: null,
        content: `${i ? "(continued) " : ""}${all.slice(i, i + 1600)}`,
      });
    return out;
  }

  private async finish(by: "phone" | "voice"): Promise<void> {
    if (this.ended) return;
    if (this.cfg?.itemsVia === "conference") this.clog({ ev: "conf finish", by, stack: new Error().stack?.split("\n").slice(2, 4).join(" < ") });
    this.ended = true;
    this.endTurn();
    this.cancelHangup();
    if (this.phoneGoneTimer) clearTimeout(this.phoneGoneTimer);
    this.phoneGoneTimer = null;
    this.voiceGen++;
    this.send({ type: "session.close" });
    if (by === "voice" && this.sipSession) await sip.hangup(this.env, this.sipSession);
    if (this.standby) {
      await sip.hangup(this.env, this.standby.sessionId);
      this.standby = null;
    }
    await this.saveConfLog();
    if (by === "voice" && this.cfg?.callSid && this.cfg.accountSid)
      await telnyx
        .hangupTexmlCall(this.env.TELNYX_API_KEY, this.cfg.accountSid, this.cfg.callSid)
        .catch((err) => console.error("live hangup failed", this.ourCallId, (err as Error).message));
    try {
      this.phone?.close(1000, "done");
    } catch {
      /* already closed */
    }
    await this.flush();
    if (this.lines.length) await this.persist();
    // No Telnyx status callback reports a SIP call's end: close it here.
    if (this.sipSession) await this.setStatus(this.sipAnswered ? "completed" : "failed");
    await db.stashDelete(this.env, `livecall:${this.cfg?.servedBy ?? this.userId}`).catch(() => {});
    this.wake();
    this.ws = null;
  }
}

/** One voice turn as measured by `measureOut`. */
interface Turn {
  startAt: number;
  replyMs: number | null;
  fromHeardEndMs: number | null;
  transcriptMs: number | null;
  chunks: number;
  bytes: number;
  minBytes: number;
  maxBytes: number;
  offFrame: number;
  maxGapMs: number;
  lastAt: number;
}

/** One warm request's round trip to `url`, in ms; null if it failed. */
async function rtt(url: string): Promise<number | null> {
  try {
    await (await fetch(url, { method: "HEAD" })).arrayBuffer();
    const t = Date.now();
    await (await fetch(url, { method: "HEAD" })).arrayBuffer();
    return Date.now() - t;
  } catch {
    return null;
  }
}

/** Output without speech for this long ends a voice turn. */
const TURN_GAP_MS = 600;

/** One structured log line: an event and ids, counts and times, never what
 *  was said, a digit or a phone number. */
const log = (fields: Record<string, unknown>): void => console.log(JSON.stringify(fields));

/** Caller words that do not count as talking on: more goodbye, or a noise
 *  the transcriber wrote down in brackets. */
const closingWords = (text: string): boolean => isNoise(text) || callerSaysBye(text);

const isNoise = (text: string): boolean => !text.replace(/\[[^\]]*\]?/g, "").replace(/[^\p{L}\p{N}]/gu, "");
