process.env.NTBA_FIX_319 = 1 // or require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api')
const geolib = require('geolib')
const PLUGIN_ID = 'telegram-notifications'
const PLUGIN_NAME = 'Telegram notifications'
// Polling supervisor: never give up, exponential backoff capped at 5 min.
const POLL_BACKOFF_BASE_MS = 5000
const POLL_BACKOFF_CAP_MS = 300000
// A 409 means another getUpdates session is still open; Telegram drops it
// after the ~10 s long poll, so wait at least this long before retrying.
const POLL_409_MIN_MS = 30000
// Errors after the polling had been stable this long restart the backoff.
const POLL_STABLE_MS = 120000
// Outgoing messages are queued and retried with backoff for up to 30 min
// (Starlink / DNS gaps), then dropped.
const SEND_RETRY_BASE_MS = 5000
const SEND_RETRY_CAP_MS = 120000
const SEND_MAX_AGE_MS = 30 * 60 * 1000
const SEND_QUEUE_MAX = 200
var unsubscribes = []
var bot
var chatids
var reconnecting = false
var stopping = false
var pollRetryTimeout = null
var pollBackoffMs = 0
var pollStartedOkAt = 0
var pollErrorSeen = false
var lastPollError = null

// path -> {state, id, message, timestamp} of the last notification seen
var lastNotification = {}

// Pending outgoing messages {chatid, message, firstAt, attempts}, kept at
// module level so a plugin restart does not lose them.
var sendQueue = []
var sendTimer = null
var sendBackoffMs = 0
var sending = false

