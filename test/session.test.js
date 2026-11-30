import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import WebSocket from 'ws'
import { makeServer, PHONE_USERNAME } from '../server.js'
import { runSession } from '../session.js'

class SimulatedSpeech extends EventEmitter {
  readyState = WebSocket.OPEN
  bufferedAmount = 0
  sent = []

  receive(event) { this.emit('message', JSON.stringify(event)) }

  send(message) {
    const input = JSON.parse(message).realtimeInput
    this.sent.push(input)
    if (input.activityEnd) this.emit('ended')
    if (input.audio) this.emit('frame')
  }

  close() { this.readyState = WebSocket.CLOSED }
}

async function startServer(t, provider, options) {
  const server = makeServer(provider, options)
  const connected = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await connected
  const origin = `http://127.0.0.1:${server.address().port}`
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { origin, ws: origin.replace('http:', 'ws:') + '/api/listen' }
}

test('shares the phone, routes original audio in both directions, and never translates a command', { timeout: 6000 }, async (t) => {
  const speech = new SimulatedSpeech()
  const translations = []
  const { origin, ws } = await startServer(t, {
    listen: () => speech,
    async transcribe(chunks) {
      if (chunks.some((chunk) => chunk.readInt16LE(0) === 5500)) {
        return { text: 'मला उद्या बाजारात जायचं आहे.', languageCode: 'mr-IN' }
      }
      return {}
    },
    async interpretTurn(chunks, target) {
      translations.push({ chunks, target })
      return { text: target === 'kn' ? 'ಇದು ಎಷ್ಟು?' : 'पचास रुपये।', audio: 'AAAAAA==' }
    },
  })
  const socket = new WebSocket(ws, { origin })
  t.after(() => socket.terminate())
  const events = new EventEmitter()
  socket.on('message', (frame) => {
    const message = JSON.parse(frame)
    events.emit(message.type, message)
  })
  await once(socket, 'open')
  const ready = once(events, 'ready')
  speech.receive({ setupComplete: {} })
  await ready

  async function phrase(text, languageCode, level, expect) {
    const frame = Buffer.alloc(3200)
    for (let index = 0; index < frame.length; index += 2) frame.writeInt16LE(level, index)
    const started = new Promise((resolve) => {
      t.assert.ok(speech.readyState === WebSocket.OPEN)
      const onFrame = () => {
        if (speech.sent.at(-1)?.audio?.data !== frame.toString('base64')) return
        speech.off('frame', onFrame)
        resolve()
      }
      speech.on('frame', onFrame)
    })
    socket.send(frame)
    await started
    const partial = once(events, 'partial')
    speech.receive({ serverContent: { interimInputTranscription: { text, languageCode } } })
    assert.equal((await partial)[0].text, text)

    const ended = once(speech, 'ended')
    for (let count = 0; count < 7; count++) socket.send(Buffer.alloc(3200))
    await ended
    const result = once(events, expect)
    speech.receive({ serverContent: { inputTranscription: { text, languageCode } } })
    return { result: (await result)[0], frame }
  }

  const first = await phrase('यह कितने का है?', 'hi-IN', 5000, 'audio')
  const second = await phrase('ಐವತ್ತು ರೂಪಾಯಿ.', 'kn-IN', 7000, 'audio')
  assert.equal(first.result.sampleRate, 24000)
  assert.equal(second.result.id, 2)
  assert.deepEqual(translations.map(({ target }) => target), ['kn', 'hi'])
  assert(translations[0].chunks.some((chunk) => chunk.equals(first.frame)))
  assert(translations[1].chunks.some((chunk) => chunk.equals(second.frame)))
  await phrase('मैं कल बाज़ार जा रहा हूँ।', 'hi-IN', 5500, 'audio')
  await phrase('ನಾಳೆ ಸಂಜೆ ಬನ್ನಿ.', 'kn-IN', 5600, 'audio')
  assert.deepEqual(translations.slice(2).map(({ target }) => target), ['kn', 'mr'])

  await phrase('Conversation between Spanish and Japanese.', 'en-IN', 4000, 'mode')
  await phrase('こんにちは', 'ja-JP', 6000, 'audio')
  assert.equal(translations[4].target, 'es')

  const closed = once(socket, 'close')
  await phrase('Stop translation.', 'en-IN', 3000, 'stop')
  await closed
  assert.equal(translations.length, 5)
})

test('retains a timed-out turn and keeps listening on the same client for the next phrase', { timeout: 2500 }, async () => {
  const first = new SimulatedSpeech()
  const second = new SimulatedSpeech()
  const client = new EventEmitter()
  client.readyState = WebSocket.OPEN
  client.send = (frame) => {
    const message = JSON.parse(frame)
    client.emit(message.type, message)
  }
  client.close = () => { client.readyState = WebSocket.CLOSED }
  const sockets = [first, second]
  const levels = []
  const provider = {
    listen: () => sockets.shift(),
    async transcribe(chunks, signal) {
      assert(signal instanceof AbortSignal)
      levels.push(chunks[0][0])
      return { text: 'क्या सीन है, भाई?', languageCode: 'hi' }
    },
    async interpretTurn(_, target) { return { text: target, audio: 'AAAAAA==' } },
  }
  runSession(client, provider, { finalWait: 20 })
  try {
    first.receive({ setupComplete: {} })
    const audio = once(client, 'audio')
    client.emit('message', Buffer.alloc(3200, 25), true)
    for (let i = 0; i < 7; i++) client.emit('message', Buffer.alloc(3200), true)
    assert.equal((await audio)[0].id, 1)
    assert.deepEqual(levels, [25])
    assert.equal(first.readyState, WebSocket.CLOSED)

    second.receive({ setupComplete: {} })
    const following = once(client, 'audio')
    client.emit('message', Buffer.alloc(3200, 26), true)
    for (let i = 0; i < 7; i++) client.emit('message', Buffer.alloc(3200), true)
    second.receive({ serverContent: { inputTranscription: { text: 'ಏನ್ ಗುರು?', languageCode: 'kn' } } })
    assert.equal((await following)[0].id, 2)
    assert.equal(client.readyState, WebSocket.OPEN)
  } finally {
    client.emit('close')
  }
})

