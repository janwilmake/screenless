---
name: call
description: Phone the user with the decisions only they can make, and carry on with their answers — `screenless call` rings them, holds the conversation and returns the transcript. Use when the user asks to be called ("call me about these", "/call", decide these tickets or PRs by phone), and whenever they say they will be AFK, away, stepping out, offline, on a walk, in a meeting, "call me if you need me", or otherwise unreachable — then, for the rest of the session, place a call instead of stopping the turn with a question. Also covers how long a brief may be and how to split a long one into items with `--brief-file`.
---

# call

`screenless call` rings the user, holds the conversation, and returns the
transcript when they hang up. The voice on the phone has no tools and takes no
action: it relays your questions and collects the answers, and you act on them
here. It is how a session gets a decision from someone who is not looking at
the terminal.

Three ways in:

- **Asked for.** The user says "call me about these", "/call", or wants to
  decide a batch of things by phone: the stale tickets, the PRs waiting on
  them. Place one call with all of it, and when it is more than a question or
  two, give the voice a brief (see *`--brief-file`* below).
- **Called back.** The user rang the line to talk something through, and the
  voice promised a callback once this session had gathered it (the watcher
  prints `callback promised`). The user is waiting for it: gather, then
  call within minutes.
- **Away from the keyboard.** The user says they are stepping out but want the
  work to keep going. Normally, when you hit something only they can decide,
  you end the turn and wait; they cannot answer a terminal they are not
  looking at, but they can answer a phone. So for the rest of the session,
  **never end a turn on a blocking question: phone it instead.** This is armed
  the moment they say they are away and stays on until they say they are back
  (or the session ends).

## The rule while they are away

When you reach a point where you would otherwise stop and ask the user a
question:

1. **Decide whether it is really theirs.** Most "questions" are you being
   cautious about something reversible — a name, a file layout, which of two
   equivalent approaches. While they are away, decide those yourself the way a
   trusted colleague would, and note the choice in your report. A call is for a
   *genuine* fork: irreversible, expensive to undo, or a matter of their taste
   and priority that you cannot infer. Do not phone someone on a walk to ask
   where to put a helper function.

2. **Place the call, and block on it:**

   ```bash
   screenless call "<the question, written to be heard>" --json
   ```

   `screenless call` (with no `--to`) dials the user's own verified number and
   **returns only when the call has ended**, printing the transcript. Read the
   `transcript` array from the JSON, take the decision from what they said, and
   carry on. You are not stopping the turn — you are waiting inside it.

3. **Continue.** Apply the answer and keep working until the next genuine fork,
   then call again. One call per decision, for the rest of the session.

## Before you dial: gather the context

The voice knows only what you give it. When the user asks something the brief
does not answer, it offers to check, and a fork of this session looks it up
while you wait on the call (read-only), but each lookup costs them half a
minute or more of waiting on the phone, and often they say "don't bother"
and decide without it. On a real call they asked "what are these seventeen
tickets about?", "which customer is this for?" and "do you know what
changed?", and none of it was in the brief. So the work before the call is
most of the call.

**Start from the lessons of earlier calls**: `.agents/call-context.md` in the
repo, if it exists (see *After the call* below). Each line there is context a
past call was missing; gather it this time without being asked. Then:

- **Read the source, not your memory of it.** For each decision: the
  ticket with its description and comments (the intent lives there), the
  linked PR's actual diff (never summarise a diff you have not read), its
  state now (merged, CI, review, who it waits on), related tickets, and the
  thread or message where it was asked for, with who asked and when.
- **Check the state just before dialling.** A fact that was true this
  morning and is not now is worse than none: the user decides on it.
- **Answer the follow-ups in advance.** Expect "why", "what is the
  evidence", "who asked", "what changed in the code", "which customer",
  "what happens if we don't", and write the answers down.
- **Work out each option's consequence and your recommendation**, with the
  reason, so the user can say "yes" and be done.
- **Name what you could not find.** "Unknown: whether Tamás has seen it" lets
  the voice say so instead of guessing.

All of that goes in the brief (`--brief-file`, below), not in the spoken
prompt. Gathering it may take minutes per decision; it is worth them. A
single question while the user is away needs the same, only smaller.

## Writing the question for the ear

The call is spoken, and the user is walking, driving, or half-listening. Write
what the assistant says the way the morning brief does — context, then the
question, last:

