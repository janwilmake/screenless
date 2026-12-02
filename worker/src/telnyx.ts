/**
 * Thin fetch wrapper over the Telnyx v2 REST API.
 *
 * We deliberately avoid the `telnyx` npm SDK here: it is generated for Node and
 * pulls in a lot of surface we do not need. Workers give us `fetch` natively,
 * and we only touch a handful of endpoints.
 */

const BASE = "https://api.telnyx.com/v2";

export class TelnyxError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: unknown,
  ) {
    super(`Telnyx ${status} on ${path}: ${JSON.stringify(body)}`);
    this.name = "TelnyxError";
  }
}

async function call<T>(
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await res.text();
  const parsed = text ? JSON.parse(text) : null;
  if (!res.ok) throw new TelnyxError(res.status, path, parsed ?? text);
  return parsed as T;
}

/** The raw API, for one-off admin work (the SIP trunk in sip.ts). */
export const api = call;

/* ------------------------------------------------------------------ verify */

export interface VerifyProfile {
  data: { id: string; name: string };
}

/**
 * Creates the Verify profile the OTP flow needs. Run once via `POST /admin/verify-profile`;
 * the returned id goes into the TELNYX_VERIFY_PROFILE_ID secret.
 *
 * `whitelisted_destinations` gates which countries may receive an OTP. It is
 * conditionally required depending on how your org is configured, and the value
 * doubles as a spend guard — leaving it as ["*"] means an attacker can pump SMS
 * to any country on your dime.
 */
export function createVerifyProfile(apiKey: string, destinations: string[]) {
  return call<VerifyProfile>(apiKey, "POST", "/verify_profiles", {
    name: "screenless",
    sms: {
      app_name: "screenless",
      code_length: 6,
      default_verification_timeout_secs: 300,
      whitelisted_destinations: destinations,
    },
    // The API rejects the profile unless `call` carries its own destination
    // allowlist too — it is not inherited from `sms`.
    call: {
      app_name: "screenless",
      default_verification_timeout_secs: 300,
      whitelisted_destinations: destinations,
    },
  });
}

export function triggerSmsVerification(
  apiKey: string,
  phone: string,
  profileId: string,
) {
  return call(apiKey, "POST", "/verifications/sms", {
    phone_number: phone,
    verify_profile_id: profileId,
  });
}

export function triggerCallVerification(
  apiKey: string,
  phone: string,
  profileId: string,
) {
  return call(apiKey, "POST", "/verifications/call", {
    phone_number: phone,
    verify_profile_id: profileId,
  });
}

/**
 * Sends a plain SMS from our number. Used for the one-time welcome text, so a
 * new user has the line saved and knows to ring it. Needs a messaging profile
 * on the account; `messagingProfileId` is optional because sending from a
 * number already attached to a profile does not require it.
 */
export function sendSms(
  apiKey: string,
  from: string,
  to: string,
  text: string,
  messagingProfileId?: string,
) {
  return call(apiKey, "POST", "/messages", {
    from,
    to,
    text,
    ...(messagingProfileId ? { messaging_profile_id: messagingProfileId } : {}),
  });
}

/**
 * Note the response field is `response_code`, and its only values are
 * "accepted" | "rejected". An *expired* code comes back as "rejected" here —
 * `expired` only ever appears as the status on the verification record itself.
 */
export async function checkVerificationCode(
  apiKey: string,
  phone: string,
  code: string,
  profileId: string,
): Promise<boolean> {
  const path = `/verifications/by_phone_number/${encodeURIComponent(phone)}/actions/verify`;
  try {
    const res = await call<{ data: { response_code: "accepted" | "rejected" } }>(
      apiKey,
      "POST",
      path,
      { code, verify_profile_id: profileId },
    );
    return res.data.response_code === "accepted";
  } catch (err) {
    // A wrong code on a consumed/unknown verification 404s rather than
    // returning "rejected". Both mean the same thing to the caller.
    if (err instanceof TelnyxError && err.status === 404) return false;
    throw err;
  }
}

/* ------------------------------------------------------------------- calls */

export interface TexmlCallOptions {
  from: string;
  to: string;
  /** TeXML to run when the call is answered — for us, the SIP bridge to OpenAI. */
  url: string;
  statusCallback: string;
  /** Optional. Set only for calls nobody is waiting on (the cron-placed
   *  brief): omitting it means Telnyx runs no answering-machine detection at
   *  all, so a real person can never be hung up on by a false verdict. */
  amdCallback?: string;
  /** Test rings only: record both channels and report the file here. */
  recordingCallback?: string;
}

/**
 * Dials out and runs TeXML we host at `Url` when the leg answers.
 *
 * An explicit `Url` is passed so one standing TeXML application can place every
 * call — the per-call document it fetches is the `<Dial><Sip>` bridge to
 * OpenAI, stamped with our correlation header.
 */
