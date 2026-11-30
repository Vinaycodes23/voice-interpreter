import assert from 'node:assert/strict'
import test from 'node:test'
import { createInterpreter } from '../interpreter.js'
import { languageCode, languageNames } from '../public/languages.js'

test('learns the reply language from the first translated turn', () => {
  const interpreter = createInterpreter()
  assert.deepEqual(interpreter.accept('ಐವತ್ತು ರೂಪಾಯಿ.', 'kn-IN'), { type: 'needs-reply-language', source: 'kn' })
  assert.deepEqual(interpreter.accept('यह कितने का है?', 'hi-IN'), { type: 'turn', source: 'hi', target: 'kn' })
  assert.deepEqual(interpreter.accept('ಐವತ್ತು ರೂಪಾಯಿ.', 'kn-IN'), { type: 'turn', source: 'kn', target: 'hi' })
  assert.equal(interpreter.accept('ಇದು ಎಷ್ಟು?').target, 'hi')
  assert.equal(interpreter.accept('कल का प्लान फिक्स है?', 'en-IN').target, 'kn')
  assert.equal(interpreter.accept('En guruvara nale plan fix ayitha?', 'en-IN').target, 'hi')
  assert.equal(interpreter.accept('Batao aap kaise ho?').target, 'kn')
  assert.equal(interpreter.accept('Kayser').type, 'unknown-source')
})

test('commands select arbitrary supported pairs, one-way mode and stop', () => {
  const interpreter = createInterpreter()
  assert.deepEqual(interpreter.accept('Conversation between Spanish and Japanese.'),
    { type: 'mode', mode: 'conversation', home: 'es', target: 'ja' })
  assert.equal(interpreter.accept('Hola, ¿cómo estás?', 'es-419').target, 'ja')
  assert.equal(interpreter.accept('こんにちは', 'ja-JP').target, 'es')
  assert.deepEqual(interpreter.accept('Translate everything into Hindi.'),
    { type: 'mode', mode: 'one-way', home: 'es', target: 'hi' })
  assert.equal(interpreter.accept('Bonjour', 'fr-FR').target, 'hi')
  assert.equal(interpreter.accept('ठीक है।', 'hi-IN').target, null)
  assert.deepEqual(interpreter.accept('ಅನುವಾದ ನಿಲ್ಲಿಸಿ.'), { type: 'stop' })
})

test('the command selects a destination and conversational speech sets the reply language', () => {
  const interpreter = createInterpreter()
  assert.deepEqual(interpreter.accept('I want to translate into Spanish.'),
    { type: 'mode', mode: 'conversation', home: null, target: 'es' })
  assert.equal(interpreter.expectedSource(), null)
  assert.equal(interpreter.accept('Sí, claro.', 'es-ES').type, 'needs-reply-language')
  assert.equal(interpreter.accept('Could you save me a seat?', 'en-IN').target, 'es')
  assert.equal(interpreter.expectedSource(), 'es')
  assert.equal(interpreter.accept('Sí, claro.', 'es-ES').target, 'en')
  assert.deepEqual(interpreter.accept('मुझे स्पैनिश में ट्रांसलेट करना है।', 'hi-IN'),
    { type: 'mode', mode: 'conversation', home: 'en', target: 'es' })
})

test('separates complete voice commands from regular speech', () => {
  const interpreter = createInterpreter()
  assert.equal(interpreter.accept('Mala Kannada madhi bolaicha ahe').type, 'mode')
  assert.equal(interpreter.accept('मला उद्या बाजारात जायचं आहे.', 'mr-IN').target, 'kn')
  assert.equal(interpreter.accept('ನನಗೆ ಹಿಂದಿಯಲ್ಲಿ ಮಾತನಾಡಬೇಕು.').target, 'hi')
  assert.equal(interpreter.accept('अगर मैं कहूँ अनुवाद बंद करो तो क्या होगा?', 'hi-IN').type, 'turn')
  assert.equal(interpreter.accept('Translate into Klingon.').type, 'unsupported-command')
  assert.equal(interpreter.accept('How much?', 'en-IN').target, 'hi')
  interpreter.select('kn')
  assert.equal(interpreter.accept('I want to speak in front of the group.', 'en-IN').target, 'kn')
  assert.equal(interpreter.select('unknown'), null)
})

test('keeps Kannada selected and replies in the most recent non-Kannada language', () => {
  const interpreter = createInterpreter()
  assert.deepEqual(interpreter.accept('मुझे हिंदी में बात करनी है और मुझे कन्नड़ में उससे बात करनी है।'),
    { type: 'mode', mode: 'conversation', home: 'hi', target: 'kn' })
  assert.deepEqual(interpreter.accept('मला उद्या बाजारात जायचं आहे.', 'hi-IN'),
    { type: 'turn', source: 'mr', target: 'kn' })
  assert.deepEqual(interpreter.accept('nand plan en illa ninn enadru plan idena', 'en-IN'),
    { type: 'turn', source: 'kn', target: 'mr' })
  assert.deepEqual(interpreter.accept('What is your plan today?', 'en-IN'),
    { type: 'turn', source: 'en', target: 'kn' })
  assert.equal(interpreter.accept('ಏನಿಲ್ಲಾ ನಿಂದೇ?', 'kn-IN').target, 'en')
  assert.equal(interpreter.accept('क्या प्लान है आज का?', 'hi-IN').target, 'kn')
  assert.equal(interpreter.accept('ನಮಸ್ಕಾರ', 'kn-IN').target, 'hi')
})

test('handles provider language variants and exposes the documented output set', () => {
  assert.equal(languageCode('cmn-Hant-TW'), 'zh-Hant')
  assert.equal(languageCode('pt-PT'), 'pt-PT')
  assert.equal(languageCode('kn-IN'), 'kn')
  assert.equal(languageCode('invalid'), null)
  assert.equal(Object.keys(languageNames).length, 78)
})
