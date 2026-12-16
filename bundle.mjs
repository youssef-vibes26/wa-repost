import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import QRCode from 'qrcode'
import pino from 'pino'
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  Browsers,
  DisconnectReason,
} from 'baileys'
/* ---- transform inlined ---- */


const BROKER_LINE = /^(\s*)(وسيط|متجر|أدمن|ادمن|بائع|صاحب\s*العرض)\s+([^\n]{1,40}?)(\s*)$/u
const CREDIT_LINE = /^(\s*)(تم\s*العرض\s*بواسطة|تم\s*العرض\s*بواسطه)(\s*:?\s*)([^\n]*)$/u
const EG_PHONE = /(?<!\d)(?:\+?20|0020|0)?1[0125]\d{8}(?!\d)/g
const ONLY_LINK = /^\s*(?:[📢📣🔔👉⬅️\s]*)(?:@[A-Za-z0-9_]{4,}|(?:https?:\/\/)?(?:t\.me|telegram\.me|wa\.me)\/\S+)\s*$/u
const FORWARD_HEADER = /^\s*(?:تم\s*التحويل\s*من\s*قناة|Forwarded\s+from|تم\s*النشر\s*بواسطة\s*قناة)\s*$/iu

export function makeTransform(opts = {}) {
  const broker = opts.broker || 'وسيط كيڤن'
  const contact = String(opts.contact || '').replace(/\D/g, '')
  const swapContact = opts.swapContact !== false && contact.length === 11
  const dropLinks = opts.dropLinks !== false

  return function transform(caption) {
    if (typeof caption !== 'string' || caption.length === 0) return caption
    const out = []
    for (const line of caption.split('\n')) {
      if (FORWARD_HEADER.test(line)) continue
      if (dropLinks && ONLY_LINK.test(line)) continue

      const credit = CREDIT_LINE.exec(line)
      if (credit) {
        // keep the line, keep its shape, replace only the shop's own number
        const rest = swapContact ? credit[4].replace(EG_PHONE, contact) : credit[4]
        out.push(`${credit[1]}${credit[2]}${credit[3]}${rest}`
          .replace(/\s+$/, ''))
        continue
      }

      const brokerMatch = BROKER_LINE.exec(line)
      if (brokerMatch) {
        // keep the leading space and any trailing emoji, swap only the name
        const tail = line.slice(brokerMatch[0].length - brokerMatch[4].length)
        const trailing = /[^\p{L}\p{N}\s]+$/u.test(tail) ? tail : ''
        out.push(`${brokerMatch[1]}${broker}${trailing}`)
        continue
      }

      out.push(swapContact ? line.replace(EG_PHONE, contact) : line)
    }
    return out.join('\n')
  }
}

export function sameExceptBroker(before, after, opts = {}) {
  const broker = opts.broker || 'وسيط كيڤن'
  const normalise = (s) => s
    .split('\n')
    .filter((l) => !FORWARD_HEADER.test(l) && !(opts.dropLinks !== false && ONLY_LINK.test(l)))
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim()
  const a = normalise(before)
  const b = normalise(after)
  const strip = (s) => s
    .replace(new RegExp(broker, 'gu'), '')
    .replace(/(?:وسيط|متجر|أدمن|ادمن|بائع)\s+[^\s]+/gu, '')
    .replace(/(?:\+?20|0020|0)?1[0125]\d{8}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return strip(a) === strip(b)
}


const PORT = Number(process.env.PORT || 8080)
const AUTH_DIR = process.env.AUTH_DIR || path.join(process.cwd(), 'auth')
const STATE_FILE = path.join(process.cwd(), 'state.json')
const BROKER = process.env.BROKER || 'وسيط كيڤن'
const CONTACT = process.env.CONTACT || '01040873018'
const SWAP_CONTACT = process.env.SWAP_CONTACT !== '0'
const GAP_MS = Number(process.env.GAP_MS || 25000)
const SOURCE_ENV = (process.env.SOURCE || '0029VbCxsjm5vKA57HI7Et0k@newsletter')
const AUTO_BACKFILL = Number(process.env.AUTO_BACKFILL || 0)
const logger = pino({ level: process.env.LOG_LEVEL || 'warn' })

const state = {
  connection: 'starting',
  qr: null,
  qrPng: null,
  qrAt: null,
  lastError: null,
  source: null,
  target: null,
  me: null,
  reposted: 0,
  failed: [],
  backfill: null,
  log: [],
}
try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  state.source = saved.source ?? null
  state.target = saved.target ?? null
} catch {}
if (!state.source && SOURCE_ENV) state.source = SOURCE_ENV.includes('@') ? SOURCE_ENV : SOURCE_ENV + '@newsletter'

