import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { WebSocketServer } from 'ws'
import { createProvider } from './provider.js'
import { runSession } from './session.js'

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/languages.js', ['languages.js', 'text/javascript; charset=utf-8']],
  ['/capture.js', ['capture.js', 'text/javascript; charset=utf-8']],
  ['/demo.js', ['demo.js', 'text/javascript; charset=utf-8']],
  ['/demo-conversation.mp3', ['demo-conversation.mp3', 'audio/mpeg']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']],
])

export const PHONE_USERNAME = 'interpreter'

function equalSecret(received, expected) {
  const left = Buffer.from(received || '')
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

function serveAsset(request, response, type, data) {
  response.setHeader('Content-Type', type)
  if (type === 'audio/mpeg') {
    response.setHeader('Accept-Ranges', 'bytes')
    const range = request.method === 'GET' && !request.headers['if-range'] &&
      /^bytes=(\d*)-(\d*)$/i.exec(request.headers.range || '')
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, data.length - Number(range[2]))
      const end = range[1] && range[2] ? Math.min(Number(range[2]), data.length - 1) : data.length - 1
      if (start > end) {
        response.writeHead(416, { 'Content-Range': `bytes */${data.length}` }).end()
        return
      }
      response.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': end - start + 1,
      }).end(data.subarray(start, end + 1))
      return
    }
  }
  response.writeHead(200, { 'Content-Length': data.length }).end(request.method === 'HEAD' ? undefined : data)
}

export function makeServer(provider, { tls, password } = {}) {
  const token = randomBytes(32).toString('base64url')
  const cookieName = '__Host-vaani-phone'
  const credentials = password ? [PHONE_USERNAME, 'vaani'].map((user) =>
    `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`) : []

  function hasCredentials(request) {
    return credentials.some((credential) => equalSecret(request.headers.authorization, credential))
  }

  function authorized(request) {
    if (!credentials.length) return true
    const cookie = request.headers.cookie?.split(';').map((value) => value.trim())
      .find((value) => value.startsWith(cookieName + '='))
    return equalSecret(cookie?.slice(cookieName.length + 1), token)
  }

  const handler = async (request, response) => {
    const path = request.url?.split('?')[0]
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Cache-Control', credentials.length ? 'private, no-store' : 'no-cache')
    response.setHeader('Permissions-Policy', 'microphone=(self)')
    response.setHeader('Referrer-Policy', 'no-referrer')
    if (request.method === 'GET' && path === '/healthz') {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end('ok\n')
      return
    }
    if (!authorized(request)) {
      if (!hasCredentials(request)) {
        response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Interpreter phone test", charset="UTF-8"' }).end()
        return
      }
      response.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict`)
    }
    if (request.method === 'GET' && path === '/api/status') {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      response.end(JSON.stringify({ configured: Boolean(provider) }))
      return
    }
    const asset = ['GET', 'HEAD'].includes(request.method) && assets.get(path)
    if (!asset) { response.writeHead(404).end(); return }
    try {
      const data = await readFile(new URL(`./public/${asset[0]}`, import.meta.url))
      serveAsset(request, response, asset[1], data)
    } catch {
      response.writeHead(500).end()
    }
  }
  const server = tls ? createHttpsServer(tls, handler) : createServer(handler)
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 6400 })
  server.on('upgrade', (request, socket, head) => {
    let sameOrigin = false
    try {
      const origin = new URL(request.headers.origin)
      sameOrigin = ['https:', 'http:'].includes(origin.protocol) && origin.host === request.headers.host
    } catch { /* Require a browser origin on microphone connections. */ }

    const browser = request.url === '/api/listen' && sameOrigin && authorized(request)
    const native = request.url === '/api/native/listen' && !request.headers.origin && hasCredentials(request)
    if (!browser && !native) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    if (!provider || sockets.clients.size >= 8) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    sockets.handleUpgrade(request, socket, head, (client) => runSession(client, provider))
  })
  return server
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const key = process.env.GEMINI_API_KEY?.trim()
  const host = process.env.HOST || '127.0.0.1'
  const port = Number(process.env.PORT || 3000)
  const certPath = process.env.VAANI_TLS_CERT
  const keyPath = process.env.VAANI_TLS_KEY
  const password = process.env.VAANI_PHONE_PASSWORD
  const privateProxy = process.env.VAANI_BEHIND_HTTPS_PROXY === '1'
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Set both VAANI_TLS_CERT and VAANI_TLS_KEY')
  if (password && password.length < 16) throw new Error('Use at least 16 characters for VAANI_PHONE_PASSWORD')
  const publicRenderService = process.env.RENDER === 'true' && Boolean(process.env.RENDER_EXTERNAL_HOSTNAME)
  if (key && !publicRenderService && !['127.0.0.1', 'localhost', '::1'].includes(host) && (!password || (!certPath && !privateProxy))) {
    throw new Error('A non-loopback listener requires VAANI_PHONE_PASSWORD and direct TLS or a private HTTPS reverse proxy')
  }
  const tls = certPath ? { cert: await readFile(certPath), key: await readFile(keyPath) } : null
  const urlHost = host.includes(':') ? `[${host}]` : host
  makeServer(key ? createProvider(key) : null, { tls, password }).listen(port, host, () => {
    console.log(`Apno Jaisa listening at ${tls ? 'https' : 'http'}://${urlHost}:${port}`)
    if (!key) console.log('Recorded demo is available without a key.')
  })
}
