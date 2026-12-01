import { languageNames as names } from './languages.js'
import { demoTurns } from './demo.js'

const $ = (id) => document.getElementById(id)
const mic = $('mic')
const list = $('turns')
const transcript = $('transcript')
const modeSelect = $('mode')
const copy = $('copy')
const defaultHint = 'Take turns speaking in your own languages.'
const transcriptKey = 'interpreter-transcript'
const SPEAKER_TAIL_MS = 650
let current = null
let selection = { mode: 'conversation', home: null, target: null }
let preferredTarget = null
let demoOnly = false
let demoAudio

modeSelect.replaceChildren(new Option('Automatic', ''), ...Object.entries(names).sort((left, right) => left[1].localeCompare(right[1]))
  .map(([code, name]) => new Option(name, code)))

function setStatus(status, hint = defaultHint) {
  $('status').textContent = status
  $('hint').textContent = hint
}

function setMode(mode, home = null, target = null) {
  selection = { mode, home, target }
  $('reply').textContent = !target ? 'Learns both languages as you speak.'
    : mode === 'one-way' ? `One-way translation into ${names[target]}`
    : home ? `${names[home]} ↔ ${names[target]}` : `Other person speaks ${names[target]}.`
}

function showPartial(text, source) {
  const partial = $('partial')
  partial.textContent = text
  partial.lang = source || ''
  partial.hidden = !text
  $('empty').hidden = Boolean(text || list.children.length)
  if (text) transcript.scrollTop = transcript.scrollHeight
}

function addTurn(session, { id, text, source, target }, persist = true) {
  const item = document.createElement('li')
  item.className = 'turn'
  const label = document.createElement('small')
  const original = document.createElement('p')
  original.className = 'original'
  original.textContent = text
  item.append(label, original)
  list.append(item)
  session.turns.set(id, { item, label, original })
  setRoute(session, { id, source, target }, false)
  if (list.children.length > 100) list.firstElementChild.remove()
  if (session.turns.size > 100) session.turns.delete(session.turns.keys().next().value)
  $('empty').hidden = true
  copy.disabled = false
  if (persist) saveTranscript()
  transcript.scrollTop = transcript.scrollHeight
}

function setRoute(session, { id, source, target }, persist = true) {
  const turn = session.turns.get(id)
  if (!turn) return
  turn.item.dataset.source = source || ''
  turn.item.dataset.target = target || ''
  turn.original.lang = source || ''
  turn.label.textContent = target ? `${names[source] || 'Detected speech'} → ${names[target]}` : names[source] || 'Detected speech'
  turn.target = target
  if (persist) saveTranscript()
}

function addDetail(session, id, text, type, persist = true) {
  const turn = session.turns.get(id)
  if (!turn) return
  const detail = document.createElement('p')
  detail.className = type
  detail.textContent = text
  if (type === 'translation') detail.lang = turn.target
  turn.item.append(detail)
  if (type === 'translation' && persist) saveTranscript()
  if (turn.item === list.lastElementChild) transcript.scrollTop = transcript.scrollHeight
}

function readTranscript() {
  return [...list.children].map((item) => ({
    text: item.querySelector('.original').textContent,
    source: item.dataset.source,
    target: item.dataset.target,
    translation: item.querySelector('.translation')?.textContent,
  }))
}

function saveTranscript() {
  try { sessionStorage.setItem(transcriptKey, JSON.stringify(readTranscript())) } catch { /* Keep the visible transcript. */ }
}

function restoreTranscript() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(transcriptKey))
    if (!Array.isArray(saved)) return
    const restored = { turns: new Map() }
    saved.slice(-100).forEach((turn, id) => {
      if (typeof turn?.text !== 'string') return
      addTurn(restored, { ...turn, id }, false)
      if (typeof turn.translation === 'string') addDetail(restored, id, turn.translation, 'translation', false)
    })
  } catch { /* An unavailable transcript does not prevent recording. */ }
}

