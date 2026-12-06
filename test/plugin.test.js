const { test, mock } = require('node:test')
const assert = require('node:assert/strict')
// Stub the Telegram client (and geolib) so the test needs no network.
const EventEmitter = require('events')
class Bot extends EventEmitter {
  constructor () { super(); Bot.last = this; this.sent = []; this.sendFail = 0; this.pollFail = 0; this.polling = false; this.starts = 0 }
  isPolling () { return this.polling }
  async startPolling () {
    this.starts++
    this.polling = true
    this._polling = this._polling || {}
    if (this.pollFail > 0) { this.pollFail--; const e = new Error('getaddrinfo EAI_AGAIN api.telegram.org'); this.emit('polling_error', e) }
  }
  async stopPolling () { this.polling = false }
  async sendMessage (c, m) {
    if (this.sendFail > 0) { this.sendFail--; throw new Error('EAI_AGAIN') }
    this.sent.push([c, m])
  }
}

const Module = require('node:module')
const origLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'node-telegram-bot-api') return Bot
  return origLoad.call(this, request, ...rest)
}
const make = require('../index.js')
function mkApp () {
  const subs = []
  return { subs, errors: [], status: [],
    debug () {}, error (m) { this.errors.push(m) }, setPluginStatus (s) { this.status.push(s) },
    on () {}, removeListener () {}, getSelfPath () {},
    subscriptionmanager: { subscribe (sub, un, err, cb) { subs.push(cb) } } }
}
const cfg = { bot: { token: 'x' }, chatids: [1], notifications: [], notificationPath: 'notifications.*', stateFilter: ['alert'] }
const delta = (path, value, ts) => ({ updates: [{ timestamp: ts, values: [{ path, value }] }] })
const tick = async (ms) => { mock.timers.tick(ms); for (let i = 0; i < 20; i++) await Promise.resolve() }

test('dedup + queue retry + polling backoff', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const app = mkApp(); const p = make(app)
  Bot.pollFailInit = 0
  await p.start(cfg, () => {})
  const bot = Bot.last
  const cb = app.subs[0]
  // dedup
  cb(delta('notifications.G', { state: 'alert', message: 'G uit', id: 'a' }, 't1'))
  await tick(0)
  cb(delta('notifications.G', { state: 'alert', message: 'G uit', id: 'a' }, 't2')) // same id: skip
  cb(delta('notifications.G', { state: 'alert', message: 'G uit', id: 'b' }, 't3')) // new id: send
  cb(delta('notifications.G', { state: 'normal', message: 'ok', id: 'b' }, 't4'))
  cb(delta('notifications.G', { state: 'alert', message: 'G uit', id: 'b' }, 't5')) // back into alert: send
  await tick(0)
  assert.deepEqual(bot.sent.map(s => s[1]), ['G uit', 'G uit', 'G uit'])
  // retry
  bot.sendFail = 3
  cb(delta('notifications.H', { state: 'alert', message: 'H', id: 'h' }, 't6'))
  await tick(0)
  assert.equal(bot.sent.length, 3)
  await tick(5000); await tick(10000); await tick(20000)
  assert.deepEqual(bot.sent.at(-1), [1, 'H'])
  // give up after 30 min
  bot.sendFail = 1000
  cb(delta('notifications.I', { state: 'alert', message: 'I', id: 'i' }, 't7'))
  for (let i = 0; i < 40; i++) await tick(120000)
  assert.ok(app.errors.some(e => /Dropping Telegram message/.test(e)))
  // polling backoff
  bot.pollFail = 4
  bot.emit('polling_error', new Error('getaddrinfo EAI_AGAIN api.telegram.org'))
  const starts0 = bot.starts
  for (let i = 0; i < 6; i++) { await tick(300000 / 6) }
  await tick(300000)
  assert.ok(bot.starts > starts0 + 3, 'restarted ' + (bot.starts - starts0))
  assert.equal(bot.polling, true)
  await p.stop()
  mock.timers.reset()
})
