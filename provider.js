import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { languageCode, languageNames } from './public/languages.js'

const SOCKET_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
const AUDIO_TYPE = 'audio/pcm;rate=16000'
const MAX_TRANSLATED_BYTES = 3_000_000
const FRAME_BYTES = 3200
const INPUT_TAIL_FRAMES = 20
const OUTPUT_BYTES_PER_SECOND = 48_000
const OUTPUT_SILENCE_BYTES = OUTPUT_BYTES_PER_SECOND * 1.25
const VOICE_REVIEW_WAIT_MS = 2800
const TRANSCRIBE_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent'
const BACKUP_TRANSLATION_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent'
const TTS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions'
const BACKUP_TTS_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-tts-preview:generateContent'
const deliveries = ['neutral', 'casual', 'warm', 'urgent', 'excited', 'sad', 'annoyed', 'tentative']
const colloquialContext = {
  hi: 'In casual Hindi, सीन can refer to what is happening or the plan. Distinguish that usage from someone’s name using context.',
  kn: 'Check whether the phrase begins with a casual address such as ಗುರು (bro) or a date. Do not insert Thursday unless the context clearly states a weekday. ಸಕ್ಕತ್ can mean excellent or awesome.',
}

function pcmInput(chunk) {
  return { audio: { data: chunk.toString('base64'), mimeType: AUDIO_TYPE } }
}

function hasSpeech(pcm) {
  let energy = 0
  for (let offset = 0; offset < pcm.length; offset += 2) energy += pcm.readInt16LE(offset) ** 2
  return energy > (pcm.length / 2) * 55 ** 2
}

function asWave(chunks) {
  const pcm = Buffer.concat(chunks)
  const header = Buffer.alloc(44)
  header.write('RIFF')
  header.writeUInt32LE(pcm.length + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(16000, 24)
  header.writeUInt32LE(32000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm]).toString('base64')
}

function normalizedSpeech(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '')
}

function repeatsHindiInKannada(source, translation) {
  function words(text, pattern, offset) {
    return (text.match(pattern) || []).map((word) => [...word].map((letter) =>
      String.fromCodePoint(letter.codePointAt(0) - offset)).join('')
      .replace(/[़्ँं]/g, ''))
  }
  const hindi = words(source, /[\u0904-\u0963]+/gu, 0)
  const kannada = words(translation, /[\u0c84-\u0ce3]+/gu, 0x380)
  if (hindi.length < 2 || kannada.length < 2) return false
  const hindiWords = new Set(hindi)
  const matches = kannada.filter((word) => hindiWords.has(word)).length
  return matches >= 2 && matches / Math.max(hindi.length, kannada.length) >= 0.75
}

function isKannadaTranslation(source, translation) {
  return Boolean(translation && /\p{Script=Kannada}/u.test(translation) &&
    !/\p{Script=Devanagari}/u.test(translation) && !repeatsHindiInKannada(source, translation))
}

async function waitForVoice(voice, milliseconds) {
  let timer
  try {
    return await Promise.race([
      voice.result,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), milliseconds) }),
    ])
  } finally { clearTimeout(timer) }
}

function pcmFromWave(encoded) {
  const wav = Buffer.isBuffer(encoded) ? encoded : Buffer.from(encoded, 'base64')
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Invalid speech audio')
  let validFormat = false
  for (let offset = 12; offset + 8 <= wav.length;) {
    const type = wav.toString('ascii', offset, offset + 4)
    const size = wav.readUInt32LE(offset + 4)
    const start = offset + 8
    if (start + size > wav.length) break
    if (type === 'fmt ' && size >= 16) {
      validFormat = wav.readUInt16LE(start) === 1 && wav.readUInt16LE(start + 2) === 1 &&
        wav.readUInt32LE(start + 4) === 24000 && wav.readUInt16LE(start + 14) === 16
    }
    if (type === 'data' && validFormat && size > 0 && size % 2 === 0) {
      return wav.subarray(start, start + size).toString('base64')
    }
    offset = start + size + size % 2
  }
  throw new Error('Unsupported speech audio format')
}