module.exports = function (app) {
  var plugin = {}

  plugin.id = PLUGIN_ID
  plugin.name = PLUGIN_NAME
  plugin.description =
    'A plugin to send telegram notifications when an event occurs'

  function formatPollingError (error) {
    if (!error) return 'unknown error'
    const status = error.response && error.response.statusCode
    const msg = error.message || String(error)
    return status ? msg + ' (status ' + status + ')' : msg
  }

  function is409Error (error) {
    if (!error) return false
    const status = error.response && error.response.statusCode
    const msg = String((error && error.message) || error || '')
    return (
      status === 409 ||
      /\b409\b/.test(msg) ||
      /terminated by other getUpdates/i.test(msg)
    )
  }

  function isCancellationError (error) {
    const msg = String((error && error.message) || error || '')
    return /polling (stop|restart)|restart after polling error|plugin stop|hard stop|cancelled|canceled/i.test(msg)
  }

  function currentlyPolling () {
    return !!(bot && typeof bot.isPolling === 'function' && bot.isPolling())
  }

  // node-telegram-bot-api 0.51: stopPolling({cancel:true}) cancels the
  // in-flight getUpdates but never sets _abort, so .finally() still
  // schedules the next poll (~interval ms later) while we also startPolling.
  function forceAbortPolling (target) {
    const polling = target && target._polling
    if (!polling) return
    polling._abort = true
    if (polling._pollingTimeout) {
      clearTimeout(polling._pollingTimeout)
      polling._pollingTimeout = null
    }
    polling._lastRequest = null
  }

  async function hardStopPolling (reason) {
    if (!bot) return
    forceAbortPolling(bot)
    try {
      await bot.stopPolling({ cancel: true, reason: reason || 'hard stop' })
    } catch (err) {
      app.debug('hardStopPolling: ' + formatPollingError(err))
    }
    forceAbortPolling(bot)
  }

  function clearPollRetry () {
    if (pollRetryTimeout) {
      clearTimeout(pollRetryTimeout)
      pollRetryTimeout = null
    }
  }

  function scheduleTimeout (fn, delay) {
    clearPollRetry()
    pollRetryTimeout = setTimeout(() => {
      pollRetryTimeout = null
      fn()
    }, delay)
  }

  function nextPollDelay (error) {
    const stable = pollStartedOkAt && Date.now() - pollStartedOkAt > POLL_STABLE_MS
    pollStartedOkAt = 0
    pollBackoffMs = !pollBackoffMs || stable
      ? POLL_BACKOFF_BASE_MS
      : Math.min(pollBackoffMs * 2, POLL_BACKOFF_CAP_MS)
    return is409Error(error) ? Math.max(pollBackoffMs, POLL_409_MIN_MS) : pollBackoffMs
  }

  // One start attempt. node-telegram-bot-api resolves startPolling() after the
  // first getUpdates and emits 'polling_error' (sets pollErrorSeen) when it fails.
  async function tryStartPolling () {
    if (!bot || stopping) return false
    const polling = bot._polling
    if (polling) polling._abort = false
    pollErrorSeen = false
    try {
      await bot.startPolling()
    } catch (error) {
      pollErrorSeen = true
      lastPollError = error
      app.error('Failed to start polling: ' + formatPollingError(error))
    }
    if (stopping || !bot) return false
    const ok = !pollErrorSeen && currentlyPolling()
    if (ok) {
      pollStartedOkAt = Date.now()
      app.debug('Telegram polling started')
      app.setPluginStatus('Running')
    }
    return ok
  }

  // Keeps restarting with exponential backoff (5 s .. 5 min) until polling works.
  function scheduleRestartAfterError (error) {
    if (stopping || reconnecting) return
    forceAbortPolling(bot)
    const delay = nextPollDelay(error)
    app.error('Restarting Telegram polling in ' + Math.round(delay / 1000) + ' s')
    reconnecting = true
    scheduleTimeout(async () => {
      if (stopping || !bot) {
        reconnecting = false
        return
      }
      let ok = false
      try {
        await hardStopPolling('restart after polling error')
        ok = await tryStartPolling()
      } catch (err) {
        lastPollError = err
        app.error('Failed to restart Telegram polling: ' + formatPollingError(err))
      }
      reconnecting = false
      if (!ok && !stopping && bot) {
        app.setPluginStatus('Polling error, retrying')
        scheduleRestartAfterError(lastPollError)
      }
    }, delay)
  }

  // ---- outgoing messages: queue + retry with backoff -------------------

  function isPermanentSendError (error) {
    const status = error && error.response && error.response.statusCode
    // 400 bad request / 401 bad token / 403 blocked / 404: retrying cannot help
    return status === 400 || status === 401 || status === 403 || status === 404
  }

  function scheduleSend (delay) {
    if (sendTimer) return
    sendTimer = setTimeout(() => {
      sendTimer = null
      processSendQueue()
    }, delay)
  }

  async function processSendQueue () {
    if (sending || stopping || !bot) return
    sending = true
    try {
      while (sendQueue.length && bot && !stopping) {
        const item = sendQueue[0]
        if (Date.now() - item.firstAt > SEND_MAX_AGE_MS) {
          app.error('Dropping Telegram message after 30 min of retries: ' + item.message)
          sendQueue.shift()
          continue
        }
        try {
          await bot.sendMessage(item.chatid, item.message)
          sendQueue.shift()
          sendBackoffMs = 0
          if (item.attempts > 0) {
            app.debug('Telegram message delivered after ' + item.attempts + ' retries')
          }
        } catch (error) {
          if (isPermanentSendError(error)) {
            app.error('Telegram sendMessage rejected, dropped: ' + formatPollingError(error))
            sendQueue.shift()
            continue
          }
          item.attempts++
          sendBackoffMs = sendBackoffMs
            ? Math.min(sendBackoffMs * 2, SEND_RETRY_CAP_MS)
            : SEND_RETRY_BASE_MS
          if (item.attempts === 1) {
            app.error('Telegram sendMessage failed, will retry: ' + formatPollingError(error))
          }
          scheduleSend(sendBackoffMs)
          return
        }
      }
    } finally {
      sending = false
    }
  }

  function sameNotification (a, b) {
    if (a.message !== b.message) return false
    if (a.id && b.id) return a.id === b.id
    return a.timestamp === b.timestamp
  }

  plugin.start = async function (options, restartPlugin) {
    plugin.options = options
    chatids = options.chatids
    app.debug('Plugin started. Using chatids: ' + chatids.join(','))
    let token = options.bot.token
    stopping = false
    reconnecting = false
    pollBackoffMs = 0
    pollStartedOkAt = 0
    clearPollRetry()
    // Start getUpdates only after handlers are registered, so a leftover
    // Telegram session can be retried on 409 without missing messages.
    bot = new TelegramBot(token, { polling: false })
    options.notifications.forEach(option => listen(option))

    let localSubscription = {
      context: 'vessels.self', // Get data for all contexts
      subscribe: [
        {
          path: options.notificationPath || 'notifications.buddy.*', // configurable
          policy: 'instant'
        }
      ]
    }

    app.subscriptionmanager.subscribe(
      localSubscription,
      unsubscribes,
      subscriptionError => {
        app.error('Error:' + subscriptionError)
      },
      delta => {
        const stateFilter = options.stateFilter && options.stateFilter.length
          ? options.stateFilter : ['alert', 'warn', 'alarm', 'emergency']
        delta.updates.forEach(u => {
          (u.values || []).forEach(v => {
            const path = v.path
            const value = v.value || {}
            const state = value.state
            const cur = {
              state: state,
              id: value.id,
              message: value.message,
              timestamp: u.timestamp || v.timestamp
            }
            const prev = lastNotification[path]
            lastNotification[path] = cur
            // only send into a filtered state
            if (!stateFilter.includes(state)) return
            // Skip identical repeats: same state and same notification (id, or
            // message+timestamp when the server gives no id). A new id or a
            // changed message/timestamp is a new event and is sent, even if
            // the state stayed 'alert'.
            if (prev && prev.state === state && sameNotification(prev, cur)) {
              app.debug('Duplicate notification %s for %s', state, path)
              return
            }
            const message = String(value.message || path).replace(/Your buddy /, '')
            sendMessage(message)
          })
        })
      }
    )

    bot.on('message', msg => {
      let chatId = msg.chat.id
      chatids = [chatId]

      globalChatId = chatId
      let text = msg.text.toLowerCase()
      app.debug('Message: ' + JSON.stringify(msg))
      app.debug('Options: ' + JSON.stringify(options))
      var reply = ''

      try {
      if (text == 'temp') {
        var element
        try {
          element = app.getSelfPath('environment.outside.temperature')
          app.debug('Temp: ' + JSON.stringify(element))
          reply += 'buiten ' + elementToString(element) + ', '
        } catch (e) {}
        try {
          element = app.getSelfPath(
            'environment.inside.hutachterstuurboord.temperature'
          )
          app.debug('Temp: ' + JSON.stringify(element))
          reply += 'hut stuurboord ' + elementToString(element) + ', '
        } catch (e) {}
        try {
          element = app.getSelfPath(
            'environment.inside.hutachterbakboord.temperature'
          )
          app.debug('Temp: ' + JSON.stringify(element))
          reply += 'hut bakboord ' + elementToString(element) + ', '
        } catch (e) {}
        try {
          element = app.getSelfPath('environment.inside.hutvoor.temperature')
          app.debug('Temp: ' + JSON.stringify(element))
          reply += 'hut voor ' + elementToString(element) + ', '
        } catch (e) {}
        try {
          element = app.getSelfPath('environment.inside.fridge.temperature')
          app.debug('Temp: ' + JSON.stringify(element))
          reply += 'koelkast ' + elementToString(element) + ', '
        } catch (e) {}
        try {
          element = app.getSelfPath('environment.water.temperature')
          app.debug('Temp: ' + JSON.stringify(element))
          reply += 'water ' + elementToString(element)
        } catch (e) {}
      } else if (text == 'humidity') {
        var element
        try {
          element = app.getSelfPath('environment.outside.humidity')
          app.debug('Humidity: ' + JSON.stringify(element))
          reply += 'buiten ' + elementToString(element) + ', '
        } catch (e) {}
        try {
          element = app.getSelfPath('environment.inside.fridge.humidity')
          app.debug('Humidity: ' + JSON.stringify(element))
          reply += 'koelkast ' + elementToString(element) + ', '
        } catch (e) {}
        try {
          element = app.getSelfPath('environment.inside.hutvoor.humidity')
          app.debug('Humidity: ' + JSON.stringify(element))
          reply += 'hut voor ' + elementToString(element) + ', '
        } catch (e) {}
        try {
          element = app.getSelfPath(
            'environment.inside.hutachterbakboord.humidity'
          )
          app.debug('Humidity: ' + JSON.stringify(element))
          reply += 'hut bakboord ' + elementToString(element) + ', '
        } catch (e) {}
        try {
          element = app.getSelfPath(
            'environment.inside.hutachterstuurboord.humidity'
          )
          app.debug('Humidity: ' + JSON.stringify(element))
          reply += 'hut stuurboord ' + elementToString(element)
        } catch (e) {}
      } else if (text == 'buddy') {
        const buddies = app.getSelfPath('notifications.buddy')
        if (typeof buddies != 'undefined') {
          Object.values(buddies).forEach(buddy => {
            reply += buddy.value.message.replace(/Your buddy /, '') + '\n'
          })
        } else {
          reply += 'No buddies nearby\n'
        }
      } else if (text == 'starlink') {
        element = app.getSelfPath('electrical.switches.starlink.state')
        app.debug('Starlink: ' + JSON.stringify(element))
        onoff = elementToString(element)
        reply += 'Starlink power: ' + onoff
        if (onoff == 'on') {
          element = app.getSelfPath('network.providers.starlink.status')
          app.debug('Starlink network status: ' + JSON.stringify(element))
        }
      } else if (text == 'batt') {
        const batteries = app.getSelfPath('electrical.batteries') || {}
        for (const [id, element] of Object.entries(batteries)) {
          try {
            if (
              !element ||
              typeof element !== 'object' ||
              !element.voltage ||
              typeof element.name == 'undefined'
            ) {
              continue
            }
            app.debug('Batt: ' + JSON.stringify(element))
            var prefix = elementName(element) || id + ' '
            prefix += 'battery '
            const soc = element.capacity && element.capacity.stateOfCharge
            if (typeof soc != 'undefined') {
              reply +=
                prefix +
                elementToString(soc, 'stateOfCharge') +
                ', ' +
                elementToString(element.voltage)
            } else {
              reply += prefix + elementToString(element.voltage)
            }
            if (element.current) {
              reply += ', ' + elementToString(element.current)
            }
            reply += '\n'
          } catch (e) {
            app.debug('Batt error ' + id + ': ' + e)
          }
        }
      } else if (text == 'tank') {
        ['freshWater', 'fuel', 'wasteWater'].forEach(type => {
          Object.values(app.getSelfPath(`tanks.${type}`)).forEach(element => {
            app.debug('Tank: ' + JSON.stringify(element));
            const prefix = elementName(element) + '(' + element.type.value + ') tank ';
            reply += prefix + 
            elementToString(element.currentLevel, 'ratio') + ', ' + 
            elementToString(element.currentVolume, 'm3') + '\n';
          });
        });
      } else if (text == 'solar') {
        const solar = app.getSelfPath('electrical.solar') || {}
        for (const [name, element] of Object.entries(solar)) {
          try {
            if (!element || typeof element !== 'object') {
              continue
            }
            app.debug('Name: ' + name + ' element: ' + JSON.stringify(element))
            const parts = []
            if (element.current) {
              parts.push(elementToString(element.current))
            }
            if (element.panelPower) {
              parts.push('power: ' + elementToString(element.panelPower, 'watt'))
            }
            if (element.panelVoltage) {
              parts.push(elementToString(element.panelVoltage))
            }
            const mode = element.chargingMode || element.trackerOperationMode
            if (mode && typeof mode.value != 'undefined') {
              parts.push('charging mode: ' + mode.value)
            }
            if (element.yieldToday && typeof element.yieldToday.value == 'number') {
              parts.push(
                'today: ' + (element.yieldToday.value / 3600).toFixed(0) + ' Wh'
              )
            }
            reply += name + ': ' + parts.join(', ') + '\n'
          } catch (e) {
            app.debug('Solar error ' + name + ': ' + e)
          }
        }
      } else if (text == 'wind') {
        var windDirection
        var windType
        try {
          windDirection = app.getSelfPath('environment.wind.directionTrue')
          windType = 'direction True ground'
        } catch (e) {
          windDirection = app.getSelfPath('environment.wind.angleTrueWater')
          windType = 'angle True water'
        } finally {
          app.debug("Can't get wind angle")
        }

        windDirection['meta']['units'] = 'rad'
        var windSpeed = app.getSelfPath('environment.wind.speedOverGround')
        reply +=
          'Wind ' +
          windType +
          ': ' +
          elementToString(windDirection) +
          ', ' +
          elementToString(windSpeed) +
          '\n'
      } else if (text == 'depth') {
        reply +=
          'Depth: ' +
          elementToString(
            app.getSelfPath('environment.depth.belowTransducer')
          ) +
          '\n'
      } else {
        reply +=
          'Use this chatId in SignalK: ' +
          chatId +
          '\n \
        Temp - Inside temperature\n \
        Tank - Tank information\n \
        Batt - battery states\n \
        Solar - Solar state\n \
        Wind - Wind information\n \
        Humidity - Humidity information\n \
        Depth - Depth information\n \
        Buddy - Nearby buddies\n \
        Starlink - Starlink status'
      }
      } catch (e) {
        app.error('Telegram command failed: ' + e)
        if (reply == '') {
          reply = 'Error handling ' + text
        }
      }

      sendMessage(reply, text)
      //type other code here
    })

    bot.on('polling_error', error => {
      if (stopping || isCancellationError(error)) {
        app.debug('Polling error ignored: ' + formatPollingError(error))
        return
      }
      pollErrorSeen = true
      lastPollError = error
      // Any error: abort this loop at once (or .finally() keeps polling and
      // stacks sessions) and let the supervisor restart with backoff.
      forceAbortPolling(bot)
      if (reconnecting) {
        // a restart attempt is in flight; it checks pollErrorSeen itself
        app.debug('Polling error during restart: ' + formatPollingError(error))
        return
      }
      app.error('Polling error occurred: ' + formatPollingError(error))
      app.setPluginStatus('Polling error, retrying')
      scheduleRestartAfterError(error)
    })
    const started = await tryStartPolling()
    if (!started && !stopping && !reconnecting) {
      app.setPluginStatus('Polling error, retrying')
      scheduleRestartAfterError(lastPollError)
    }
    // Messages queued before a plugin restart go out now.
    processSendQueue()
  }

  function elementName (element) {
    if (typeof element.name != 'undefined') {
      let name = element.name.value
      app.debug('name: ' + name)
      return name + ' '
    } else {
      return ''
    }
  }

  function elementToString (object, type) {
    if (!object || typeof object.value == 'undefined') {
      return ''
    }
    app.debug('type: ' + type + ' object: ' + JSON.stringify(object))
    var units = type
    if (typeof units == 'undefined' && object.meta && object.meta.units) {
      units = object.meta.units
    }
    var value = object.value
    if (typeof units == 'undefined' && (value == 0 || value == 1)) {
      units = 'bool'
    }
    app.debug('units: ' + units + ' value: ' + value)

    switch (units) {
      case 'K':
        return (value - 273.15).toFixed(1) + '°C'
        break
      case 'rad':
        return (value * 57.2958).toFixed(0) + '°T'
        break
      case 'm/s':
        return (value * 1.94384).toFixed(1) + 'kn'
        break
      case 'm':
        return value.toFixed(1) + 'm'
        break
      case 'stateOfCharge':
        return (value * 100).toFixed(0) + '%'
        break
      case 'ratio':
        return (value * 100).toFixed(1) + '%'
        break
      case 'ration':
        return (value * 100).toFixed(1) + '%'
        break
      case 'V':
        return value.toFixed(1) + 'v'
        break
      case 'A':
        return Number(value).toFixed(1) + 'A'
        break
      case 'm3':
        return 'liter: ' + (value * 1000).toFixed(0)
        break
      case 'watt':
      case 'W':
        return value + ' Watt'
        break
      case 'chargingMode':
        return 'charging mode: ' + value
        break
      case 'bool':
        if (value == 1) {
          return 'on'
        } else if (value == 0) {
          return 'off'
        }
        break
      default:
        return value
    }
  }

  function listen (option) {
    let _notify = function (event) {
      sendMessage('[NOTIFICATION] ' + option.message)
    }

    app.on(option.event, _notify)
    unsubscribes.push(() => {
      app.removeListener(option.event, _notify)
    })
  }

  function addElement (ElementList, element) {
    let newList = Object.assign(ElementList, element)
    return newList
  }

  function sendMessage (message, text) {
    app.debug('Message: %s text: %s', message, text)
    if (message == '') {
      message = 'No info for ' + text
    }
    ;(chatids || []).forEach(chatid => {
      app.debug('Queueing ' + chatid + ': ' + message)
      if (sendQueue.length >= SEND_QUEUE_MAX) {
        const dropped = sendQueue.shift()
        app.error('Telegram queue full, dropped oldest: ' + dropped.message)
      }
      sendQueue.push({ chatid: chatid, message: message, firstAt: Date.now(), attempts: 0 })
    })
    processSendQueue()
  }

  plugin.stop = async function () {
    stopping = true
    reconnecting = false
    clearPollRetry()
    if (sendTimer) {
      clearTimeout(sendTimer)
      sendTimer = null
    }
    sending = false
    if (bot) {
      try {
        bot.removeAllListeners()
      } catch (err) {
        app.debug('Error removing bot listeners: ' + err)
      }
      await hardStopPolling('plugin stop')
      app.debug('Bot polling stopped')
      bot = null
    }
    unsubscribes.forEach(f => f())
    unsubscribes = []
    app.setPluginStatus('Stopped')
    app.debug('Plugin stopped')
  }

  plugin.schema = {
    title: PLUGIN_NAME,
    type: 'object',
    properties: {
      bot: {
        type: 'object',
        required: ['token'],
        properties: {
          token: {
            type: 'string',
            title: 'Telegram Bot Token'
          }
        }
      },
      chatids: {
        type: 'array',
        title: 'Chat ids to receive messages',
        required: ['chatids'],
        items: {
          type: 'number',
          title: 'Chat id'
        }
      },
      notificationPath: {
        type: 'string',
        title: 'Signal K notification path pattern to forward',
        default: 'notifications.buddy.*'
      },
      stateFilter: {
        type: 'array',
        title: 'Forward only these notification states (sent on change into state)',
        uniqueItems: true,
        items: { type: 'string', enum: ['nominal', 'normal', 'alert', 'warn', 'alarm', 'emergency'] },
        default: ['alert', 'warn', 'alarm', 'emergency']
      },
      notifications: {
        type: 'array',
        title: 'notifications',
        items: {
          type: 'object',
          properties: {
            event: {
              type: 'string',
              title: 'event'
            },
            message: {
              type: 'string',
              title: 'message'
            }
          }
        }
      }
    }
  }

  return plugin
}