const saveState = () => {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify({ source: state.source, target: state.target })) } catch {}
}
const note = (msg) => {
  const line = `${new Date().toISOString()} ${msg}`
  state.log.push(line)
  if (state.log.length > 200) state.log.shift()
  console.log(line)
}
const transform = makeTransform({ broker: BROKER, contact: CONTACT, swapContact: SWAP_CONTACT })

let sock = null
let starting = false

async function start() {
  if (starting) return
  starting = true
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true })
    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
    const { version } = await fetchLatestBaileysVersion()
    sock = makeWASocket({
      version,
      auth: authState,
      browser: Browsers.ubuntu('Chrome'),
      logger,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
    })
    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async (u) => {
      if (u.qr) {
        state.qr = u.qr
        state.qrAt = Date.now()
        try {
          state.qrPng = await QRCode.toBuffer(u.qr, { width: 720, margin: 2 })
          fs.writeFileSync(path.join(process.cwd(), 'qr.png'), state.qrPng)
          note('QR ready')
        } catch (e) { note('QR render failed: ' + e.message) }
      }
      if (u.connection) state.connection = u.connection
      if (u.connection === 'open') {
        state.qr = null
        state.me = sock.user?.id ?? null
        const own = String(state.me || '').split(':')[0].split('@')[0]
        if (!state.target && own) {
          state.target = own + '@s.whatsapp.net'
          saveState()
        }
        note('connection open as ' + state.me + ' target=' + state.target)
        if (AUTO_BACKFILL && !state.autoStarted) {
          state.autoStarted = true
          setTimeout(() => { backfill(AUTO_BACKFILL).catch((e) => note('auto backfill failed: ' + e.message)) }, 4000)
        }
      }
      if (u.connection === 'close') {
        const code = u.lastDisconnect?.error?.output?.statusCode
        state.lastError = `closed ${code ?? ''} ${u.lastDisconnect?.error?.message ?? ''}`.trim()
        note('connection closed: ' + state.lastError)
        starting = false
        if (code !== DisconnectReason.loggedOut) setTimeout(start, 3000)
      }
    })

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return
      for (const m of messages) {
        try { await handleIncoming(m) } catch (e) { note('incoming failed: ' + e.message) }
      }
    })
  } catch (e) {
    state.lastError = 'start failed: ' + e.message
    note(state.lastError)
    setTimeout(start, 5000)
  } finally {
    starting = false
  }
}

const seen = new Set()
const key = (m) => m?.key?.id

async function buildPayload(m) {
  const msg = m.message || {}
  const caption = msg.imageMessage?.caption ?? msg.videoMessage?.caption ?? msg.extendedTextMessage?.text ?? msg.conversation ?? null
  const kind = msg.imageMessage ? 'image' : msg.videoMessage ? 'video' : 'text'
  return { kind, caption, msg }
}

