// Gemini Live Translate output codes. Keep regional variants where the API distinguishes them.
const codes = 'af ak sq am ar hy az eu be bn bg my ca zh-Hans zh-Hant hr cs da nl en et fil fi fr gl ka de el gu ha he hi hu is id it ja jv kn kk km rw ko lo lv lt mk ms ml mr mn ne no fa pl pt-BR pt-PT pa ro ru sr sd si sk sl es su sw sv ta te th tr uk ur uz vi zu'.split(' ')
const english = new Intl.DisplayNames(['en'], { type: 'language', languageDisplay: 'standard' })

export const languageNames = Object.fromEntries(codes.map((code) => [code, english.of(code)]))
export const nativeNames = { hi: 'हिन्दी', kn: 'ಕನ್ನಡ', ta: 'தமிழ்', te: 'తెలుగు', ml: 'മലയാളം', mr: 'मराठी', bn: 'বাংলা' }

export function languageCode(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const tag = value.trim().toLowerCase().replaceAll('_', '-')
  if (/^(?:zh|cmn)(?:-|$)/.test(tag)) return /hant|-(?:tw|hk|mo)$/.test(tag) ? 'zh-Hant' : 'zh-Hans'
  if (/^pt(?:-|$)/.test(tag)) return tag === 'pt-pt' ? 'pt-PT' : 'pt-BR'
  if (/^nb(?:-|$)/.test(tag)) return 'no'
  const base = tag.split('-')[0]
  return Object.hasOwn(languageNames, base) ? base : null
}