export function initiateTexmlCall(
  apiKey: string,
  connectionId: string,
  o: TexmlCallOptions,
) {
  return call<{ sid?: string; call_sid?: string }>(
    apiKey,
    "POST",
    `/texml/calls/${connectionId}`,
    {
      From: o.from,
      To: o.to,
      Url: o.url,
      StatusCallback: o.statusCallback,
      StatusCallbackEvent: "initiated ringing answered completed",
      StatusCallbackMethod: "POST",
      ...(o.recordingCallback
        ? {
            Record: "true",
            RecordingChannels: "dual",
            RecordingStatusCallback: o.recordingCallback,
            RecordingStatusCallbackMethod: "POST",
          }
        : {}),
      ...(o.amdCallback
        ? {
            MachineDetection: "Enable",
            AsyncAmd: "true",
            AsyncAmdStatusCallback: o.amdCallback,
            AsyncAmdStatusCallbackMethod: "POST",
          }
        : {}),
    },
  );
}

/** The sid of a TeXML conference in progress, by its name. */
export async function texmlConferenceSid(apiKey: string, accountSid: string, name: string): Promise<string | null> {
  const q = new URLSearchParams({ FriendlyName: name, Status: "in-progress" });
  const res = await fetch(`${BASE}/texml/Accounts/${accountSid}/Conferences?${q}`, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!res.ok) throw new TelnyxError(res.status, "conferences", await res.text());
  const body = (await res.json()) as { conferences?: Array<{ sid: string; friendly_name?: string }> };
  return body.conferences?.find((c) => c.friendly_name === name)?.sid ?? body.conferences?.[0]?.sid ?? null;
}

/** Mutes or unmutes a conference participant, by its call sid or label. */
export async function muteTexmlParticipant(apiKey: string, accountSid: string, conferenceSid: string, who: string, muted: boolean) {
  const res = await fetch(`${BASE}/texml/Accounts/${accountSid}/Conferences/${conferenceSid}/Participants/${encodeURIComponent(who)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ Muted: String(muted) }),
  });
  if (!res.ok) throw new TelnyxError(res.status, "participant", await res.text());
}

/** Records an answered TeXML call, both sides on their own channel. */
export async function startTexmlRecording(apiKey: string, accountSid: string, callSid: string, callback: string) {
  const res = await fetch(`${BASE}/texml/Accounts/${accountSid}/Calls/${callSid}/Recordings.json`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ RecordingChannels: "dual", PlayBeep: "false", RecordingStatusCallback: callback, RecordingStatusCallbackMethod: "POST" }),
  });
  if (!res.ok) throw new TelnyxError(res.status, "recordings", await res.text());
}

/**
 * Ends a live TeXML call. The account and call sids come straight off the
 * callback that told us it was a machine, so nothing has to be stored.
 */
export function hangupTexmlCall(apiKey: string, accountSid: string, callSid: string) {
  return call(apiKey, "POST", `/texml/Accounts/${accountSid}/Calls/${callSid}`, {
    Status: "completed",
  });
}

/* ---------------------------------------------------------------- whatsapp */

/**
 * A WhatsApp text from the line's number. Only within 24 hours of the
 * person's own last message (Meta's customer-service window), which a reply
 * to their message always is. Bodies are capped at 4096 bytes; a longer
 * answer is cut, and says so.
 */
export function sendWhatsAppText(apiKey: string, from: string, to: string, body: string, messagingProfileId?: string) {
  const bytes = new TextEncoder().encode(body);
  const text = bytes.length <= 4096 ? body : `${new TextDecoder().decode(bytes.slice(0, 4000)).replace(/�$/, "")}\n\n(cut short)`;
  return call<{ data: { id: string } }>(apiKey, "POST", "/messages/whatsapp", {
    from,
    to,
    // Named outright: an 085 number cannot be put on a messaging profile
    // (that turns on SMS, which it cannot do), so it is not found by number.
    ...(messagingProfileId ? { messaging_profile_id: messagingProfileId } : {}),
    whatsapp_message: { type: "text", text: { body: text, preview_url: false } },
  });
}

/**
 * The bytes of an inbound WhatsApp attachment Telnyx did not pre-fetch, by
 * Meta's media id. Telnyx may answer with the file or with JSON pointing at
 * it; both are handled.
 */
export async function whatsappMedia(apiKey: string, phone: string, id: string): Promise<Response> {
  const res = await fetch(`${BASE}/whatsapp/media/${encodeURIComponent(phone.replace(/^\+/, ""))}/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw new TelnyxError(res.status, "/whatsapp/media", await res.text().catch(() => ""));
  if (!(res.headers.get("content-type") ?? "").includes("json")) return res;
  const j = (await res.json()) as { data?: { url?: string }; url?: string };
  const url = j.data?.url ?? j.url;
  if (!url) throw new TelnyxError(500, "/whatsapp/media", j);
  return fetch(url);
}

/**
 * A reaction on one of their messages, as a person would leave one: the
 * line's 👀 says a live session has it. `messageId` is Meta's wamid.
 */
export function sendWhatsAppReaction(apiKey: string, from: string, to: string, messageId: string, emoji: string, messagingProfileId?: string) {
  return call(apiKey, "POST", "/messages/whatsapp", {
    from,
    to,
    ...(messagingProfileId ? { messaging_profile_id: messagingProfileId } : {}),
    whatsapp_message: { type: "reaction", reaction: { message_id: messageId, emoji } },
  });
}
