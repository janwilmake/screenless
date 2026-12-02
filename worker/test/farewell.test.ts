import { test } from "node:test";
import assert from "node:assert/strict";
import { soundsLikeVoicemail } from "../src/farewell.ts";

test("a mailbox greeting or menu is voicemail", () => {
  // Call 105d226f, 26 Nov: Jan's own greeting, then the carrier's menu.
  assert.ok(soundsLikeVoicemail("Ik ben momenteel niet bereikbaar, maar als je me sneller wil bereiken kan je een e-mailtje sturen"));
  assert.ok(soundsLikeVoicemail("To send your message, press 1. To replay, press 2"));
  assert.ok(soundsLikeVoicemail("Hi, you've reached Sam. I'm not available right now, please leave a message after the tone."));
  assert.ok(soundsLikeVoicemail("The person you are calling is unavailable."));
  assert.ok(soundsLikeVoicemail("Het nummer dat u belt is op dit moment niet bereikbaar."));
  assert.ok(soundsLikeVoicemail("Spreek een bericht in na de piep."));
});

test("a person picking up is not voicemail, even talking about one", () => {
  assert.ok(!soundsLikeVoicemail("Hey, ja, met Jan."));
  assert.ok(!soundsLikeVoicemail("Did the voicemail fix land?"));
  assert.ok(!soundsLikeVoicemail("De server is niet bereikbaar, kun je kijken?"));
  assert.ok(!soundsLikeVoicemail("Can you leave a message for Marco in Slack?"));
  assert.ok(!soundsLikeVoicemail("The API is not available in Europe yet."));
});
