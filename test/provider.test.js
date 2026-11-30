import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createProvider } from '../provider.js'

test('submits original PCM to Gemini Live Translate and returns translated PCM', async () => {
  const socket = new EventEmitter()
  const sent = []
  socket.send = (frame) => sent.push(JSON.parse(frame))
  socket.close = () => socket.emit('close')
  const provider = createProvider('fixture-key', () => socket)
  const input = Buffer.from([7, 32, 6, 2])
  const output = Buffer.from([14, 64, 12, 4])
  const result = provider.interpret([input], 'kn', new AbortController().signal)
  socket.emit('open')
  assert.deepEqual(sent[0].setup.generationConfig.translationConfig,
    { targetLanguageCode: 'kn', echoTargetLanguage: false })
  socket.emit('message', JSON.stringify({ setupComplete: {} }))
  assert.deepEqual(sent[1], {
    realtimeInput: { audio: { data: input.toString('base64'), mimeType: 'audio/pcm;rate=16000' } },
  })
  assert.equal(sent.length, 23)
  assert(sent.slice(2, -1).every(({ realtimeInput }) => realtimeInput.audio.data === Buffer.alloc(3200).toString('base64')))
  assert.deepEqual(sent.at(-1), { realtimeInput: { audioStreamEnd: true } })
  socket.emit('message', JSON.stringify({ serverContent: {
    outputTranscription: { text: 'ಇದು ಎಷ್ಟು?' },
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: output.toString('base64') } }] },
  } }))
  socket.emit('message', JSON.stringify({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(72000).toString('base64') } }] },
  } }))
  assert.deepEqual(await result, {
    text: 'ಇದು ಎಷ್ಟು?', audio: Buffer.concat([output, Buffer.alloc(6000)]).toString('base64'),
  })
})

test('Kannada playback uses the reviewed translation and rejects a Hindi script copy', async (t) => {
  const source = 'मैं घर जा रहा हूँ।'
  const copy = 'ಮೈಂ ಘರ್ ಜಾ ರಹಾ ಹೂಂ.'
  const corrected = 'ನಾನು ಮನೆಗೆ ಹೋಗುತ್ತಿದ್ದೇನೆ.'
  function model(text) {
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ text, style: 'neutral' }) }] } }] })
  }
  const wav = Buffer.from('524946462800000057415645666d74201000000001000100c05d000080bb00000200100064617461040000000e400c04', 'hex')
  const tts = Response.json({ steps: [{ content: [{ type: 'audio', data: wav.toString('base64') }] }] })
  const responses = [model(copy), model(corrected), tts, model(copy), model(copy)]
  const calls = t.mock.method(globalThis, 'fetch', async (_, request) => {
    const body = JSON.parse(request.body)
    if (body.model) assert.equal(body.input[0].content[0].text, corrected)
    return responses.shift()
  })
  const provider = createProvider('fixture-key')
  const options = { text: source, source: 'hi', preparedVoice: { result: Promise.resolve(null), cancel() {} } }
  const signal = new AbortController().signal
  const result = await provider.interpretTurn([Buffer.alloc(3200)], 'kn', signal, options)
  assert.equal(result.text, corrected)
  assert.equal(result.audio, wav.subarray(44).toString('base64'))
  await assert.rejects(provider.interpretTurn([Buffer.alloc(3200)], 'kn', signal, options), /verify a Kannada/)
  assert.equal(calls.mock.callCount(), 5)
})

test('verified natural Kannada can retain the original voice without TTS', async (t) => {
  const voice = { text: 'ನಾನು ಮನೆಗೆ ಹೋಗುತ್ತಿದ್ದೇನೆ.', language: 'kn', audio: 'AAAAAA==' }
  const responses = [
    { text: 'ನಾನು ಮನೆಗೆ ಹೋಗುತ್ತಿದ್ದೇನೆ.', style: 'warm' },
    { text: voice.text, useOriginalVoice: true },
  ]
  const calls = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(responses.shift()) }] } }] }))
  const result = await createProvider('fixture-key').interpretTurn([Buffer.alloc(3200)], 'kn',
    new AbortController().signal, {
      text: 'मैं घर जा रहा हूँ।', source: 'hi', preparedVoice: { result: Promise.resolve(voice), cancel() {} },
    })
  assert.deepEqual(result, { ...voice, voiceMode: 'source' })
  assert.equal(calls.mock.callCount(), 2)
})
