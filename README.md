# Voice Interpreter

## Run the demo without keys

```sh
docker compose up --build
```

Open `http://localhost:3000` and select **Play the recorded demo**. The `docker-compose.yml` publishes port 3000 and starts without a `.env` file or API keys. The audio and transcript capture six test turns from the interpreter, using synthesized inputs. The demo shows Marathi, English and Hindi switching with Kannada replies on one phone. It does not capture microphone audio or contact the speech provider. Docker needs internet on the first build to download the base image and dependencies. Live interpretation of new speech needs a Gemini API key on the server.

Voice Interpreter runs an in-person conversation on one phone. Kannada is selected at startup, with Hindi for replies until the first other language is heard. Speak Marathi, Hindi, English, or another recognized language. The app detects the language of each phrase and speaks the translation in Kannada. When the other person answers in Kannada, the app translates back into the latest language you spoke. Voice commands and the browser's conversation-language picker can change the selected language.

## Code structure

| Path | What it owns |
| --- | --- |
| `android/app/src/main/java/dev/voiceinterpreter/` | Android Quick Settings tile, permission handoff, foreground service, microphone capture, playback, and transcript. Start with `InterpreterTile.java`, `StartActivity.java`, and `InterpreterConnection.java`. |
| `ios/App/` | iPhone setup, transcript, Action button shortcut, audio capture, WebSocket session, and playback. Start with `InterpreterShortcuts.swift` and `InterpreterSession.swift`. |
| `ios/LiveActivity/` and `ios/Shared/` | iPhone Live Activity and the activity state shared with the app. `ios/project.yml` defines the Xcode targets. |
| `public/` | Installable browser client. `app.js` handles the session and transcript, `capture.js` captures audio, and `sw.js` caches the app shell. |
| `server.js` | HTTP/HTTPS entry point, static assets, optional phone-test authentication, and WebSocket upgrades. |
| `session.js` | Per-conversation audio buffering, speech boundary detection, routing, translation queue, and cleanup. |
| `interpreter.js` and `public/languages.js` | Voice command matching, language codes, one-way mode, and two-way routing. |
| `provider.js` | Gemini WebSocket and REST adapter for live transcription, contextual transcription recovery, and speech translation. |
| `phone.js`, `.vscode/tasks.json`, and `scripts/` | Test tunnel, VS Code tasks, and native build commands. |
| `test/` and `outputs/` | Backend tests and the packaged Android APK. |

## Architecture

```mermaid
flowchart LR
    Android["Android Quick Settings tile"]
    iPhone["iPhone Action button or Shortcuts"]
    Browser["Web app microphone button"]
    Native["Native clients"]
    Gateway["Node.js WebSocket gateway"]
    Session["Conversation session and speech boundaries"]
    STT["Gemini Transcribe Live"]
    Router["Voice commands and language routing"]
    Translate["Gemini Live Translate"]
    Playback["Client transcript and speaker"]
    Android --> Native
    iPhone --> Native
    Native -->|"PCM over /api/native/listen"| Gateway
    Browser -->|"PCM over /api/listen"| Gateway
    Gateway --> Session
    Session -->|"Speech audio"| STT
    STT -->|"Partial and final transcripts"| Session
    Session -->|"Final transcript"| Router
    Router -->|"Target language"| Translate
    Session -->|"Original audio for the turn"| Translate
    Session -->|"Transcripts and session events"| Gateway
    Translate -->|"Translated PCM and text"| Session
    Gateway --> Playback
```

1. **Start and capture.** The Android tile uses a brief visible activity to start a microphone foreground service. The iPhone target uses an audio-recording App Intent and Live Activity. The browser starts on its microphone button. All three send 16 kHz mono PCM in 100 ms frames.
2. **Transcribe.** The server groups frames into turns using audio level and silence. It streams utterances to Gemini Transcribe Live and sends interim and final text back to the phone. If a turn times out, its language is ambiguous, or it uses Devanagari, the server independently checks the buffered audio without assuming Hindi. The phone connection stays open.
3. **Route.** A request such as “I want to talk in Kannada” sets Kannada as the conversation language. Speech in any supported input language goes to Kannada. Kannada replies go to the most recent non-Kannada language, with the language of the command as the initial fallback. “Stop translation” ends the session. The app acts on commands silently.
4. **Translate and play.** The server starts streaming the original audio to Gemini Live Translate while the speaker talks. It checks the wording once the phrase ends, including a separate wording review for Kannada. When the direct audio passes those checks, it can carry over the speaker’s pacing, tone and emotion. Otherwise, the server reads the reviewed wording in a synthetic voice. The browser pauses capture during playback and resumes after a short pause to avoid speaker echo.

