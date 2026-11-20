process.env.NTBA_FIX_319 = 1 // or require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api')
const geolib = require('geolib')
const PLUGIN_ID = 'telegram-notifications'
const PLUGIN_NAME = 'Telegram notifications'
const POLL_409_RETRY_MS = 60000
const POLL_ERROR_RESTART_MS = 60000
const POLL_409_MAX_RETRIES = 3
var unsubscribes = []
var bot
var chatids
var reconnecting = false
var stopping = false
var pollRetryTimeout = null

var buddiesState = {}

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
    return /polling (stop|restart)|cancelled|canceled/i.test(msg)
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

  async function startPollingWithRetry (attempt) {
    attempt = attempt || 0
    if (!bot || stopping) return false
    if (currentlyPolling()) {
      app.debug('startPolling skipped: already polling')
      return true
    }
    reconnecting = true
    const polling = bot._polling
    if (polling) polling._abort = false
    try {
      await bot.startPolling()
      reconnecting = false
      if (currentlyPolling()) {
        app.debug('Telegram polling started')
        app.setPluginStatus('Running')
        return true
      }
      app.debug('startPolling resolved but bot.isPolling() is false')
    } catch (error) {
      app.error('Failed to start polling: ' + formatPollingError(error))
      if (!stopping && is409Error(error) && attempt < POLL_409_MAX_RETRIES) {
        const next = attempt + 1
        app.debug(
          '409 on startPolling, retry ' +
            next +
            '/' +
            POLL_409_MAX_RETRIES +
            ' in ' +
            POLL_409_RETRY_MS +
            ' ms'
        )
        await new Promise(resolve => {
          scheduleTimeout(() => resolve(), POLL_409_RETRY_MS)
        })
        if (stopping || !bot) {
          reconnecting = false
          return false
        }
        reconnecting = false
        return startPollingWithRetry(next)
      }
    }
    reconnecting = false
    return currentlyPolling()
  }

  function scheduleRestartAfterError (error) {
    if (stopping || reconnecting) return
    const delay = is409Error(error) ? POLL_409_RETRY_MS : POLL_ERROR_RESTART_MS
    app.debug('Restarting Telegram polling in ' + delay + ' ms')
    reconnecting = true
    scheduleTimeout(async () => {
      if (stopping || !bot) {
        reconnecting = false
        return
      }
      try {
        await hardStopPolling('restart after polling error')
        const ok = await startPollingWithRetry(0)
        if (!ok && !stopping) {
          app.error('Failed to restart Telegram polling')
          app.setPluginStatus('Polling error')
        }
      } catch (err) {
        reconnecting = false
        app.error('Failed to restart Telegram polling: ' + formatPollingError(err))
        app.setPluginStatus('Polling error')
      }
    }, delay)
  }

  plugin.start = async function (options, restartPlugin) {
    plugin.options = options
    chatids = options.chatids
    app.debug('Plugin started. Using chatids: ' + chatids.join(','))
    let token = options.bot.token
    stopping = false
    reconnecting = false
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
            const prev = buddiesState[path]
            buddiesState[path] = state
            // only send on a state change into a filtered state
            if (!stateFilter.includes(state)) return
            if (prev === state) {
              app.debug('Duplicate state %s for %s', state, path)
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
      // 409: another getUpdates owns this token. Abort THIS loop immediately
      // or .finally() keeps polling and we stack more TLS sessions.
      if (is409Error(error)) {
        forceAbortPolling(bot)
        app.error('Polling error occurred: ' + formatPollingError(error))
        app.setPluginStatus('Polling error')
        if (!reconnecting) scheduleRestartAfterError(error)
        return
      }
      if (reconnecting) {
        app.debug('Polling error ignored (reconnect in progress): ' + formatPollingError(error))
        return
      }
      app.error('Polling error occurred: ' + formatPollingError(error))
      app.setPluginStatus('Polling error')
      scheduleRestartAfterError(error)
    })
    const started = await startPollingWithRetry(0)
    if (started) {
      app.setPluginStatus('Running')
    } else {
      app.setPluginStatus('Polling error')
    }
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
    chatids.forEach(chatid => {
      app.debug('Sending ' + chatid + ': ' + message)
      bot.sendMessage(chatid, message)
    })
  }

  plugin.stop = async function () {
    stopping = true
    reconnecting = false
    clearPollRetry()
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
