import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FAST_TICK_MS, REMINDER_TICK_MS, startPushTicks } from '../src/pushTicks.mjs'

// The in-process push ticks (PUSH_TICKS_IN_PROCESS): a fake schedule records
// each timer so a test can fire it by hand; nothing waits on a real clock.

function fakeTimers() {
  const timers = []
  const schedule = (fn, ms) => {
    const timer = { fn, ms, unrefed: false, cancelled: false, unref() { this.unrefed = true } }
    timers.push(timer)
    return timer
  }
  const cancel = (timer) => {
    timer.cancelled = true
  }
  return { timers, schedule, cancel }
}

function fakeLog() {
  const lines = { log: [], error: [] }
  return { lines, log: { log: (...args) => lines.log.push(args.join(' ')), error: (...args) => lines.error.push(args.join(' ')) } }
}

test('the fast tick runs every minute and the reminder run every 5 minutes, as the pg_cron jobs did', () => {
  assert.equal(FAST_TICK_MS, 60_000)
  assert.equal(REMINDER_TICK_MS, 300_000)
  const { timers, schedule, cancel } = fakeTimers()
  const { lines, log } = fakeLog()
  startPushTicks({ ticks: { runFastTick: async () => {}, runReminderTick: async () => {} }, schedule, cancel, log })
  assert.deepEqual(timers.map((t) => t.ms), [60_000, 300_000])
  assert.ok(timers.every((t) => t.unrefed), 'the timers never hold the process open')
  assert.deepEqual(lines.log, ['[push] in-process ticks on: the fast tick every 60 s, the reminder run every 300 s'])
})

test('each tick is called with the label its warnings carry', async () => {
  const { timers, schedule, cancel } = fakeTimers()
  const calls = []
  startPushTicks({
    ticks: { runFastTick: async (o) => calls.push(['fast', o]), runReminderTick: async (o) => calls.push(['reminders', o]) },
    schedule,
    cancel,
    log: fakeLog().log,
  })
  await timers[0].fn()
  await timers[1].fn()
  assert.deepEqual(calls, [
    ['fast', { source: '[push] in-process fast tick' }],
    ['reminders', { source: '[push] in-process reminder run' }],
  ])
})

test('a tick still running when its turn comes again is skipped, not stacked, and the other tick is not held up', async () => {
  const { timers, schedule, cancel } = fakeTimers()
  let release
  let reminderRuns = 0
  let fastRuns = 0
  startPushTicks({
    ticks: {
      runFastTick: async () => {
        fastRuns += 1
      },
      // Only the first run is held open; later runs end at once.
      runReminderTick: () => {
        reminderRuns += 1
        if (reminderRuns > 1) return Promise.resolve()
        return new Promise((resolve) => {
          release = resolve
        })
      },
    },
    schedule,
    cancel,
    log: fakeLog().log,
  })
  const first = timers[1].fn()
  await timers[1].fn()
  assert.equal(reminderRuns, 1, 'the second turn found the first still running')
  await timers[0].fn()
  assert.equal(fastRuns, 1, 'the fast tick has its own turn')
  release()
  await first
  await timers[1].fn()
  assert.equal(reminderRuns, 2, 'once the first run ends, the next turn runs')
})

test('a tick that throws is logged with its label and runs again on its next turn', async () => {
  const { timers, schedule, cancel } = fakeTimers()
  const { lines, log } = fakeLog()
  let runs = 0
  startPushTicks({
    ticks: {
      runFastTick: async () => {
        runs += 1
        if (runs === 1) throw new Error('fetch failed')
      },
      runReminderTick: async () => {},
    },
    schedule,
    cancel,
    log,
  })
  await timers[0].fn()
  await timers[0].fn()
  assert.equal(runs, 2)
  assert.deepEqual(lines.error, ['[push] in-process fast tick: fetch failed'])
})

test('the stop function cancels both timers', () => {
  const { timers, schedule, cancel } = fakeTimers()
  const stop = startPushTicks({ ticks: { runFastTick: async () => {}, runReminderTick: async () => {} }, schedule, cancel, log: fakeLog().log })
  stop()
  assert.ok(timers.every((t) => t.cancelled))
})
