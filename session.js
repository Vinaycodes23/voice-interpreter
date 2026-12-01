import { commandFor, createInterpreter, mayRequestTranslation, routeConversation } from './interpreter.js'
import { sendInput } from './provider.js'

const OPEN = 1
const SESSION_LIMIT_MS = 9 * 60_000
const FRAME_BYTES = 3200
const MAX_TURN_FRAMES = 120
const END_SILENCE_FRAMES = 5
const FINAL_WAIT_MS = 1600
const MAX_PENDING_TURNS = 3

function frameLevel(frame) {
  let energy = 0
  for (let offset = 0; offset < frame.length; offset += 2) {
    energy += frame.readInt16LE(offset) ** 2
  }
  return Math.sqrt(energy / (frame.length / 2)) / 32768
}

export function runSession(client, provider, { finalWait = FINAL_WAIT_MS } = {}) {
  const interpreter = createInterpreter()
  const cancellation = new AbortController()
  let live
  let ready = false
  let sequence = 0
  let noiseFloor = 0.001
  let preRoll = []
  let activeTurn
  let pendingRecognition = 0
  let pendingOutput = 0
  let finishing = false
  let clientPlaying = false
  let recognition = Promise.resolve()
  let output = Promise.resolve()
  let previousTurn
  let waitingTurns = []

  function send(message) {
    if (client.readyState === OPEN) client.send(JSON.stringify(message))
  }

  function announceReady() {
    if (ready || cancellation.signal.aborted) return
    ready = true
    send({ type: 'ready' })
  }

  function stop(message) {
    if (cancellation.signal.aborted) return
    send(message)
    close()
  }

  function close() {
    if (cancellation.signal.aborted) return
    clearTimeout(expiry)
    cancellation.abort()
    waitingTurns = []
    if (live) retireSpeech(live)
    client.close()
  }

  function completeWhenDrained() {
    if (!finishing || activeTurn || pendingRecognition) return
    for (const { id } of waitingTurns) {
      send({ type: 'turn-error', id, message: 'The other language was still unknown when you stopped.' })
    }
    waitingTurns = []
    void output.then(() => stop({ type: 'stop' }))
  }

  function retireSpeech(channel) {
    if (live !== channel) return
    live = null
    clearTimeout(channel.setupDeadline)
    channel.turn?.resolveLive?.(false)
    channel.socket.close()
  }

  function openSpeech() {
    const socket = provider.listen()
    const channel = { socket, ready: false }
    live = channel

    function unavailable() {
      if (live !== channel) return
      retireSpeech(channel)
      announceReady()
    }

    channel.setupDeadline = setTimeout(unavailable, 4500)
    socket.on('error', unavailable)
    socket.on('close', unavailable)
    socket.on('message', (raw) => {
      if (live !== channel || cancellation.signal.aborted) return
      let event
      try { event = JSON.parse(raw) } catch { return }
      if (event.setupComplete) {
        clearTimeout(channel.setupDeadline)
        channel.ready = true
        announceReady()
      }
      const turn = channel.turn
      const frame = event.serverContent
      if (turn && frame?.interimInputTranscription) {
        const { text, languageCode } = frame.interimInputTranscription
        if (typeof text === 'string') {
          send({ type: 'partial', text, source: languageCode })
          if (turn === activeTurn && text.trim() && !commandFor(text)) {
            const source = interpreter.detectedSource(text, languageCode)
            prepareVoice(turn, source)
          }
        }
      }
      if (turn && frame?.inputTranscription) {
        const { text, languageCode } = frame.inputTranscription
        const fragment = text?.trim()
        if (fragment) {
          turn.text = turn.text && !fragment.startsWith(turn.text) ? turn.text + ' ' + fragment : fragment
          if (languageCode) turn.languageCode = languageCode
        }
        if (turn.resolveLive) {
          channel.turn = null
          turn.resolveLive(Boolean(turn.text))
        }
      }
      if (event.goAway) unavailable()
    })
  }

  function prepareVoice(turn, source) {
    if (!provider.prepareVoice) return
    const target = interpreter.targetFor(source)
    if (!target || turn.voice?.target === target) return
    turn.voice?.stream.cancel()
    const stream = provider.prepareVoice(target, cancellation.signal)
    turn.voice = { target, stream }
    for (const chunk of turn.chunks) stream.push(chunk)
  }

  function finalizeTurn() {
    const turn = activeTurn
    activeTurn = null
    if (pendingRecognition >= MAX_PENDING_TURNS) {
      turn.voice?.stream.cancel()
      if (live?.turn === turn) retireSpeech(live)
      send({ type: 'notice', message: 'Still processing', hint: 'Pause briefly before the next phrase.' })
      completeWhenDrained()
      return
    }
    turn.voice?.stream.finishInput()
    const chunks = turn.chunks.slice(0, turn.chunks.length - Math.max(0, turn.silence - 2))
    let liveResult = Promise.resolve(false)
    const channel = live?.turn === turn ? live : null
    if (channel) {
      liveResult = new Promise((resolve) => {
        const deadline = setTimeout(() => {
          if (live !== channel) return
          retireSpeech(channel)
          if (!finishing && !cancellation.signal.aborted) openSpeech()
        }, finalWait)
        turn.resolveLive = (complete) => {
          clearTimeout(deadline)
          resolve(complete)
        }
      })
      sendInput(channel.socket, { activityEnd: {} })
    }

    pendingRecognition++
    recognition = recognition.then(async () => {
      const complete = await liveResult
      if (cancellation.signal.aborted) return
      const source = interpreter.detectedSource(turn.text, turn.languageCode)
      const command = turn.text && commandFor(turn.text)
      const sharedScript = /\p{Script=Devanagari}/u.test(turn.text)
      if (!complete || (!command && (!source || sharedScript))) {
        let recovered
        try { recovered = await provider.transcribe(chunks, cancellation.signal) } catch { /* Retain any live transcript. */ }
        if (typeof recovered?.text === 'string' && recovered.text.trim()) {
          turn.text = recovered.text.trim()
          turn.languageCode = recovered.languageCode
        }
      }
      if (cancellation.signal.aborted) return
      send({ type: 'partial', text: '' })
      if (turn.text) {
        let setup
        if (!commandFor(turn.text) && mayRequestTranslation(turn.text) && provider.conversationSetup) {
          try {
            setup = await provider.conversationSetup(turn.text, cancellation.signal)
          } catch { /* Treat unclassified speech as conversation. */ }
        }
        if (!cancellation.signal.aborted) finishTurn(turn.text, turn.languageCode, chunks, setup, turn.voice)
      }
      else {
        turn.voice?.stream.cancel()
        send({ type: 'notice', message: 'Listening', hint: 'That phrase was unclear. Keep speaking when ready.' })
      }
    }).catch(() => {
      turn.voice?.stream.cancel()
      if (!cancellation.signal.aborted) send({ type: 'notice', message: 'Listening', hint: 'Could not process that phrase. Keep speaking when ready.' })
    }).finally(() => {
      pendingRecognition--
      completeWhenDrained()
    })
  }

  const expiry = setTimeout(() => stop({ type: 'stop', message: 'Session ended after 9 minutes.' }), SESSION_LIMIT_MS)
  client.on('close', close)
  client.on('error', close)
  openSpeech()

  client.on('message', (chunk, isBinary) => {
    if (!ready || finishing || cancellation.signal.aborted) return
    if (!isBinary) {
      let control
      try { control = JSON.parse(chunk) } catch { return }
      if (control?.type === 'finish') {
        finishing = true
        if (activeTurn) finalizeTurn()
        completeWhenDrained()
      }
      if (control?.type === 'select' && typeof control.target === 'string') {
        const mode = interpreter.select(control.target)
        if (mode) changeMode(mode)
      }
      if (control?.type === 'select-pair' && typeof control.target === 'string') {
        const mode = interpreter.selectPair(control.home, control.target)
        if (mode) changeMode(mode)
      }
      if (control?.type === 'playback' && typeof control.active === 'boolean') {
        clientPlaying = control.active
        if (clientPlaying) {
          preRoll = []
          if (activeTurn) finalizeTurn()
        }
      }
      return
    }
    if (clientPlaying || chunk.length !== FRAME_BYTES) return
    if (live?.socket.bufferedAmount > 64_000) retireSpeech(live)

    const level = frameLevel(chunk)
    const voiced = level > Math.max(0.004, noiseFloor * 3)
    if (!activeTurn && !voiced) {
      noiseFloor = noiseFloor * 0.95 + level * 0.05
      preRoll.push(chunk)
      if (preRoll.length > 3) preRoll.shift()
      if (live?.ready && !live.turn) sendInput(live.socket, chunk)
      return
    }
    if (!activeTurn) {
      activeTurn = { chunks: preRoll, silence: 0, text: '' }
      preRoll = []
      prepareVoice(activeTurn, interpreter.expectedSource())
      if (live?.ready && !live.turn && live.socket.readyState === OPEN) {
        live.turn = activeTurn
        sendInput(live.socket, { activityStart: {} })
        for (const frame of activeTurn.chunks) sendInput(live.socket, frame)
      }
    }
    activeTurn.chunks.push(chunk)
    activeTurn.voice?.stream.push(chunk)
    if (live?.turn === activeTurn) sendInput(live.socket, chunk)
    activeTurn.silence = voiced ? 0 : activeTurn.silence + 1
    if (activeTurn.silence >= END_SILENCE_FRAMES || activeTurn.chunks.length >= MAX_TURN_FRAMES) finalizeTurn()
  })

  function finishTurn(text, language, chunks, setup, voice) {
    const action = interpreter.accept(text, language, setup)
    if (!action.target || action.type !== 'turn' || voice?.target !== action.target) {
      voice?.stream.cancel()
      voice = null
    }
    if (action.type === 'stop') {
      stop(action)
      return
    }
    if (action.type === 'mode') {
      changeMode(action)
      return
    }
    if (action.type === 'unsupported-command') {
      send({ type: 'notice', message: 'Language command unavailable', hint: 'Pick a target language from the menu or keep speaking.' })
      return
    }

    if (action.pair) changeMode(action.pair)
    const id = ++sequence
    send({ type: 'turn', id, text, source: action.source, target: action.target })
    if (action.type === 'waiting-for-language') {
      if (waitingTurns.length < MAX_PENDING_TURNS - 1) waitingTurns.push({ id, text, chunks, source: action.source })
      else send({ type: 'turn-error', id, message: 'Let the other person speak before saying another phrase.' })
      send({ type: 'notice', message: 'Let the other person speak', hint: 'Ask them to say a few words, or tell the app their language.' })
      return
    }
    if (!action.target) {
      if (action.type === 'unknown-source') {
        send({ type: 'turn-error', id, message: 'Could not identify the spoken language. Try a slightly longer phrase.' })
      }
      if (action.type === 'needs-reply-language') {
        send({ type: 'turn-error', id, message: 'Speak in your language first so replies can be translated back to you.' })
      }
      return
    }
    enqueueTranslation({ id, text, chunks, source: action.source }, action.target, voice)
  }

  function changeMode(mode) {
    previousTurn = undefined
    send(mode)
    const held = waitingTurns
    waitingTurns = []
    for (const turn of held) {
      const target = bufferedTarget(turn, mode)
      if (target) {
        send({ type: 'route', id: turn.id, source: turn.source, target })
        enqueueTranslation(turn, target)
      } else {
        send({ type: 'turn-error', id: turn.id, message: 'Say this phrase again once both languages are known.' })
      }
    }
  }

  function bufferedTarget(turn, mode) {
    if (!mode.target) return null
    if (mode.mode === 'one-way') return turn.source === mode.target ? null : mode.target
    if (mode.home) return routeConversation(turn.source, mode.home, mode.target)
    return interpreter.accept(turn.text, turn.source).target
  }

  function enqueueTranslation({ id, text, chunks, source }, target, voice) {
    if (pendingOutput >= MAX_PENDING_TURNS) {
      voice?.stream.cancel()
      send({ type: 'turn-error', id, message: 'Wait for the translation before starting another turn.' })
      return
    }

    const context = previousTurn
    previousTurn = { language: source, text: text.slice(0, 360) }
    pendingOutput++
    output = output.then(async () => {
      if (cancellation.signal.aborted) return
      let textSent = false
      try {
        const result = await provider.interpretTurn(chunks, target, cancellation.signal, {
          text, source, preparedVoice: voice?.stream, context,
          onTranslation(text) {
            textSent = true
            send({ type: 'translation', id, text })
          },
        })
        if (result.text && !textSent) send({ type: 'translation', id, text: result.text })
        send({ type: 'audio', id, audio: result.audio, sampleRate: 24000, voiceMode: result.voiceMode })
      } catch {
        if (!cancellation.signal.aborted) send({ type: 'turn-error', id, message: textSent ? 'Voice unavailable for this phrase.' : 'Could not finish this translation. Say it again.' })
      }
    }).finally(() => { pendingOutput-- })
  }
}