### Connections and data

- The backend holds `GEMINI_API_KEY` in its environment. Phone clients connect to a trusted HTTPS address and receive translations over a secure WebSocket.
- The browser checks `/api/status` before connecting. Its WebSocket at `/api/listen` requires the same origin and uses the phone-test session cookie when a passphrase is configured. Native clients use the passphrase at `/api/native/listen`.
- Native transcripts and server audio buffers live in memory. The web client keeps recent transcript lines in the current tab’s session storage. The browser service worker caches interface files. The server sends audio to Gemini during the session.
- The server limits the size of audio frames and conversation queues, and closes sessions after nine minutes. There is no database in this build. The automated tests use simulated provider events.

The Android APK has been built and its debug signature verified. The iPhone source and Xcode project are in the workspace. A signed iPhone build and live phone tests are still pending.

## Work in VS Code

Open this project folder in VS Code. Use **Terminal → Run Task** to select **Build Android APK**, **Build iPhone App**, **Build Android and iPhone**, or **Start Phone Test Server**. On macOS, **Shift–Command–B** runs the Android build by default. The Android task writes a signed debug APK to `outputs/voice-interpreter-android.apk`.

The iPhone task invokes `xcodebuild` from VS Code and requires full Xcode with the iOS 26 SDK on the Mac. Configure the signing team for both iOS targets or launch VS Code with `IOS_DEVELOPMENT_TEAM` set. The resulting signed device app is under `ios/build/Build/Products/Debug-iphoneos`.

## Prepare the test