function stop(session, status = 'Tap to start', hint = defaultHint) {
  if (current !== session) return
  current = null
  clearTimeout(session.timeout)
  clearTimeout(session.flushTimeout)
  session.stream?.getTracks().forEach((track) => track.stop())
  session.node?.disconnect()
  session.input?.disconnect()
  session.socket?.close()
  session.context?.close().catch(() => {})
  session.releaseWakeLock?.()
  mic.removeAttribute('data-active')
  mic.setAttribute('aria-label', 'Start listening')
  $('live').hidden = true
  showPartial('')
  setStatus(status, hint)
}

function finish(session) {
  if (session.finishing) return
  if (!session.ready || session.socket.readyState !== WebSocket.OPEN) {
    stop(session)
    return
  }
  session.finishing = true
  setStatus('Finishing', 'The last phrase will play when it’s ready.')
  function finishInput() {
    if (current !== session || session.inputFinished) return
    session.inputFinished = true
    clearTimeout(session.flushTimeout)
    session.stream.getTracks().forEach((track) => track.stop())
    if (session.socket.readyState === WebSocket.OPEN) session.socket.send(JSON.stringify({ type: 'finish' }))
  }
  session.finishInput = finishInput
  session.flushTimeout = setTimeout(finishInput, 500)
  session.node.port.postMessage({ flush: true })
  session.timeout = setTimeout(() => stop(session, 'Session ended', 'The last translation took too long.'), 95000)
}

function listeningStatus() {
  setStatus('Listening', selection.target ? defaultHint : 'Say a few words each so the app can hear both languages.')
}

function enqueuePlayback(session, message) {
  if (session.played.has(message.id)) return
  session.played.add(message.id)
  session.playCount++
  if (session.playCount === 1) {
    session.captureOpen = false
    if (session.socket.readyState === WebSocket.OPEN) {
      session.socket.send(JSON.stringify({ type: 'playback', active: true }))
    }
    session.stream.getAudioTracks().forEach((track) => { track.enabled = false })
    session.node.port.postMessage({ muted: true })
  }
  setStatus('Speaking translation', 'Continue when the audio finishes.')
  session.playback = session.playback.then(async () => {
    if (current !== session) return
    try {
      const bytes = Uint8Array.from(atob(message.audio), (byte) => byte.charCodeAt(0))
      const pcm = new DataView(bytes.buffer)
      const audio = session.context.createBuffer(1, pcm.byteLength / 2, message.sampleRate)
      const samples = audio.getChannelData(0)
      for (let index = 0; index < samples.length; index++) samples[index] = pcm.getInt16(index * 2, true) / 32768
      if (current !== session) return
      if (session.context.state !== 'running') throw new Error('Audio context interrupted')
      const player = session.context.createBufferSource()
      player.buffer = audio
      player.connect(session.context.destination)
      await new Promise((resolve) => {
        player.onended = resolve
        player.start()
      })
      player.disconnect()
      await new Promise((resolve) => setTimeout(resolve, SPEAKER_TAIL_MS))
    } catch {
      if (current === session) addDetail(session, message.id, 'Audio could not play. Restart the mic to try again.', 'turn-error')
    } finally {
      session.playCount--
      if (current === session && session.playCount === 0 && !session.finishing) {
        session.node.port.postMessage({ muted: false })
      }
    }
  })
}

function handleMessage(session, event) {
  if (current !== session) return
  const message = JSON.parse(event.data)
  switch (message.type) {
    case 'ready':
      clearTimeout(session.timeout)
      session.ready = true
      if (preferredTarget) {
        session.socket.send(JSON.stringify({ type: 'select-pair', home: null, target: preferredTarget }))
      }
      $('live').hidden = false
      listeningStatus()
      break
    case 'partial':
      showPartial(message.text, message.source)
      break
    case 'turn':
      if (selection.mode === 'conversation' && message.source && message.target === selection.target &&
          message.source !== selection.home) setMode(selection.mode, message.source, selection.target)
      addTurn(session, message)
      if (message.target && !session.finishing && !session.playCount) setStatus('Translating', '')
      break
    case 'route':
      setRoute(session, message)
      break
    case 'translation':
      addDetail(session, message.id, message.text, 'translation')
      break
    case 'audio':
      enqueuePlayback(session, message)
      break
    case 'turn-error':
      addDetail(session, message.id, message.message, 'turn-error')
      if (!session.finishing && !session.playCount) listeningStatus()
      break
    case 'mode':
      setMode(message.mode, message.home, message.target)
      if (!session.finishing && !session.playCount) {
        listeningStatus()
      }
      break
    case 'notice':
      setStatus(message.message, message.hint)
      break
    case 'stop':
      session.serverDone = true
      clearTimeout(session.timeout)
      void session.playback.then(() => stop(session, message.message || 'Session ended'))
      break
    case 'error':
      stop(session, 'Interpreter disconnected', message.message)
      break
  }
}