test('ignores speaker echo during playback and accepts the next live phrase', { timeout: 2500 }, async () => {
  const speech = new SimulatedSpeech()
  const client = new EventEmitter()
  client.readyState = WebSocket.OPEN
  client.send = (frame) => {
    const message = JSON.parse(frame)
    client.emit(message.type, message)
  }
  client.close = () => { client.readyState = WebSocket.CLOSED }
  const provider = {
    listen: () => speech,
    async interpretTurn() { return { text: 'ನಮಸ್ಕಾರ', audio: 'AAAAAA==' } },
  }
  runSession(client, provider)
  try {
    speech.receive({ setupComplete: {} })
    client.emit('message', JSON.stringify({ type: 'playback', active: true }), false)
    client.emit('message', Buffer.alloc(3200, 20), true)
    for (let i = 0; i < 7; i++) client.emit('message', Buffer.alloc(3200), true)
    assert.equal(speech.sent.length, 0)

    client.emit('message', JSON.stringify({ type: 'playback', active: false }), false)
    const translated = once(client, 'audio')
    client.emit('message', Buffer.alloc(3200, 20), true)
    for (let i = 0; i < 7; i++) client.emit('message', Buffer.alloc(3200), true)
    speech.receive({ serverContent: { inputTranscription: { text: 'नमस्कार', languageCode: 'hi' } } })
    assert.equal((await translated)[0].id, 1)
  } finally {
    client.emit('close')
  }
})

test('a stop tap flushes the active utterance and sends translation before closing', { timeout: 5000 }, async (t) => {
  const speech = new SimulatedSpeech()
  const { origin, ws } = await startServer(t, {
    listen: () => speech,
    async interpretTurn() { return { text: 'ನಾನು ಮನೆಗೆ ಹೋಗುತ್ತೇನೆ.', audio: 'AAAAAA==' } },
  })
  const socket = new WebSocket(ws, { origin })
  t.after(() => socket.terminate())
  const eventTypes = []
  socket.on('message', (frame) => eventTypes.push(JSON.parse(frame).type))
  await once(socket, 'open')
  const ready = once(socket, 'message')
  speech.receive({ setupComplete: {} })
  await ready
  const spoken = once(speech, 'frame')
  socket.send(Buffer.alloc(3200, 20))
  await spoken
  const ended = once(speech, 'ended')
  socket.send(JSON.stringify({ type: 'finish' }))
  await ended
  const closed = once(socket, 'close')
  speech.receive({ serverContent: { inputTranscription: { text: 'मैं घर जा रहा हूँ।', languageCode: 'hi' } } })
  await closed
  assert.deepEqual(eventTypes, ['ready', 'partial', 'turn', 'translation', 'audio', 'stop'])
})

test('phone passphrase protects the app and microphone socket', { timeout: 5000 }, async (t) => {
  const password = 'a-long-test-passphrase'
  const speech = new SimulatedSpeech()
  const { origin, ws } = await startServer(t, { listen: () => speech }, { password })
  assert.equal((await fetch(origin)).status, 401)
  const auth = Buffer.from(`${PHONE_USERNAME}:${password}`).toString('base64')
  const response = await fetch(origin, { headers: { authorization: `Basic ${auth}` } })
  assert.equal(response.status, 200)
  const cookie = response.headers.get('set-cookie')
  assert.match(cookie, /Secure; HttpOnly; SameSite=Strict/)
  const rejected = new WebSocket(ws, { origin })
  assert.match((await once(rejected, 'error'))[0].message, /403/)
  const socket = new WebSocket(ws, { origin, headers: { cookie: cookie.split(';')[0] } })
  t.after(() => socket.terminate())
  await once(socket, 'open')
  socket.close()
  await once(socket, 'close')
})

test('native audio requires the passphrase and rejects browser origins', { timeout: 5000 }, async (t) => {
  const password = 'a-long-test-passphrase'
  const speech = new SimulatedSpeech()
  const { origin, ws } = await startServer(t, { listen: () => speech }, { password })
  const native = ws.replace('/api/listen', '/api/native/listen')
  const authorization = `Basic ${Buffer.from(`${PHONE_USERNAME}:${password}`).toString('base64')}`
  for (const headers of [{}, { authorization, origin }]) {
    const refused = new WebSocket(native, { headers })
    assert.match((await once(refused, 'error'))[0].message, /403/)
  }
  const socket = new WebSocket(native, { headers: { authorization } })
  t.after(() => socket.terminate())
  await once(socket, 'open')
  const ready = once(socket, 'message')
  speech.receive({ setupComplete: {} })
  assert.deepEqual(JSON.parse((await ready)[0]), { type: 'ready' })
  const closed = once(socket, 'close')
  socket.close()
  await closed
})