Use Node.js 22 or later and a [Gemini API key](https://aistudio.google.com/apikey) with access to Gemini 3.5 Transcribe Live and Gemini 3.5 Live Translate Preview. The server sends microphone audio to Google during the session. Ask both participants if they agree before starting a test.

```sh
npm ci
cp -n .env.example .env
```

Set `GEMINI_API_KEY` in `.env`. Keep the key on the server and out of the browser.

For a computer test, run `npm start` and open `http://localhost:3000`.

### Test on your phone

Use a trusted HTTPS URL to enable microphone capture. The shortcut below runs the interpreter and an authenticated temporary Cloudflare Quick Tunnel on your Mac. Cloudflare carries traffic between the phone and the Mac. The app requires a passphrase for both the page and the microphone connection.

1. Install [cloudflared](https://developers.cloudflare.com/tunnel/downloads/) if needed.
2. Run `npm run phone`. Keep the terminal open.
3. In Safari on iPhone or Chrome on Android, open the HTTPS URL printed by cloudflared. Enter the username `interpreter` and the passphrase shown in the terminal.
4. Tap the microphone, allow access, and wait for **Listening**. Kannada is the initial conversation language. To change it, use the picker or say a command such as “I want to talk in Spanish.” Then speak in whichever language you prefer. Wait for audio before the other person replies. The status below the picker shows the language in which you will hear replies. Use **Copy** for the transcript.
5. Stop the command with Control-C after testing. Use a fresh URL for the next session.

If you already have a trusted HTTPS reverse proxy, run `npm start` with `VAANI_PHONE_PASSWORD` set. Preserve the original Host header and allow WebSocket upgrades on `/api/listen`. For direct HTTPS, provide `VAANI_TLS_CERT` and `VAANI_TLS_KEY`, set `HOST` to the LAN address, and use a certificate trusted by the phone. If you want a home-screen icon, use the browser’s Add to Home Screen option.

### Docker

The Docker build packages the web client and its Node server. Set `GEMINI_API_KEY` and a random `VAANI_PHONE_PASSWORD` of at least 16 characters in your local `.env`. The container port must stay private behind HTTPS for a remote demo. This command maps it to the host loopback address so a local HTTPS proxy can reach it.

```sh
docker build -t voice-interpreter .
docker run --rm --env-file .env -e HOST=0.0.0.0 -e PORT=8080 \
  -e VAANI_BEHIND_HTTPS_PROXY=1 -p 127.0.0.1:8080:8080 voice-interpreter
```

Configure the HTTPS proxy to preserve the external Host header and pass the WebSocket upgrade. For a phone-only test with a temporary link, `npm run phone` is the shorter path.

## Android Quick Settings

The native Android client uses the same interpreter server and supports Android 8 or later. **Voice Interpreter** is a descriptive label while the name is undecided.

1. Build the debug APK with Android SDK Platform 36, Build Tools 35.0.0, and JDK 17 or later. From the `android` directory, run `./gradlew :app:assembleDebug`. Install the APK at `android/app/build/outputs/apk/debug/app-debug.apk` on the test phone.
2. With `npm run phone` active on the Mac, open the Android client once. Enter the server’s HTTPS URL and phone test passphrase, then save the connection. Tap **Start listening** once to grant microphone access and, on Android 13 or later, choose whether to allow the active-session notification. A new temporary tunnel may require updating the saved connection.
3. Tap **Add Interpret tile**. On older Android versions, edit Quick Settings and drag **Interpret** into the active tiles instead.
4. Switch to another app, open Quick Settings, and tap **Interpret**. Android briefly shows the microphone launch panel, then returns you to the previous app. The foreground service listens, speaks translations through the phone’s current audio output, and shows an active-session notification when notifications are allowed.
5. Tap **Interpret** again, use **Stop** in the notification, or say “Stop translation.” Tap the notification to see the transcript in the Android client.

The tile listens to the surrounding conversation through the phone’s microphone. Calls and other apps already using the microphone can affect capture. For testing through an HTTPS reverse proxy, pass WebSocket upgrades on `/api/native/listen` as well.

## iPhone Action button

The native iPhone target uses iOS 26 or later and the same server address and phone test passphrase as Android. The shortcut uses Apple’s audio-recording App Intent with a Live Activity during the session.

1. Open `ios/VoiceInterpreter.xcodeproj` in Xcode with the iOS 26 SDK. Select your signing team for **VoiceInterpreter** and **InterpreterLiveActivity**. If your team needs unique bundle identifiers, update both targets and keep the widget identifier prefixed by the parent app identifier.
2. Select your iPhone as the run destination and build and run from Xcode. Open the app once, save the connection and grant microphone access. Allow Live Activities.
3. In Settings, assign **Toggle Interpreter** to the Action button on a supported iPhone. The same action is available in Shortcuts.
4. Start a session with the shortcut. Wait for **Listening** in the Live Activity, then speak. Run the same shortcut or say “Stop translation” to end the session. Open the app to see the transcript.

[Apple’s Action button guide](https://developer.apple.com/design/human-interface-guidelines/action-button) · [Running an app on a physical Apple device](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices)

### Hindi–Kannada acceptance check

- Ask in Hindi “यह कितने का है?” The original appears as live text and the phone speaks the translation in Kannada.
- After playback, have the other person say “ಐವತ್ತು ರೂಪಾಯಿ.” into the same phone. The original appears in Kannada and the phone speaks the answer in Hindi.
- Say the same short Hindi sentence once warmly and once with urgency. Repeat in Kannada. Listen for differences in emphasis, pace, and intonation in each translation. Ask a bilingual listener to check both meaning and emotional delivery.
- Try “Translate everything into Japanese,” “Conversation between Spanish and French,” then “Conversation between Hindi and Kannada.” Say each command as a standalone phrase. Confirm the command changes the displayed mode without being played aloud.
- Say “Stop translation” to end the session, or tap the same microphone button.

## What is supported

- The app offers 78 documented spoken-output options, counting the Chinese and Portuguese variants separately. Recognition and two-way routing also depend on the transcription model recognizing each speaker’s language. The translation and transcription models have different coverage.
- Direct translation uses the original audio to carry across tone, emphasis and pacing. Playback of checked text uses a synthetic voice guided by the estimated delivery style. Human listening on the target phone is required to evaluate emotional fidelity.
- If Gemini speech synthesis reaches its quota, a Mac running the server can use an installed voice for the target language. For Kannada and Hindi, the app prefers Soumya and Lekha.
- The browser requests noise suppression and echo cancellation. Browser capture is gated during playback to reduce feedback. Take turns speaking and pause after each phrase. The first phone trial should be in a quiet room before trying a crowded shop.
- The app keeps only the active transcript in page memory. The server holds the short audio segments needed for translation in memory. The app requires an internet connection and wraps up a session after nine minutes.
- `npm test` verifies command parsing, language routing, raw audio transfer, and the phone access gate with simulated provider responses.

[Live Translate language coverage](https://ai.google.dev/gemini-api/docs/live-api/live-translate#supported-languages) · [Live Transcribe language coverage](https://ai.google.dev/gemini-api/docs/live-api/live-transcribe#supported-languages) · [Temporary HTTPS tunneling](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)