async function repost(m, label = '') {
  if (!state.target) throw new Error('no target channel set')
  const { kind, caption, msg } = await buildPayload(m)
  const text = caption ? transform(caption) : caption
  if (kind === 'text') {
    if (!text) throw new Error('empty text post')
    await sock.sendMessage(state.target, { text })
  } else {
    const buf = await downloadMediaMessage({ key: m.key, message: m.message }, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
    const payload = kind === 'image' ? { image: buf } : { video: buf }
    if (text) payload.caption = text
    await sock.sendMessage(state.target, payload)
  }
  state.reposted++
  note(`reposted ${label}${kind}`)
}

async function handleIncoming(m) {
  if (!state.source || !state.target) return
  if (m.key?.remoteJid !== state.source) return
  const k = key(m)
  if (!k || seen.has(k)) return
  seen.add(k)
  await repost(m, 'live ')
}

/* ---------------------------- backfill ---------------------------- */

async function fetchRecent(count) {
  // ask the phone for the last `count` messages of the source channel
  const anchor = { remoteJid: state.source, id: '3EB0' + crypto.randomBytes(8).toString('hex').toUpperCase(), fromMe: false }
  if (typeof sock.fetchMessageHistory === 'function') {
    await sock.fetchMessageHistory(count, anchor, Math.floor(Date.now() / 1000))
    return 'requested via fetchMessageHistory'
  }
  throw new Error('this Baileys build has no fetchMessageHistory')
}

async function backfill(n) {
  if (state.backfill?.running) return { error: 'backfill already running' }
  if (!state.source || !state.target) return { error: 'source and target must be set first' }
  state.backfill = { running: true, want: n, done: 0, failed: 0, started: Date.now(), note: null }
  const collected = []
  const onUpsert = async ({ messages }) => {
    for (const m of messages) {
      if (m.key?.remoteJid !== state.source) continue
      collected.push(m)
    }
  }
  sock.ev.on('messages.upsert', onUpsert)
  try {
    state.backfill.note = await fetchRecent(n)
    // wait up to 90s for history to arrive
    const until = Date.now() + 90000
    while (Date.now() < until && collected.length < n) await new Promise((r) => setTimeout(r, 1000))
    collected.sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp))
    const list = collected.slice(-n)
    state.backfill.found = list.length
    for (const [i, m] of list.entries()) {
      try {
        await repost(m, `backfill ${i + 1}/${list.length} `)
        state.backfill.done++
      } catch (e) {
        state.backfill.failed++
        state.failed.push({ i: i + 1, error: e.message })
        note(`backfill item ${i + 1} failed: ${e.message}`)
      }
      await new Promise((r) => setTimeout(r, GAP_MS))
    }
  } catch (e) {
    state.backfill.note = 'backfill error: ' + e.message
    note(state.backfill.note)
  } finally {
    sock.ev.off('messages.upsert', onUpsert)
    state.backfill.running = false
    state.backfill.finished = Date.now()
  }
  return state.backfill
}

/* ----------------------------- http ------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)) }
  if (url.pathname === '/health') return json(200, { ok: true, connection: state.connection })
  if (url.pathname === '/status') {
    const { qrPng, ...rest } = state
    return json(200, { ...rest, qrAgeSeconds: state.qrAt ? Math.round((Date.now() - state.qrAt) / 1000) : null, hasQr: !!state.qr })
  }
  if (url.pathname === '/qr') {
    if (!state.qrPng) return json(404, { error: 'no QR yet', connection: state.connection, lastError: state.lastError })
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
    return res.end(state.qrPng)
  }
  if (url.pathname === '/config' && req.method === 'POST') {
    const body = await new Promise((r) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => r(d)) })
    try {
      const { source, target } = JSON.parse(body || '{}')
      if (source) state.source = source.includes('@') ? source : source + '@newsletter'
      if (target) state.target = target.includes('@') ? target : target + '@newsletter'
      saveState()
      note(`config source=${state.source} target=${state.target}`)
      return json(200, { source: state.source, target: state.target })
    } catch (e) { return json(400, { error: e.message }) }
  }
  if (url.pathname === '/backfill' && req.method === 'POST') {
    const body = await new Promise((r) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => r(d)) })
    let n = 77
    try { n = Number(JSON.parse(body || '{}').n) || 77 } catch {}
    backfill(n)
    return json(202, { started: true, want: n })
  }
  if (url.pathname === '/pair') {
    const phone = (url.searchParams.get('phone') || '').replace(/\D/g, '')
    if (!sock || !phone) return json(400, { error: 'need ?phone=<international digits>' })
    try {
      const code = await sock.requestPairingCode(phone)
      state.pairingCode = code
      note('pairing code issued for ' + phone)
      return json(200, { code, phone })
    } catch (e) { return json(500, { error: e.message }) }
  }
  if (url.pathname === '/simulate' && req.method === 'POST') {
    const body = await new Promise((r) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => r(d)) })
    try { return json(200, { out: transform(JSON.parse(body || '{}').caption || '') }) } catch (e) { return json(400, { error: e.message }) }
  }
  return json(404, { error: 'not found' })
})

server.listen(PORT, () => note('listening on ' + PORT))
start()