async function start() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioContext) {
    setStatus('Microphone unavailable', 'Open the interpreter over HTTPS in a browser with microphone support.')
    return
  }

  setMode('conversation', null, preferredTarget)
  const session = { turns: new Map(), playback: Promise.resolve(), playCount: 0, played: new Set(), captureOpen: true }
  current = session
  mic.setAttribute('data-active', '')
  mic.setAttribute('aria-label', 'Stop listening')
  setStatus('Connecting', 'Checking the interpreter service.')
  try {
    // Resume on the button tap so translated speech can play without another tap.
    const context = new AudioContext()
    session.context = context
    const resume = context.resume()
    resume.catch(() => {})
    const response = await fetch('/api/status', { signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw new Error('Service status unavailable')
    const { configured } = await response.json()
    if (current !== session) return
    if (!configured) {
      stop(session, 'Interpreter needs setup', 'Set GEMINI_API_KEY on the server to enable voice translation.')
      return
    }

    setStatus('Connecting', 'Allow microphone access when prompted.')
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, noiseSuppression: true, echoCancellation: true, autoGainControl: true },
    })
    if (current !== session) {
      stream.getTracks().forEach((track) => track.stop())
      return
    }
    session.stream = stream
    session.timeout = setTimeout(() => stop(session, 'Could not connect', 'Tap to try again.'), 12000)
    await Promise.all([resume, context.audioWorklet.addModule('/capture.js')])
    if (current !== session) return

    session.input = context.createMediaStreamSource(stream)
    session.node = new AudioWorkletNode(context, 'capture', {
      channelCount: 1, channelCountMode: 'explicit',
    })
    // Keep the capture graph running without playing the input.
    session.node.connect(context.destination)
    session.input.connect(session.node)
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => stop(session, 'Microphone disconnected', 'Tap to reconnect.'))
    }

    const url = new URL('/api/listen', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(url)
    session.socket = socket
    session.node.port.onmessage = ({ data }) => {
      if (data.flushed) {
        session.finishInput?.()
        return
      }
      if (data.captureResumed) {
        if (current !== session || session.finishing || session.playCount || socket.readyState !== WebSocket.OPEN) return
        socket.send(JSON.stringify({ type: 'playback', active: false }))
        session.stream.getAudioTracks().forEach((track) => { track.enabled = true })
        session.captureOpen = true
        listeningStatus()
        return
      }
      if (!session.ready || !session.captureOpen || session.inputFinished || socket.readyState !== WebSocket.OPEN) return
      if (socket.bufferedAmount > 64000) {
        stop(session, 'Audio connection is too slow', 'Tap to reconnect.')
        return
      }
      socket.send(data)
    }
    socket.addEventListener('message', (event) => handleMessage(session, event))
    socket.addEventListener('close', () => {
      if (!session.serverDone) stop(session, 'Interpreter disconnected', 'Tap to reconnect.')
    })
    socket.addEventListener('error', () => stop(session, 'Interpreter disconnected', 'Tap to reconnect.'))
    navigator.wakeLock?.request('screen').then((lock) => {
      if (current !== session) return lock.release()
      session.releaseWakeLock = () => lock.release().catch(() => {})
    }).catch(() => {})

    showPartial('')
  } catch (error) {
    if (['NotAllowedError', 'NotFoundError', 'NotReadableError'].includes(error.name)) {
      stop(session, 'Microphone unavailable', 'Check microphone access and tap to try again.')
    } else {
      stop(session, 'Could not start the interpreter', 'Check your connection and tap to try again.')
    }
  }
}

