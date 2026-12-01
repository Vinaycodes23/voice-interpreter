import { languageNames, languageCode, nativeNames } from './public/languages.js'

function normalize(text) {
  return text.normalize('NFC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()
}

const aliases = new Map()
for (const [code, name] of Object.entries(languageNames)) {
  const localized = new Intl.DisplayNames([code], { type: 'language', languageDisplay: 'standard' }).of(code)
  for (const alias of [name, localized, code, nativeNames[code]]) {
    if (alias) aliases.set(normalize(alias), code)
  }
}
for (const [alias, code] of Object.entries({
  हिंदी: 'hi', hindee: 'hi', ಹಿಂದಿ: 'hi', कन्नड़: 'kn', कन्नड: 'kn', कन्नडा: 'kn',
  kannad: 'kn', अंग्रेजी: 'en', इंग्लिश: 'en', मराठी: 'mr', तमिल: 'ta', तेलुगु: 'te',
  जापानी: 'ja', स्पेनिश: 'es', स्पैनिश: 'es', फ्रेंच: 'fr', chinese: 'zh-Hans', mandarin: 'zh-Hans',
  portuguese: 'pt-BR', 'brazilian portuguese': 'pt-BR', 'european portuguese': 'pt-PT',
})) aliases.set(normalize(alias), code)

const commandPatterns = [
  ['one-way', /^(?:translate everything (?:into|to)|speak in) (.+)$/u],
  ['conversation', /^(?:please )?(?:(?:i (?:want|would like|need) to )?translate (?:into|to)|i (?:want|would like) to (?:speak|talk) in|conversation in) (.+)$/u],
  ['conversation', /^(?:अब )?(.+) (?:में (?:अनुवाद (?:करो|करें)|बोलो)|mein (?:anuvad karo|bolo))$/u],
  ['conversation', /^(?:मुझे|मुझको)(?: (?:उससे|उनसे))? (.+) में (?:उससे |उनसे )?(?:बात करनी|अनुवाद करना|ट्रांसलेट करना|बोलना) है$/u],
  ['conversation', /^mujhe (.+) (?:mein|me|main) (?:baat karni|anuvad karna|translate karna|bolna) hai$/u],
  ['conversation', /^(?:मला (.+) मध्ये बोलायचं आहे|mala (.+) (?:madhi|madhye) bolaicha ahe)$/u],
  ['conversation', /^(?:ನನಗೆ )?(.+?)(?:ದಲ್ಲಿ|ಯಲ್ಲಿ) (?:ಮಾತನಾಡಬೇಕು|ಅನುವಾದಿಸಬೇಕು)$/u],
  ['conversation', /^(.+?)(?:ಕ್ಕೆ|ಗೆ) ಅನುವಾದಿಸು$/u],
]

export function commandFor(text) {
  const phrase = normalize(text)
  if (/^(?:stop(?: translation| interpreting)?|end conversation|अनुवाद बंद करो|बंद करो|anuvad band karo|translation band karo|ಅನುವಾದ ನಿಲ್ಲಿಸಿ|ಅನುವಾದ ನಿಲ್ಲಿಸು)$/u.test(phrase)) {
    return { mode: 'stop' }
  }
  const pair = /^conversation between (.+) and (.+)$/u.exec(phrase)
  if (pair) return { mode: 'conversation', home: aliases.get(pair[1]), target: aliases.get(pair[2]), explicitPair: true }
  const hindiPair = /^(?:मुझे|मुझको) (.+?) में बात करनी है और (?:मुझे|मुझको) (.+?) में (?:उससे |उनसे )?बात करनी है$/u.exec(phrase)
  if (hindiPair && aliases.has(hindiPair[1]) && aliases.has(hindiPair[2])) {
    return { mode: 'conversation', home: aliases.get(hindiPair[1]), target: aliases.get(hindiPair[2]), explicitPair: true }
  }
  for (const [mode, pattern] of commandPatterns) {
    const match = phrase.match(pattern)
    if (!match) continue
    const target = aliases.get(match.slice(1).find(Boolean))
    if (target || phrase.startsWith('translate ') || phrase.startsWith('conversation in ')) return { mode, target }
  }
  return null
}

export function mentionsLanguage(text) {
  const phrase = ' ' + normalize(text) + ' '
  return [...aliases.keys()].some((alias) => /[^a-z ]/i.test(alias)
    ? alias.length >= 2 && phrase.includes(alias)
    : alias.length >= 3 && phrase.includes(' ' + alias + ' '))
}

export function mayRequestTranslation(text) {
  return /\b(?:translat\w*|traduire|traducir|traduzir|tradurre|übersetzen)\b|अनुवाद|ट्रांसलेट|ಅನುವಾದ|மொழிபெயர்|翻译|翻譯|翻訳|번역|ترجم/u
    .test(text.toLowerCase()) || mentionsLanguage(text)
}

function sourceFromScript(text) {
  if (/\p{Script=Kannada}/u.test(text)) return 'kn'
  if (/\p{Script=Devanagari}/u.test(text)) {
    const words = normalize(text).split(' ')
    const marathi = /^(?:मला|तुला|तुम्हाला|आम्हाला|माझं|माझ्या|तुझं|तुझ्या|आमच्या|उद्या|आजचा|आजची|आहे|आहेत|नाही|आणि|पाहिजे|कुठे|जायचं|बोलायचं|कसं|काय)$/u
    const hindi = /^(?:मुझे|तुम्हें|आपको|मेरा|तुम्हारा|हमारा|नहीं|और|कहाँ|क्या|चाहिए|करना|कल|है|हैं|रहा)$/u
    const mr = words.filter((word) => marathi.test(word)).length
    const hi = words.filter((word) => hindi.test(word)).length
    if (mr > hi) return 'mr'
    if (hi > mr) return 'hi'
    return null
  }
  if (/\p{Script=Tamil}/u.test(text)) return 'ta'
  if (/\p{Script=Telugu}/u.test(text)) return 'te'
  if (/\p{Script=Malayalam}/u.test(text)) return 'ml'
  return null
}

// The live transcriber occasionally romanizes short, mixed-language turns and
// omits the language tag. Require multiple Indic cues so a common name or an
// isolated English loanword does not pick the direction.
function sourceFromRomanized(text) {
  const words = new Set(normalize(text).split(' '))
  const cues = {
    kn: /^(?:naale|nale|a?ayitha|a?ayta?|a?aytu|ayth[au]|n[aa]anu|nand|namge|nimge|ninn\w*|enadru|idena|guruvara|guru|beku|illa|ide|idya|hegide|hog[a-z]*|barth[a-z]*|sakkath?)$/,
    hi: /^(?:k[ae]ise|kaisa|kya|aap|tum|tumko|kaafi|mujhe|mujhko|nahi[n]?|haan|batao|jaana|bolna|achha|accha|hai[n]?)$/,
    mr: /^(?:mala|tula|tumhala|aamhi|majha|majhi|tujha|tujhi|udya|aajcha|aa?he|aa?het|ahech|pahije|kuthe|karaycha|jaycha|kasa|kay)$/,
  }
  const matches = Object.keys(cues).filter((code) =>
    [...words].filter((word) => cues[code].test(word)).length >= 2)
  return matches.length === 1 ? matches[0] : null
}

export function routeConversation(source, home, target) {
  return source ? (source === target ? home : target) : null
}

export function createInterpreter() {
  let mode = 'conversation'
  let home = null
  let target = null
  let nextSpeaker = home
  function select(nextTarget) {
    if (nextTarget !== 'two-way' && !Object.hasOwn(languageNames, nextTarget)) return null
    mode = nextTarget === 'two-way' ? 'conversation' : 'one-way'
    target = nextTarget === 'two-way' ? null : nextTarget
    if (mode === 'conversation') {
      home = null
      nextSpeaker = home
    }
    return { type: 'mode', mode, home, target }
  }
  function selectPair(nextHome, nextTarget) {
    if ((nextHome !== null && !Object.hasOwn(languageNames, nextHome)) ||
        !Object.hasOwn(languageNames, nextTarget) || nextHome === nextTarget) return null
    mode = 'conversation'
    home = nextHome
    target = nextTarget
    nextSpeaker = home
    return { type: 'mode', mode, home, target }
  }
  function detectedSource(text, detectedLanguage) {
    const source = languageCode(detectedLanguage)
    if (source === 'ne' && /\p{Script=Devanagari}/u.test(text)) return source
    return sourceFromScript(text) || sourceFromRomanized(text) || source
  }
  return {
    select,
    selectPair,
    detectedSource,
    expectedSource() {
      return mode === 'conversation' ? nextSpeaker : null
    },
    targetFor(source) {
      return source ? (mode === 'conversation' ? routeConversation(source, home, target) : source === target ? null : target) : target
    },
    accept(text, detectedLanguage, interpretedCommand = null) {
      const source = detectedSource(text, detectedLanguage)
      const command = commandFor(text) || interpretedCommand
      if (command?.mode === 'stop') return { type: 'stop' }
      if (command) {
        if (!command.target || (command.explicitPair && (!command.home || command.home === command.target))) {
          return { type: 'unsupported-command' }
        }
        if (command.explicitPair) home = command.home
        else if (command.mode === 'conversation' && home === command.target) home = null
        mode = command.mode
        target = command.target
        nextSpeaker = home
        return { type: 'mode', mode, home, target }
      }
      if (mode === 'one-way') return { type: 'turn', source, target: source === target ? null : target }
      if (!source) return { type: 'unknown-source', pair: [home, target] }
      if (!target) {
        if (!home || source === home) {
          home = source
          return { type: 'waiting-for-language', source }
        }
        target = source
        nextSpeaker = home
        return { type: 'turn', source, target: home, pair: { type: 'mode', mode, home, target } }
      }
      if (source === target && !home) return { type: 'needs-reply-language', source }
      const destination = routeConversation(source, home, target)
      if (source !== target) home = source
      nextSpeaker = destination
      return { type: 'turn', source, target: destination }
    },
  }
}
