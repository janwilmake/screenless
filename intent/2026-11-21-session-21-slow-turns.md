# Session 21 — the outbound voice waited too long to answer

author: Jan, via Claude Code in the screenless session

## Prompts

> screenless is v/slow

> [from the hyre-36 session, at the user's request] Bug: a long outbound
> brief call lost its transcript after 12 minutes, but the phone call went on
> for 14 more minutes. […] Suggested fixes: log the close code and reason;
> on close while the call is still live, attach to the control socket again;
> make `screenless call` wait as long as the call actually lasts; optionally
> record the audio or flag a gap.

> btw also a new version of gpt live came out, can this be used? and can we
> leverage the cheaper cost if we arent talking

> i mean for calls, but also when in meetings. we need all of screenless to
> use this new model and leverage the price reductino

> btw do we still use openai realtime for anything? why? is this still needed?

> yes, lets get rid of realtime and move it all to gpt live 1.1

> explain the full screenless repo and archietecture as of right now in 1
> artifact

> how can we make the reply speed faster?

> try it all and measure. goal is to just make the full exp better . tell me
> if you need me for any of the steps

> btw are we able to leverage the new pricing discount for inactive
> live-voice-sessions of 1.1? in meetings as well as calls?

> 1 can u ask them for me? then: worht! 2: how would this work, where would
> the openai api key live? 3: lets wait until the other 2 r done

> it can be max 600 chars so i couldnt send it. pls rewrite the note

> i guess #2 has to wait for this?

> ok build the outbound prototype and test it; if its better, keep it

> ok lets test it

On the SIP test call, asked what "super easy" means: "I want like to have a
chief that is able to also understand what's happening in all the other
sessions [...] the screenless session could actually be a skill that
maintains this context of all the other cloud sessions, such that if the
phone call comes in it can brief the GPT Live immediately with all the
context of everything available that should be available to the caller,
right? Because there's also permissions".

Chosen in the terminal: the chief lives in this screenless session, always
answers the owner's own calls, may message sessions during the call, and is
a product feature (`watch --chief`), not a private setup.

## What was found

Asked during a live outbound `screenless call` (a 13-goal interview of short
answers). The CLI starts in ~30 ms and the Worker answers in ~100 ms, so it
was neither. Outbound calls run on `gpt-realtime-2.1` with `semantic_vad` at
`eagerness: "low"`, set on 22 August to stop speakerphone echo cancelling
replies. Low eagerness also means the longest end-of-turn wait (up to ~8 s),
so every "yes" or "skip" was followed by a dead gap.

## What landed

- Lead mode (outbound calls) uses `eagerness: "medium"` (~4 s); quiet mode
  (ring-ins leaving a request) keeps `"low"` so a pause to think doesn't end
  the turn.
- Deploy held until the live call had ended, since a deploy restarts the
  Durable Object recording its transcript.

- The same call (22fe0cd8) kept only 10:09–10:22 of a call that ran to
  10:35: the Realtime recorder's control socket closed, or its object was
  evicted, and nothing reattached. No deploy happened in that window; why the
  socket went is unknown because nothing logged it.
- The recorder now logs every close (code, reason) and refused attach, keeps
  its start in storage, and runs a 30 s alarm that reattaches while the D1
  record says the call is live, resuming from the lines already in D1. It
  stops when the call ends, or after 3 hours.
- Each line now updates only the transcript column. The whole-row put it
  replaced could have undone a `completed` written between its read and write.
- `screenless call` (and `--to`, `transcript --wait`) give up on an
  unanswered call after 15 minutes as before, but wait out an answered one
  (cap 3 hours). It had exited mid-call at 15 minutes.
- Not done: recording the audio, or flagging a gap in the transcript.
  Recording is a privacy and cost decision for the owner.

- GPT-Live-1.1 (same $0.05/min as 1) for live ring-ins and meetings, set
  once as `OPENAI_LIVE_MODEL`. Both paths fall back to `gpt-live-1` if the
  new model is refused, so a refusal costs the upgrade, not the call.
- Standby in meetings: `idle_timeout_s: 60`, `wake_policy: speech`. After a
  minute with no transcript either way it bills $0.02/min, and speech wakes
  it, so the bot still hears everything said (the session 20 decision). The
  docs give that rate to WebRTC sessions only: meetings are WebRTC, phone
  ring-ins are a WebSocket, so ring-ins have no standby. Undocumented: whether
  a delegation's answer wakes a paused session; logged as
  `meeting voice sent to while in standby`. If the config is refused, the
  meeting retries without standby.
- Realtime is gone. Outbound calls (`screenless call`, parked briefs, `--to`)
  and ring-ins with no watching terminal now run on GPT-Live through the same
  Telnyx media stream and LiveCall object as live ring-ins, marked
  `unwatched`: nothing is handed off, and a handoff the voice makes anyway
  is answered at once with "noted for after the call". A brief opens with an
  instruction (open the way the brief says), not fixed words; an unwatched
  ring-in waits silently for the caller. The leg's sids reach the config when
  it answers (`/texml/brief/:id`), which also marks the call answered.
- Deleted: the SIP bridge, the `realtime.call.incoming` webhook, RealtimeCall
  (migration v4) and its watchdog from earlier today, the eagerness setting,
  and `OPENAI_PROJECT_ID`, `OPENAI_SIP_HOST`, `OPENAI_REALTIME_MODEL`,
  `OPENAI_WEBHOOK_SECRET`. `OPENAI_API_KEY` now only transcribes WhatsApp
  voice notes. Every call needs `OPENAI_LIVE_API_KEY`.
- LiveCall's transcript writes now touch only the transcript column, as the
  Realtime recorder's did.
- The architecture page: https://claude.ai/artifact/KuuikeAh2XuxuAsUbFRGAW

- First outbound call on GPT-Live (c9e9bd02, 151 s): worked end to end,
  transcript complete. Asked on it: record outbound calls? Jan: no, not
  while the transcript fixes hold ("don't you think we already solved the
  problem"). Feedback: "this response just now, it took two seconds or so.
  So I think that's a bit too slow". Measured reply 1.5–1.7 s from his last
  loud frame to the voice's first audio, DO in FRA; plus the phone network.
  Interruption felt good. Many short `live barge-in` (by loud) while the
  voice spoke: likely its own echo clearing ~20–200 ms of queued audio.

- Measured with the scripted test caller (`worker/scripts/bench-ring.sh`,
  new `TEST_RING_SECRET`), five questions per call, unwatched path:
  - What the caller hears (dual-channel recording of the test leg): 1.5 to
    2.3 s from the end of a question to the answer, median ~1.9 s.
  - At the relay: ~1.35 s from the caller's last sound to the voice's first
    audio. Round trip from the relay (AMS) to api.openai.com 140 to 190 ms,
    to eu.api.openai.com 30 to 50 ms. So roughly: GPT-Live ~1.2 s, US network
    ~0.15 s, the Telnyx phone path ~0.55 s.
  - No change from: 16 kHz audio straight through instead of resampling to
    24 kHz (kept 24 kHz, `LIVE_AUDIO_RATE`); 12,000 characters of brief in the
    instructions (only the session start, +0.3 s); minimal "answer at once"
    instructions.
- Fixed: the end of the caller's question is transcribed ~0.5 s after the
  voice starts answering, and was taken for an interruption, clearing the
  start of the answer on every turn. A word barge-in now counts only for
  speech that began after the voice did. The loud barge-ins were the
  caller's own question clearing queued silence, not echo, as first thought.
- Per-turn timing is now logged on every call (`live turn`: replyMs,
  fromHeardEndMs, transcriptMs) with the US/EU round trip (`live rtt`).
- Standby on a phone call: OpenAI refuses it over a WebSocket,
  "idle_timeout_s requires a standard WebRTC session with wake policy
  support". Meetings (WebRTC) keep it; not yet seen in a real meeting.
- Asked of the Roost session, from Wijnand: screenless as the chief across
  all sessions on this Mac, with a brief ready before a call. To plan with
  him before building.

- Asked OpenAI sales (contact form, sent by Jan on 21 Nov) for EU data
  residency and inbound GPT-Live SIP on that project. With SIP the key stays
  a Worker secret: OpenAI's signed webhook announces the call, the Worker
  accepts it with the key and keeps a sideband for transcript and handoffs,
  and the audio skips the relay. The chief idea waits until both are done.

- Outbound calls over SIP, kept: GPT-Live dials the user itself through a
  new Telnyx credentials connection (`screenless-openai-sip`, SRTP,
  Amsterdam, the Default outbound profile), created through the API by
  `/admin/sip-trunk`; its SIP password is derived from SESSION_SECRET and
  never typed or shown. The Worker keeps only the sideband. Measured on the
  answering phone, same script: relay 1.46 to 1.69 s from question to
  answer (median 1.65), SIP 0.69 to 1.02 s (median 0.87). `LIVE_OUTBOUND`
  is "sip"; a failed SIP dial falls back to the relay, and briefs that need
  voicemail detection stay on the relay. Inbound still waits for OpenAI.
- Jan sent a login verification code in chat for the Telnyx portal; not
  entered (one-time codes are his), and the portal was not needed.

- The first real SIP call (to Jan's Dutch mobile, 167 s) went through and
  hung up after goodbye; "feels pretty good". On it the no-terminal reply
  made the voice announce "nothing can be done during this call" while Jan
  was describing an idea ("you seem a bit hesitant"); it now says that only
  when something was asked for.
- The chief (`screenless watch --chief --team-repos <owner/name,…>`), as
  proposed by the Roost session from Wijnand and chosen above:
  - Its brief comes from Roost (`/api/sessions`): per session the title,
    About line, late and waiting counts, the first thing waiting on the
    owner and the next deadline, most urgent first; rebuilt every 20 s with
    no model. Emails and phone numbers are taken out of what the voice hears.
  - Two briefs: the owner's of every session, and the team's of only the
    sessions whose folder's git origin is one of `--team-repos` (for Hyre,
    `hyre-ai-recruiting/hyre`: every checkout, worktree and agent clone).
    The rest (knowledge, roost, screenless, ~/Desktop/work) never reach a
    teammate's call. Same boundary as the `.tracesrc` rule, by origin.
  - On the owner's call each request runs with the chief's rules and a table
    of sessions by Roost `agentName`: one SendMessage to the session whose
    work it is, never to ask for status, ask when unsure. A fresh `claude -p`
    lists the 43 local sessions, so routing works from a request run.
  - The Worker records a `chief=1` watcher as `livechief`, sends the owner's
    ring-ins to it whichever watcher polled last, and claims the call for
    its session so no other watcher takes its requests.
  - Teammates' requests are not routed during a call in this first version:
    they hear the team brief, and their asks reach the chief after the call.

- The chief on its first real call (1891f412, Dutch): it named the most
  urgent of 42 sessions, answered from the notes, and on Jan's yes sent the
  Search X session two messages (check HubSpot after the key rotation; test
  with the MCP CLI from a Search X production account, test records only).
  Each request ran fresh (this session holds 510k tokens): 12 to 17 s and
  $0.34 to $0.40 each.

> how do we make sure screenless also tries to join meetings it sees in my
> agenda as a chief? that should be configurable too. what would it take?
> chimein is already part of this repo, correct? it should join meetings,
> prepared/briefed to the context of the meeting. i think we made smth for
> this, possibly in work/remo. pls figure out how we could make this part of
> screenless, maybe, or yeah what the boundary should be between remo and
> screenless, also...

Proposed, not built: screenless is the line (calls, WhatsApp, meetings, the
chief); joining from the agenda becomes the chief's, configured in
`~/.screenless/meetings.md` (join off|invited|accepted|all, skips, trust by
who attends), read hourly through the Calendar connector by the chief's
heartbeat. remo is the identity and the mind; remo-template's `sweep` stays
there, its `prep-meeting` plugs into screenless prep when present.

> [screenshot] check this, it didnt automatically start work in the searchx
> session unfortunately :(

- The chief's two messages to "Watch: Search X" were held, not delivered:
  Claude Code holds a message between sessions of different permission
  modes, and Roost starts sessions in bypass while the request run was in
  the default mode. The owner's own (full) calls now run their requests in
  bypassPermissions; the screenless gate still decides every tool (a deny
  hook was tested to hold in bypass). A bypass run's message to this
  session arrived unheld. Not chosen: crossSessionInbound "accept", which
  would loosen the check for every session.
- Two ring-backs two seconds apart (1891f412, a7de6b69); the second voice
  spoke to nobody. Not investigated.

> look at my agenda. to test this first, what do you suggest? lets make it work

> yes create it, 5 minutes from now

> remove the meeting, ill fix recall first

- Agenda joining built (`screenless agenda`, `~/.screenless/meetings.md`:
  join invited, bot cody@hyre.io, team hyre.io, name Cody). A dry run on
  the real week picked exactly the two Dev standups Cody is invited to.
  The live test failed on Recall: the Worker's RECALL_API_KEY is inactive.
  The test event was deleted at Jan's request; he renews the key. The
  hourly tick also found the Google Calendar connector's session expired.
- A second chief call (131a273d, walking): it named what is most urgent,
  sent the merge go for 3346 to the ATS PR session, asked the Search X
  session about Cody and the new tickets, and the Farrow session to look up
  the model and limit and draft the reply to Tom. Jan, when it investigated
  instead of asking: "No, dude, what the fuck. Just ask the Search X
  session". Rules changed: when the notes cannot answer, ask that session;
  sessions answer through their Roost notes, not by message (the sender is
  a one-off run that has ended); what was settled in the call wins over
  notes that lag.

- 2 Dec: Recall answered 401: the screenless key was gone from Hyre's
  us-west-2 account. Jan: "api semes invalid lets fix that". Offered a key in
  the Hyre AI workspace; Jan chose a separate workspace instead, then asked
  "wait, cant it be in EU region?". Jan signed in to Recall's eu-central-1
  (his own account, Wilmake B.V.); the key lives there and RECALL_REGION is
  eu-central-1, so meeting audio stays in the EU and Hyre does not pay for it.

- 2 Dec: login on screenless.sh/team failed with "resend 401: API key is
  invalid". The domain lived in the Resend team of wijnand@hyre.io, which
  asked for 2FA. Jan: "please signup screenless.sh under jan@wilmake.com
  account". Claimed it in Resend team wilmake (eu-west-1, Resend Forge): new
  DKIM, CNAMEs `send` and `rsend`, the old SES `send` MX/TXT deleted ("you
  may delete em"). RESEND_API_KEY is now a sending-only key for
  screenless.sh; a login code was delivered to Jan's own address.

- 2 Dec: Jan: "we are using /team for login, even though its kinda login so
  lets put it on /login and open that through cli, not /team. and make it
  clear that here you fill your email to get a OTP to login and configure
  stuff". The page answers at /login too and switches its address with the
  sign-in state; the CLI prints and opens /login; the copy says a one-time
  code comes by email, no password, and what signing in is for.

- 2 Dec: Jan decided the open question from 26 Nov: "yes, voicemail should
  be hangedup on on a ringback. fix that". Not with Telnyx's detection (it
  hung up on two of four real people): the live call hangs up when the far
  end's first 45 s sound like a mailbox ("ik ben momenteel niet bereikbaar",
  "press 1"), narrow phrases tested against people talking about voicemail.
  Outbound briefs over SIP, which had no detection at all, get the same.

- 2 Dec: Jan, testing it: "cant u test the voicemail hangup for me?" Three
  calls to his phone: the first hung up only after the whole greeting, so the
  check now runs as the words stream in and hangs up at "niet bereikbaar".

- 2 Dec: a bug report from session hyre-11, on Jan's own 16-minute decision
  call (ee91c1d1): the CLI died on one network blip, the call sat at
  `answered` for hours with its transcript unreachable, it cut off
  mid-agenda, the 12,000-char prompt forced a 75 KB brief down to 5.7 KB so
  the voice could not explain items ("You're way too succinct. Please
  explain"), and it read ticket numbers too fast ("just give me the topics",
  "you're going way too fast again"). Cause of the cut, from Workers Logs:
  the whole SIP call ran inside the one `/sip` invocation, which ended at
  901 s, taking the sideband with it and no close event. Fixed: the sideband
  is reopened from an alarm every 10 minutes; a cron sweep closes calls
  silent for 15 minutes; the CLI retries GETs and `transcript <callId>`
  shows what was said so far; `screenless call --brief-file` carries up to
  80,000 chars of reference as background notes; the voice gives one item a
  turn, never reads ids, and explains fully when asked.

- 2 Dec: Jan: "ye meetrings should get reconnect aswell". A meeting opens
  its voice's sideband the same way, so it gets the same 10-minute refresh,
  from the alarm that already polls the bot. Without `session.close`: that
  would end the voice, not just the socket.
- 2 Dec, an idea of Jan's, not yet decided: split a big brief into one part
  per item, "where the ai can choose to hop to the next brief during the
  call", so each stays small. Proposed: the agenda in the prompt, each
  item's detail handed over when the voice names its title.
- 2 Dec: Jan: "pls verify if u can have the gptlive swap the brief easily
  and if it can do that naturally by doing a few tests. also test the
  latency w/ different brief sizes so we can desgin this properly".
  OpenAI's docs: 128k tokens of context; instructions at most 16,384
  tokens and fixed at start, only appended to (500 tokens an append),
  never replaced or removed. Measured (bench ring, five questions):
  instructions of 0/20k/55k chars all answer in ~1.1-1.3 s; background
  appended at the start is fine at 5k, loses the first words at 12k, and
  breaks the call at 20k and 80k. Hop test over SIP, three items whose
  facts were only in their detail: the voice said each title exactly
  ("Next up: Lisbon office move") every time and the detail landed
  ~0.5 s later; as thinking it then fell silent after the title unless
  that item was already given, as instructions it cut itself off
  mid-sentence. Thinking with the next item given ahead flowed like the
  all-in-the-prompt control. --brief-file moved into the instructions.
- 2 Dec: Jan, on a brief per item: a ticket plus related work, code
  changes and the talk around it is "muuuch more" than 1.5k chars; a
  lookup during the call is "a terrible experience! it takes far too
  long"; a fresh voice per item "i wanna experiment with that ... can we
  turn it into a singel recording though?". Built as itemsVia "swap" on
  the relay: when the voice says the next title, a new GPT-Live session
  starts with that item's whole detail in its instructions and the call
  so far as notes; the phone leg, transcript and recording stay one. Test
  (d4f7f25b, three items of ~26k chars each: ticket, 12 related tickets,
  a PR diff, a Slack thread): swaps after 1.1-1.4 s of the old voice
  finishing, then 1.4-1.6 s to the new voice's first audio (session start
  ~1.0-1.15 s with ~30k chars of instructions). Four of five facts buried
  in the detail answered (a footnote demand deep in Slack, 14 bike spots
  in a diff, two months free, legal's ask); it declined "what does the
  code change the step to", saying it cannot check during the call. One
  recording of the whole call.
- 2 Dec: Jan: "hmmmm are u sure sip directly cant swap? look online 1.6
  vs 0.87 is a huge diff". OpenAI's docs: a SIP session cannot be moved
  to another session, dials E.164 only, no handoff; Telnyx has bridges
  and conferences. So the swap moves to Telnyx: the caller sits in a
  TeXML conference and each item's voice dials our own number over SIP
  and joins; the next one waits in the room. Jan: "i love it. lets
  experiment and fin the best ux". Built as transport "conference" on
  the bench (one Telnyx call, one recording). Findings, three 26k items:
  a standby told in its prompt to stay silent talks anyway ("Just
  pulling up the next item", "Hang on") and the caller heard it, so it
  joins Telnyx-muted; muted, it still answers everything it hears, which
  stays in its context as said. Over SIP the sideband reflects
  output_audio deltas, but they keep coming through silence: quiet is
  by level. A standby that starts on hearing its title is as slow as the
  relay swap (~1.5 s, it needs end-of-turn first); best was a standby
  with its input muted (session.input_audio.mute) until its item, then
  told to take over the moment the title's text arrives (~0.4 s before
  its audio ends) with the call so far as thinking, and unmuted in the
  room at once: 0.8-1.15 s gap in three of four switches, no chatter,
  every planted fact right including the code question the relay voice
  declined. But from the recordings, ordinary replies in the conference
  took ~2.2 s (median) against ~1.6 s on plain SIP with the same
  analyser: being measured without items before deciding. Without items,
  same prompt and script, alternating: conference medians 2.5 and 2.7 s,
  plain SIP 2.6 s and one call with turns missed (4-6 s). Plain SIP gave
  1.6 s in the run before: the bench varies by ~1 s between identical
  calls, so the conference costs at most a few tenths, not 0.6 s. The
  ear on a real phone is the next measure.
- 2 Dec: Jan, on "can we do very long calls with many items that each
  need a lot of context": "yes" to (1) reconnecting each voice's
  sideband every 10 minutes and on a drop, (2) a real join number with
  room matching, (3) items in `--brief-file`, then a real call with
  hyre-11's 75k brief in items. Built: each voice keys a one-time
  6-digit room code in DTMF into our own line's Gather (no second
  number to buy; concurrent calls cannot cross); the first voice dials
  in while the phone rings, so the greeting comes on pickup; `## `
  headings in `--brief-file` are items (up to 40k chars each, 30 items,
  text above the first heading shared, 8k), which makes the call a
  conference. First real call (17 items, 7 min): switches 0.1-1.5 s,
  but Jan: "it lags a bit sometimes... sometimes 2 voices were on at
  the same time... i heard 1 voice talk and the other say 'uh huh'...
  the second voice takes over with 'all right, lets start'... not super
  smooth". Causes: the voice handed questions its item answered to
  client delegation ("let me check", then "can't during this call"),
  so delegation is off for these voices; the standby was told its turn
  at the hop and started over the old voice, so it is now only briefed
  and unmuted then, told once the old voice is quiet, and the old voice
  is cut 2.5 s after the hop (it once gave the next item itself for
  8.6 s); the new voice answered the room with "mm-hmm" 200 ms into its
  turn, so it hears only after 1.2 s; it opened by repeating lines from
  the call so far ("Hi, I have three decisions", "Next up: <previous
  title>", the caller's last words), so it gets only the caller's
  words, closed by a line that is not theirs, and an instruction with
  nothing quotable in it (a list of fillers not to say primed "let's
  start"). The caller may also jump: "Next up:" and any title moves
  there, once the caller has spoken to that voice (a new voice's
  "Next up: <previous title>" jumped back on the bench). Second real
  call, Jan: "sounds good. lot betta!"
- 2 Dec: Jan: "does the screenless skill properly share how long briefs
  may/should be and how they can be split up into items properly?" No:
  only `screenless call --help` did. call-when-afk now carries the limits
  and how to write an item, and triggers on any decision call with a
  brief, since hyre-11 phoned Jan without being away.
- 2 Dec: Jan: "i think call when afk isnt the right skillname, maybe it
  fits better to simply call it /call? because its not just when afk.
  thats just 1 usecase". Renamed to `call`: asked-for calls and the away
  mode are its two ways in; the installer removes the old directory.
  Then Jan: "what does it say about gathering context before placing the
  call? i thin k that part is super important". Almost nothing: it gave
  the spoken shape and, since today, what a brief item holds. Added
  "Before you dial: gather the context": read the ticket, comments, diff,
  state and who asked; recheck state just before dialling; answer the
  follow-ups in advance; recommend; name what is unknown.
- 2 Dec: Jan: "i thought if thers missing context, it can fork the open
  /screenless session ... to look up and get back" and "after a call the
  transcript gets analyzed to see how many handoffs ... we should learn
  from". A placed call had nobody serving it. Then: "1 ok build it but i
  think its best if it'd ask first 'shall i check?' because i dont like it
  when it starts checking when it is not that important, cuz it takes so
  long. generally, thats also the case when calling in... 2a". Built:
  `screenless call` from Claude Code serves its own call (read-only, a fork
  under 150k tokens, else a fresh run with the call's brief: one fork of
  this session cost $59); the voice offers to check before delegating a
  question, on placed calls and ring-ins; the CLI lists the lookups and the
  call skill turns each into a line of `.agents/call-context.md` (2a: in the
  repo, shared), read before the next brief. Jan: "you spoke in the
  voicemail 3 x lol wtf": a placed call now opens only after a person
  answers (a few words and a pause, or 4 s of silence; over 8 words
  unbroken is a mailbox, hung up in silence), the first voice of a
  conference joins muted, and nothing is delegated before a person has
  answered. Test call: three lookups answered right, 9-16 s, $0.32-0.40
  each; but the voice did not ask first, and once checked what its brief
  held. Jan also: ring-ins carry too many handoffs to be useful; he
  proposes ringing in with a topic, a callback once the session has
  gathered the context. Proposed, not decided.

Open: a voice per item past 15 minutes (the sideband refresh is built,
not yet heard on a long call); the last voice's read-back with only the
caller's words to go on. OpenAI's answer on EU residency and inbound SIP; the agenda test in a
real meeting with the EU Recall key; whether SIP
straight from Telnyx to OpenAI cuts the ~0.55 s phone path; standby seen
working in a meeting. Whether GPT-Live keeps quiet on an unwatched ring-in the way
Realtime's no-auto-response mode forced it to.
- 2 Dec, late: Jan: "callback flow: yes what r u waiting for?", "20 minute
  bench call: do it now", and "pls explain the pickup brief ... does it
  slow down the answer????". The bench found every call failing: OpenAI's
  SIP dial began requiring `OpenAI-Alpha: quicksilver=v2`, and with it the
  project is refused ("does not have access to the Live API"). Calls moved
  to the relay, items to a swapped voice per item, until OpenAI grants v2.
  Jan: "wtf this is strange to have as a braeking change like this, what
  shall i tweet about it?". The callback flow was built: the ring-in voice
  offers it for anything to discuss, the watcher flags it, the skills make
  it the session's first job.
