import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createProvider } from './provider.js'
import { makeServer, PHONE_USERNAME } from './server.js'

const apiKey = process.env.GEMINI_API_KEY?.trim()
if (!apiKey) {
  console.error('Set GEMINI_API_KEY in .env before starting a phone test.')
  process.exit(1)
}

const password = process.env.VAANI_PHONE_PASSWORD || randomBytes(18).toString('base64url')
if (password.length < 16) {
  console.error('Use at least 16 characters for VAANI_PHONE_PASSWORD.')
  process.exit(1)
}

const server = makeServer(createProvider(apiKey), { password })
server.listen(0, '127.0.0.1')
await once(server, 'listening')

const childEnv = { ...process.env }
delete childEnv.GEMINI_API_KEY
delete childEnv.VAANI_PHONE_PASSWORD
const tunnel = spawn('cloudflared', ['tunnel', '--url', `http://127.0.0.1:${server.address().port}`], {
  stdio: 'inherit',
  env: childEnv,
})

tunnel.once('spawn', () => {
  console.log('Open the HTTPS URL printed by cloudflared on your phone.')
  console.log(`Username: ${PHONE_USERNAME}`)
  console.log(`Passphrase: ${password}`)
})
tunnel.on('error', (error) => {
  console.error(error.code === 'ENOENT'
    ? 'Install cloudflared first, then run npm run phone again.'
    : 'Could not start cloudflared.')
  process.exit(1)
})
tunnel.on('exit', (code) => process.exit(code ?? 0))
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => tunnel.kill(signal))