async function speakOnMac(text, style, voice, signal) {
  const directory = await mkdtemp(join(tmpdir(), 'interpreter-speech-'))
  const path = join(directory, 'speech.wav')
  const rate = style === 'urgent' ? 195 : style === 'sad' || style === 'tentative' ? 155 : 175
  try {
    await new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/say', ['-v', voice, '-r', String(rate), '--file-format=WAVE',
        '--data-format=LEI16@24000', '-o', path, '-f', '-'], {
        stdio: ['pipe', 'ignore', 'ignore'],
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      })
      child.on('error', reject)
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error('Local speech unavailable')))
      child.stdin.on('error', reject)
      child.stdin.end(text)
    })
    return pcmFromWave(await readFile(path))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export function createProvider(apiKey, connect = (url) => new WebSocket(url, { handshakeTimeout: 8000, maxPayload: 1_000_000 })) {
  let macVoices

  function availableMacVoice(target) {
    const preferred = { hi: 'Lekha', kn: 'Soumya', en: 'Samantha', es: 'Paulina' }[target]
    if (preferred) return Promise.resolve(preferred)
    macVoices ??= new Promise((resolve) => {
      execFile('/usr/bin/say', ['-v', '?'], { timeout: 3500 }, (error, stdout) => {
        const voices = new Map()
        if (!error) for (const line of stdout.split('\n')) {
          const entry = line.match(/^(.+?)\s+([a-z]{2,3}_[A-Z]{2})\s+#/u)
          if (!entry) continue
          const code = languageCode(entry[2].replace('_', '-'))
          if (code && !voices.has(code)) voices.set(code, entry[1])
        }
        resolve(voices)
      })
    })
    return macVoices.then((voices) => voices.get(target))
  }

  function open(setup) {
    const url = new URL(SOCKET_URL)
    url.searchParams.set('key', apiKey)
    const socket = connect(url)
    socket.once('open', () => socket.send(JSON.stringify({ setup })))
    return socket
  }

  async function contextualAudio(chunks, instruction, properties, signal, transcript, endpoint = TRANSCRIBE_URL) {
    const parts = []
    if (chunks.length) parts.push({ inlineData: { mimeType: 'audio/wav', data: asWave(chunks) } })
    if (transcript) parts.push({ text: 'Uncorrected transcript: ' + transcript })
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: instruction }] },
        contents: [{ parts }],
        generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' }, responseMimeType: 'application/json', responseSchema: {
          type: 'OBJECT', properties, required: Object.keys(properties),
        } },
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8500)]),
    })
    if (!response.ok) return null
    const data = await response.json()
    return JSON.parse(data.candidates?.[0]?.content?.parts?.find((part) => !part.thought && part.text)?.text || 'null')
  }

  async function speakExact(text, style, target, signal) {
    const response = await fetch(TTS_URL, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-3.8-flash-lite-tts',
        input: [{ type: 'user_input', content: [{ type: 'text', text, annotations: [
          { type: 'speech_metadata', style: `${deliveries.includes(style) ? style : 'natural'} conversational speech in ${languageNames[target]}` },
        ] }] }],
        response_format: { type: 'audio' },
        generation_config: { speech_config: [{ voice: 'Kore' }] },
        store: false,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(14000)]),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 429 && process.platform === 'darwin') {
        const voice = await availableMacVoice(target)
        if (voice) return speakOnMac(text, style, voice, signal).catch(() => speakWithBackup())
      }
      if (response.status === 429 || response.status >= 500) return speakWithBackup()
      throw new Error('Could not synthesize checked translation')
    }
    const data = await response.json()
    const audio = data.steps?.flatMap((step) => step.content || []).find((entry) => entry.type === 'audio')
    if (typeof audio?.data !== 'string') throw new Error('No synthesized translation')
    return pcmFromWave(audio.data)

    async function speakWithBackup() {
      const fallback = await fetch(BACKUP_TTS_URL, {
        method: 'POST',
        headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: `Read the text exactly as written in ${languageNames[target]} with ${deliveries.includes(style) ? style : 'natural'} delivery. Say only the text between the quotation marks: "${text}"` }] }],
          generationConfig: { responseModalities: ['AUDIO'], speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          } },
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      })
      if (!fallback.ok) {
        await fallback.body?.cancel()
        throw new Error('Could not synthesize checked translation')
      }
      const payload = await fallback.json()
      const audio = payload.candidates?.[0]?.content?.parts?.find((part) => part.inlineData)?.inlineData
      if (audio?.mimeType?.startsWith('audio/L16') && audio.data) return audio.data
      if (audio?.mimeType === 'audio/wav' && audio.data) return pcmFromWave(audio.data)
      throw new Error('No synthesized translation')
    }
  }

  const provider = {
    listen() {
      return open({
        model: 'models/gemini-3.5-transcribe-live',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: { languageCodes: [] },
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      })
    },
    async transcribe(chunks, signal) {
      const instruction = 'Transcribe only intelligible speech in this recording. Detect the dominant spoken language independently on every clip, without assuming a language from the script or from borrowed words. Marathi, Hindi, Nepali and Konkani can share Devanagari. Distinguish them using the words, endings, and audio. Preserve slang, informal grammar, English loanwords and code-switching as spoken. Use the speaker’s normal script. Return the dominant BCP-47 language tag or und if uncertain. If there is no understandable speech, return empty text. Do not translate, respond or invent speech.'
      const schema = { text: { type: 'STRING' }, languageCode: { type: 'STRING' } }
      const recognized = await contextualAudio(chunks, instruction, schema, signal, undefined, BACKUP_TRANSLATION_URL).catch(() => null)
      if (signal.aborted || (recognized && (!recognized.text || languageCode(recognized.languageCode)))) return recognized
      return await contextualAudio(chunks, instruction, schema, signal).catch(() => null) || recognized
    },
    async conversationSetup(text, signal) {
      const result = await contextualAudio([], 'Classify this utterance for a voice interpreter. Set setup to true only when the speaker directly asks to start talking to someone or translating in a specific language, or explicitly chooses two languages. When the speaker corrects or repeats a request, use the final completed request to determine the target. Set source only when the speaker explicitly names both languages and their roles are unambiguous. Otherwise, leave source empty. Ordinary questions, quoted phrases, and talk about languages are not setup requests. Use BCP-47 language codes. Return empty language codes for a non-request. Do not answer the utterance.',
        { setup: { type: 'BOOLEAN' }, source: { type: 'STRING' }, target: { type: 'STRING' } },
        AbortSignal.any([signal, AbortSignal.timeout(2500)]), text, BACKUP_TRANSLATION_URL)
      const home = languageCode(result?.source)
      const target = languageCode(result?.target)
      if (result?.setup === true && target && home !== target) {
        return { mode: 'conversation', home, target, explicitPair: Boolean(home) }
      }
      return null
    },
    async interpretTurn(chunks, target, signal, { text, source, preparedVoice, context, onTranslation }) {
      const destination = languageNames[target]
      const origin = languageNames[source] || 'the detected language'
      const instruction = `Translate the current speech from ${origin} into natural everyday ${destination}, in its standard script. Translate every clause by meaning, including slang, code-switching, names and informal address. Keep questions as questions. Do not transliterate the source words, answer the speaker or insert extra details. The optional previous utterance can clarify an omitted noun or a short follow-up, but never translate the previous utterance itself. In Kannada, ನಿಂದೇ or ನಿನ್ನದೇ may stand for “yours?” in a casual exchange. Do not add “everything” or invent possession. ${colloquialContext[source] || ''} The current transcript may be phonetic. Return empty text if nothing intelligible was said. For style choose from ${deliveries.join(', ')}.`
      const schema = { text: { type: 'STRING' }, style: { type: 'STRING', enum: deliveries } }
      const transcript = JSON.stringify({ current: text, previous: context })
      const contextual = contextualAudio([], instruction, schema, signal, transcript, BACKUP_TRANSLATION_URL)
        .catch(() => null)
        .then((result) => typeof result?.text === 'string' || signal.aborted
          ? result : contextualAudio(chunks, instruction, schema, signal))
      const voice = preparedVoice || provider.prepareVoice(target, signal)
      if (!preparedVoice) {
        for (const chunk of chunks) voice.push(chunk)
        voice.finishInput()
      }
      let checked
      let direct
      try {
        checked = await contextual
        direct = await waitForVoice(voice, VOICE_REVIEW_WAIT_MS)
      } finally {
        voice.cancel()
      }
      let translation = checked?.text?.trim()
      if (!translation || !normalizedSpeech(translation)) throw new Error('No checked translation')
      if (target !== 'kn' && direct?.text && normalizedSpeech(direct.text) === normalizedSpeech(translation)) {
        return { ...direct, voiceMode: 'source' }
      }
      const originalVoice = direct?.language === target && direct.text &&
        (target !== 'kn' || isKannadaTranslation(text, direct.text)) ? direct.text : ''
      if (target === 'kn' || originalVoice) {
        const guard = target === 'kn'
          ? 'Use Kannada vocabulary, case endings, function words, and verbs. Hindi written phonetically in Kannada letters is invalid.'
          : 'Use the destination language’s grammar and vocabulary. Source words spelled in a different alphabet are invalid.'
        const instruction = `Review the translations against the current source. Use the optional previous utterance only to understand a short reply or omitted noun. Keep elliptical replies brief and preserve questions. Return a complete natural ${destination} translation. ${guard} Set useOriginalVoice to true only if that alternative is natural ${destination}, translates the whole source faithfully, and adds nothing. If so, return originalVoice unchanged under text. Otherwise return a corrected ${destination} translation. Preserve numbers, names and informal register. For a number-only phrase, spell the number out.`
        const schema = { text: { type: 'STRING' }, useOriginalVoice: { type: 'BOOLEAN' } }
        const content = JSON.stringify({ source: text, previous: context, candidate: translation, originalVoice })
        let review = await contextualAudio([], instruction, schema, signal, content, BACKUP_TRANSLATION_URL).catch(() => null)
        if (!review && !signal.aborted) review = await contextualAudio([], instruction, schema, signal, content)
        const reviewed = review?.text?.trim()
        if (target === 'kn' && !isKannadaTranslation(text, reviewed)) {
          throw new Error('Could not verify a Kannada translation')
        }
        if (originalVoice && reviewed && review?.useOriginalVoice === true &&
            normalizedSpeech(originalVoice) === normalizedSpeech(reviewed)) return { ...direct, voiceMode: 'source' }
        if (reviewed) translation = reviewed
      }
      onTranslation?.(translation)
      return { text: translation, audio: await speakExact(translation, checked.style, target, signal), voiceMode: 'synthetic' }
    },
    prepareVoice(target, signal) {
      const cancellation = new AbortController()
      const sharedSignal = AbortSignal.any([signal, cancellation.signal])
      let submit = () => {}
      let finishInput = () => {}
      const result = new Promise((resolve, reject) => {
        if (sharedSignal.aborted) { resolve(null); return }
        const socket = open({
          model: 'models/gemini-3.5-live-translate-preview',
          systemInstruction: { parts: [{ text: `Detect the actual spoken language and translate the speaker’s words only. Use natural ${languageNames[target]} vocabulary and grammar. Preserve every phrase, question, name, and number, and the speaker’s emotional delivery.` }] },
          outputAudioTranscription: {},
          generationConfig: {
            responseModalities: ['AUDIO'],
            translationConfig: { targetLanguageCode: target, echoTargetLanguage: false },
          },
        })
        let text = ''
        let language
        let providerReady = false
        let ended = false
        const pending = []
        let audioSize = 0
        let spokenStart
        let spokenEnd = 0
        const audio = []
        let settled = false
        const timeout = setTimeout(() => finish(new Error('Speech translation timed out')), 28000)
        const abort = () => finish(sharedSignal.reason)
        sharedSignal.addEventListener('abort', abort, { once: true })

        function flush() {
          if (!providerReady || settled || !ended) return
          const silence = JSON.stringify({ realtimeInput: pcmInput(Buffer.alloc(FRAME_BYTES)) })
          for (let index = 0; index < INPUT_TAIL_FRAMES; index++) socket.send(silence)
          socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
        }
        submit = (chunk) => {
          if (ended || settled) return
          if (providerReady) sendInput(socket, chunk)
          else pending.push(chunk)
        }
        finishInput = () => {
          if (ended) return
          ended = true
          flush()
        }

        function finish(error) {
          if (settled) return
          settled = true
          clearTimeout(timeout)
          sharedSignal.removeEventListener('abort', abort)
          socket.close()
          if (error) reject(error)
          else if (spokenEnd) {
            const start = Math.max(0, spokenStart - OUTPUT_BYTES_PER_SECOND / 8)
            const end = Math.min(audioSize, spokenEnd + OUTPUT_BYTES_PER_SECOND / 8)
            const clip = Buffer.concat(audio, end).subarray(start)
            resolve({ text: text.trim(), audio: clip.toString('base64'), ...(language && { language }) })
          }
          else reject(new Error('No translated audio returned'))
        }

        socket.on('error', () => finish(new Error('Speech translation connection failed')))
        socket.on('close', (code) => {
          finish(code === 1000 && spokenEnd ? undefined : new Error('Speech translation connection closed'))
        })
        socket.on('message', (frame) => {
          if (settled) return
          try {
            const event = JSON.parse(frame)
            if (event.setupComplete) {
              providerReady = true
              for (const chunk of pending.splice(0)) sendInput(socket, chunk)
              flush()
              return
            }
            const content = event.serverContent
            if (!content) return
            text += content.outputTranscription?.text || ''
            language = languageCode(content.outputTranscription?.languageCode) || language
            for (const part of content.modelTurn?.parts || []) {
              const data = part.inlineData?.data
              if (!data || !part.inlineData.mimeType?.startsWith('audio/pcm')) continue
              const pcm = Buffer.from(data, 'base64')
              if (!pcm.length || pcm.length % 2 !== 0) continue
              audioSize += pcm.length
              if (audioSize > MAX_TRANSLATED_BYTES) throw new Error('Translated audio too long')
              audio.push(pcm)
              if (hasSpeech(pcm)) {
                spokenStart ??= audioSize - pcm.length
                spokenEnd = audioSize
              }
            }
            if (ended && (content.turnComplete || (spokenEnd && audioSize - spokenEnd >= OUTPUT_SILENCE_BYTES))) finish()
          } catch (error) {
            finish(error)
          }
        })
      })
      return { push: submit, finishInput, result: result.catch(() => null), cancel: () => cancellation.abort() }
    },
    async interpret(chunks, target, signal) {
      const voice = provider.prepareVoice(target, signal)
      for (const chunk of chunks) voice.push(chunk)
      voice.finishInput()
      const result = await voice.result
      if (!result) throw new Error('No translated audio returned')
      return result
    },
  }
  return provider
}

export function sendInput(socket, input) {
  socket.send(JSON.stringify({ realtimeInput: Buffer.isBuffer(input) ? pcmInput(input) : input }))
}
