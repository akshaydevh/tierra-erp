import type { ExpectStatic } from 'vitest'
import type { ProductionStop, ProductionStopStore } from '../stops/store'

const QC = 'qc@g.us'
const OTHER = 'other@g.us'
const ANJALI = '919800000011@s.whatsapp.net'
const VISHNU = '919800000012@s.whatsapp.net'

const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 8, minute))

export function stopRow(id: string, minute: number, overrides: Partial<ProductionStop> = {}): ProductionStop {
  return {
    id,
    groupJid: QC,
    kind: 'production_stop',
    machine: null,
    istDate: '2026-12-03',
    status: 'open',
    stoppedAt: at(minute),
    stopMessageId: `m-${id}`,
    stopText: 'Production stopped',
    stoppedByJid: ANJALI,
    stoppedByName: 'Anjali Suresh',
    cause: null,
    causeSource: null,
    causeMessageId: null,
    causeByJid: null,
    causeClear: null,
    causeCategory: null,
    causeAsks: 0,
    restartedAt: null,
    restartMessageId: null,
    restartText: null,
    restartedByJid: null,
    restartedByName: null,
    minutes: null,
    fix: null,
    fixMessageId: null,
    fixByJid: null,
    fixClear: null,
    fixAsks: 0,
    loggedAt: null,
    lastQuestion: null,
    askedAt: null,
    remindedAt: null,
    closedAt: null,
    ...overrides,
  }
}

/** The behaviour both production stop stores share (memory in unit tests, Postgres in pg tests). */
export async function productionStopStoreContract(store: ProductionStopStore, expect: ExpectStatic): Promise<void> {
  expect(await store.latestStop(QC)).toBeNull()
  expect(await store.createStop(stopRow('ps-1', 0, { cause: 'power failure', causeSource: 'stop_post', causeMessageId: 'm-ps-1', causeByJid: ANJALI }))).toBe(true)
  // the same stop post again (a webhook sent twice)
  expect(await store.createStop(stopRow('ps-1', 0))).toBe(false)
  expect(await store.createStop(stopRow('ps-other-id', 0, { stopMessageId: 'm-ps-1' }))).toBe(false)
  expect(await store.getStop('ps-1')).toEqual(
    stopRow('ps-1', 0, { cause: 'power failure', causeSource: 'stop_post', causeMessageId: 'm-ps-1', causeByJid: ANJALI }),
  )
  expect((await store.stopByMessage('m-ps-1'))?.id).toBe('ps-1')
  expect(await store.stopByMessage('nope')).toBeNull()

  // the group's latest stop, open or not; another group's do not count
  await store.createStop(stopRow('ps-2', 30))
  await store.createStop(stopRow('ps-x', 50, { groupJid: OTHER }))
  expect((await store.latestStop(QC))?.id).toBe('ps-2')
  expect((await store.latestStop(OTHER))?.id).toBe('ps-x')

  // incidents of other kinds and machines are kept apart; an incident's reason, fix and log can come with its post
  const leak = stopRow('pi-1', 40, {
    kind: 'air_leak',
    machine: 'P2',
    status: 'reported',
    stopText: 'Airleak observed in P2',
    fix: 'replaced the jaw heater',
    fixMessageId: 'm-pi-1',
    fixByJid: ANJALI,
    loggedAt: at(41),
  })
  await store.createStop(leak)
  await store.createStop(stopRow('pm-1', 45, { kind: 'machine_stop', machine: 'P1', stopText: 'P1 stopped' }))
  expect(await store.getStop('pi-1')).toEqual(leak)
  expect((await store.latestStop(QC))?.id).toBe('ps-2')
  expect((await store.latestStop(QC, 'air_leak', 'P2'))?.id).toBe('pi-1')
  expect(await store.latestStop(QC, 'air_leak', null)).toBeNull()
  expect((await store.latestStop(QC, 'machine_stop', 'P1'))?.id).toBe('pm-1')
  // posted, restarted or asked about since then, newest post first; another group's do not count
  expect((await store.recentStops(QC, at(35))).map((row) => row.id)).toEqual(['pm-1', 'pi-1'])
  expect((await store.recentStops(QC, at(0))).map((row) => row.id)).toEqual(['pm-1', 'pi-1', 'ps-2', 'ps-1'])
  await store.saveStop({ ...stopRow('ps-1', 0, { cause: 'power failure', causeSource: 'stop_post', causeMessageId: 'm-ps-1', causeByJid: ANJALI }), askedAt: at(50) })
  expect((await store.recentStops(QC, at(35))).map((row) => row.id)).toEqual(['pm-1', 'pi-1', 'ps-1'])

  // a restart claims an open stop once
  const restart = {
    restartedAt: at(55),
    restartMessageId: 'm-restart',
    restartText: 'Restarted after resetting slicer',
    restartedByJid: VISHNU,
    restartedByName: 'Vishnupriya',
    minutes: 25,
    fix: 'resetting slicer',
    fixMessageId: 'm-restart',
    fixByJid: VISHNU,
    closedAt: at(55),
  }
  expect(await store.claimRestart('ps-2', restart)).toBe(true)
  expect(await store.claimRestart('ps-2', { ...restart, restartMessageId: 'm-restart-2' })).toBe(false)
  expect(await store.claimRestart('missing', restart)).toBe(false)
  expect(await store.getStop('ps-2')).toEqual(stopRow('ps-2', 30, { ...restart, status: 'restarted' }))

  // saveStop writes every field that can change
  const saved = stopRow('ps-2', 30, {
    ...restart,
    status: 'restarted',
    cause: 'slicer block',
    causeSource: 'reply',
    causeMessageId: 'm-answer',
    causeByJid: VISHNU,
    causeClear: true,
    causeCategory: 'slicer',
    causeAsks: 2,
    minutes: 12.5,
    fixClear: false,
    fixAsks: 1,
    loggedAt: at(58),
    lastQuestion: 'fix',
    askedAt: at(57),
    remindedAt: at(31),
  })
  await store.saveStop(saved)
  expect(await store.getStop('ps-2')).toEqual(saved)
  await store.saveStop({ ...saved, status: 'superseded', fix: null, fixMessageId: null, fixByJid: null, fixClear: null, loggedAt: null, lastQuestion: null, askedAt: null, remindedAt: null })
  expect(await store.getStop('ps-2')).toMatchObject({ status: 'superseded', fix: null, fixClear: null, loggedAt: null, lastQuestion: null, askedAt: null, remindedAt: null, minutes: 12.5, causeAsks: 2 })
  // saving a stop that was never created does nothing
  await store.saveStop(stopRow('ps-ghost', 0))
  expect(await store.getStop('ps-ghost')).toBeNull()
}