function finishDemo(status) {
  if (!demoAudio) return
  demoAudio.pause()
  demoAudio = undefined
  mic.removeAttribute('data-active')
  mic.setAttribute('aria-label', 'Play recorded demo')
  setStatus(status, 'Recorded conversation. No microphone or API key needed.')
}

function playDemo() {
  list.replaceChildren()
  copy.disabled = true
  showPartial('')
  setMode('conversation', null, 'kn')
  const audio = new Audio('/demo-conversation.mp3')
  demoAudio = audio
  mic.setAttribute('data-active', '')
  mic.setAttribute('aria-label', 'Stop recorded demo')
  const session = { turns: new Map() }
  let shown = 0
  let translated = 0
  const showProgress = () => {
    if (demoAudio !== audio) return
    while (shown < demoTurns.length && audio.currentTime >= demoTurns[shown].start) {
      const turn = demoTurns[shown++]
      if (turn.target === 'kn') setMode('conversation', turn.source, 'kn')
      addTurn(session, { id: shown, ...turn }, false)
      setStatus(`Recorded ${names[turn.source]} speech`, 'The conversation language stays on Kannada.')
    }
    while (translated < shown && audio.currentTime >= demoTurns[translated].output) {
      const turn = demoTurns[translated++]
      addDetail(session, translated, turn.translation, 'translation', false)
      setStatus(`Recorded ${names[turn.target]} playback`, 'Captured from the live interpreter during testing.')
    }
  }
  audio.addEventListener('timeupdate', showProgress)
  audio.addEventListener('ended', () => {
    if (demoAudio !== audio) return
    showProgress()
    finishDemo('Replay the demo')
  }, { once: true })
  audio.addEventListener('error', () => {
    if (demoAudio === audio) finishDemo('Demo audio unavailable')
  }, { once: true })
  setStatus('Loading recorded demo', 'No microphone or API key needed.')
  audio.play().catch(() => {
    if (demoAudio === audio) finishDemo('Tap to retry the demo')
  })
}

mic.addEventListener('click', () => {
  if (demoOnly) {
    if (demoAudio) finishDemo('Replay the demo')
    else playDemo()
  } else if (current) finish(current)
  else void start()
})
modeSelect.addEventListener('change', () => {
  const target = modeSelect.value || null
  preferredTarget = target
  const home = target && target !== selection.home ? selection.home : null
  setMode('conversation', home, target)
  if (current?.ready && !current.finishing && current.socket.readyState === WebSocket.OPEN) {
    current.socket.send(JSON.stringify(target ? { type: 'select-pair', home, target } : { type: 'select', target: 'two-way' }))
  }
})
copy.addEventListener('click', async () => {
  const text = readTranscript().map((turn) => [turn.text, turn.translation].filter(Boolean).join('\n')).join('\n\n')
  try {
    await navigator.clipboard.writeText(text)
    copy.textContent = 'Copied'
  } catch {
    copy.textContent = 'Select text to copy'
  }
  setTimeout(() => { copy.textContent = 'Copy' }, 1800)
})
restoreTranscript()
fetch('/api/status', { signal: AbortSignal.timeout(5000) })
  .then(async (response) => {
    if (!response.ok || (await response.json()).configured !== false) return
    demoOnly = true
    mic.setAttribute('data-demo', '')
    mic.setAttribute('aria-label', 'Play recorded demo')
    modeSelect.disabled = true
    $('empty').textContent = 'Play the demo to see Marathi, English, and Hindi take turns with Kannada.'
    setStatus('Play the recorded demo', 'No microphone or API key needed.')
  })
  .catch(() => {})
  .finally(() => { mic.disabled = false })
window.addEventListener('pagehide', () => {
  if (current) stop(current)
  if (demoAudio) finishDemo('Replay the demo')
})
navigator.serviceWorker?.register('/sw.js').catch(() => {})