- **One or two sentences of context first.** What it is, and why it needs them.
  They have not seen their screen since they left.
- **Then the one question, with named options.** "Ship it behind a flag, or
  hold the whole PR until the migration lands?" beats "how should I handle
  this?".
- **Say what you will do with each answer**, briefly, so a one-word reply is
  enough: "if you say hold, I leave the branch and move on."
- Keep it under about a minute of talking. If you have several decisions
  waiting at once, put them in **one call** as two or three items, not three
  separate calls — it is their phone, and their credit.

## When the decisions need context: `--brief-file`

The prompt is what the voice says; it cannot look anything up during the
call. Everything it should be able to answer — "why", "who asked", "what
does the diff change" — goes in a file:

```bash
screenless call "<the short spoken agenda>" --brief-file brief.md --json
```

- **One block of background**, no `## ` headings: up to 36,000 characters,
  one voice holds all of it. Enough for a few decisions.
- **A brief in items**, for many decisions or a lot of context each: every
  `## ` heading starts an item, and each item gets a voice of its own that
  knows only that item, so no item's detail crowds out another's. 2 to 30
  items, up to 40,000 characters each.
  - **The heading is said aloud** ("Next up: <heading>") and is how the
    caller asks for an item, so write a short spoken title: "Loxo index on
    production", not "HYR2-3390 / PR #3557 (prod)".
  - **Open each section with the decision**: the question, the options and
    your recommendation, in two or three sentences. The voice starts from
    that, and the caller can answer it in one word.
  - **Then everything about that item and nothing else**: the ticket, the
    discussion, the relevant diff, related tickets and who asked. The voice
    on this item cannot see any other section, so a fact that two items
    need goes in both.
  - **Text above the first heading is shared** by every voice, at most
    8,000 characters: who you are calling and why, how to run the call, what
    happened before it. Keep the per-item facts out of it.
  - **Order the sections as the call should go**, hardest first. The caller
    can still skip or jump to any item by name.
- A brief file only works on a call placed now, not with `--at` or `--hold`.

## After the call: learn from what was missing

Every question the brief could not answer is a lesson. When the call ends,
`screenless call` lists what was **looked up during the call** (`handoffs` in
the JSON). Read the transcript too, for the questions the voice could not
answer that the user chose not to have checked, or that came back unanswered.

For each one, ask: could I have gathered this before dialling? If yes, add
one line to `.agents/call-context.md` in the repo (create it, and `.agents/`,
if needed): the **kind** of context that was missing and where it lives, never
the answer itself, which is stale by the next call.

```markdown
- For a Linear ticket: the customer organization it is for, and the last
  comment on it. (2 Dec, asked "which customer is this for?")
- For a block of tickets: one line per ticket on what it is about, not just
  the count. (2 Dec, asked "what are they about?")
```

Merge a lesson into an existing line rather than adding a near-duplicate,
and keep the file short enough to read before every call. Commit it with the
work the call led to; it is shared with the team, who place calls too. A
question that was about the moment ("can you hear me?", a new idea of theirs)
teaches nothing: skip it. Fewer lookups per call is the measure.

## When the call does not connect

A call can go to voicemail, be declined, or time out. `screenless call` reports
this — a `voicemail` flag, a `failed` status, or an empty transcript. When it
happens:

- **Try once more** if the work genuinely cannot proceed without the answer.
- If it still does not connect, **do not guess on something irreversible.** Do
  the reversible parts you can, leave the blocked decision clearly marked, and
  stop with it written up for when they return — the normal behaviour, which is
  the safe fallback when the phone is the thing that failed.
- If `screenless call` errors because the account is not set up or out of
  credit, say so plainly and fall back to stopping with the question. Do not
  loop retrying a call that cannot be placed.

## Ending the away mode

When the user says they are back — or answers a call by saying so — stop
placing calls and return to asking in the terminal. Give them a short catch-up
of what you decided while they were gone and what each call settled, so the
first thing they see is the trail of choices made in their absence.

## What this does not change

- You still exercise judgement about what is worth interrupting them for. AFK
  is not licence to phone them about everything; it is permission to phone them
  about the few things that would otherwise have stalled until they got back.
- You still never take an irreversible action they did not sanction. The call
  is how you get the sanction — it is not a substitute for it.
