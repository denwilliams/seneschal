# Spoken replies on the Mac

In a conversation's composer, enable **Speak replies**. It is off by default, applies only to
that conversation in that foreground window, and is **not saved**. Enabling it elsewhere turns
its previous owner off. Navigating projects/threads, hiding that conversation, changing accounts,
signing out, disconnecting, or deactivating the window returns to text-only. Neither the iPhone
nor background projects inherit this setting.

New completed replies are spoken after the harness reports that the turn has finished. The text
remains unchanged and readable. History, older pages, refreshes, reconnect catch-up, partial
messages and workflow/tool activity do not authorize output. A full live message start/end plus
a new durable reply is required. The app briefly rechecks for turn completion if the transcript is
still catching up. If it cannot confirm completion within five seconds of the live message ending,
the reply stays text-only; a later refresh will not speak it. After a connection gap, missing speech
is preferable to replaying private history. The transcript API caps both written and spoken reply
text at 16,000 characters. Markdown headings/emphasis/list markers and link destinations are not narrated;
fenced/indented code, images and raw JSON payloads are skipped. Inline names remain readable.

## Stop and dictate

- **Stop speaking** or plain **Escape** immediately discards playback. This never deletes the
  written reply, cancels agent/workflow work or turns off speech for the next reply.
- Escape takes precedence over the focused composer **only while speaking** in the key window.
  Idle Escape is passed through unchanged. Sheets/modal dialogs keep their own Escape behavior;
  losing the key window stops speech and resets the mode rather than talking behind a dialog.
- The microphone (Shift-Command-D) still records into an editable draft, never automatically sends.
  Starting it stops output **before** capture starts. While recording, preparing or transcribing,
  completed replies remain text-only; they are not queued to play later, even if history arrives or
  the turn becomes idle only after dictation finishes. The composer explains this
  half-duplex policy. Stop recording, edit if needed, and send normally.
- No barge-in, conversational interruptions, wake words, automatic turn-taking or always-listening.

## Output and privacy

Output uses AVSpeechSynthesizer and an installed macOS voice matching the current locale's
language (preferring its region). There is no new account, speech API, permission or external
speech service. No microphone audio or conversation text is sent to a new provider. Input retains
the existing on-device Parakeet model and microphone permission/download requirements.

Voice/language availability varies by Mac. Install a matching system voice in System Settings →
Accessibility → Spoken Content (called Read & Speak on newer macOS versions). Missing voices or
synthesis startup/failure produce a nonblocking inline message. Chat and the written reply remain
usable. A muted/disconnected speaker cannot be detected by the app; check system audio output.

## Verification

Core state tests use injected output/capture/recognizer fixtures:

```sh
cd apps/apple/Packages/SeneschalCore
swift test
```

Native UI/accessibility checks (with Xcode, xcodegen and an installed matching system voice):

```sh
node apps/apple/MockHarness/server.mjs --speech-fixtures --port 4031
# In another terminal:
cd apps/apple
xcodegen generate
xcodebuild -project Seneschal.xcodeproj -scheme SeneschalMac \
  -destination 'platform=macOS' -derivedDataPath build \
  -only-testing:SeneschalMacUITests/ReplySpeechUITests test
```

The fixture uses only synthetic text and separates tool progress from a long, tool-free final
reply. UI tests exercise opt-in/AX labels, focused-composer Escape, visible stop, retained text,
subsequent replies and ephemeral relaunch. They assert UI state, not physical audibility.
Native CI starts the mock with both `--workflow-fixtures` and `--speech-fixtures` so the full
workflow and speech UI suites run against compatible synthetic data.

### Native/audio smoke (manual, required before claiming audible verification)

1. Use an Apple-silicon Mac with microphone permission, input model ready, a matching installed
   system voice and a working unmuted speaker/headphones. Start the synthetic mock above.
2. In the main conversation enable Speak replies. Dictate a synthetic sentence with
   Shift-Command-D; stop recording, confirm the editable draft, then send manually.
3. Confirm the full written answer and **actually hear** its prose (not the code/tool progress).
   While it plays, focus the composer and press Escape. Confirm prompt silence, retained text,
   unchanged workflow state, and that the next sent message is spoken again.
4. Repeat using visible Stop speaking. Start the microphone during output: confirm silence before
   listening and no synthesized text in the resulting draft. A reply finishing during dictation
   must stay silent even when transcription finishes.
5. While speaking, change project/thread, hide the detail pane, switch windows/accounts and sign
   out: confirm silence/text-only. Open/reopen/refresh/reconnect a completed thread: no history
   replay. With a sheet open, Escape must dismiss the sheet normally, not trigger agent controls.
6. Try an unavailable locale voice and disconnected audio output; ensure nonblocking failure or
   text-only use. Record OS/voice/device, commands, observed audio and failures without private text.

This implementation worker was Linux: no Xcode, native UI execution, microphone, speaker or Mac
screenshots were available. The unmodified core package also relies on Apple URLSession streaming
APIs. A temporary Linux-only copy with networking import/stub shims ran the injected state suite;
that is not a native build or an audio smoke result. No Linux portability changes ship in this PR.
