import type { Store } from '../db/store'

/**
 * Settings → WhatsApp groups → Reminders. While paused (for a test run, a long stop, or when management asks), Tierra AI
 * sends no reminders: no hourly-report asks and no admin/manager message (hourly/workflow.ts), and no questions about
 * production incidents: the restart reply, the "has it restarted?" question, the incident check, the follow-up and the
 * repeat (stops/workflow.ts). Reports, hourly output posts and incident logging carry on. A reminder due while paused
 * is dropped, not kept for later; once resumed, asks start again from the next report or incident.
 */
export const SETTING_REMINDERS = 'reminders.paused'

export type RemindersState = {
  paused: boolean
  /** When it was last paused or resumed. */
  at: string | null
}

export async function remindersState(store: Pick<Store, 'getSetting'>): Promise<RemindersState> {
  const value = (await store.getSetting(SETTING_REMINDERS)) as Partial<RemindersState> | null | undefined
  return { paused: value?.paused === true, at: typeof value?.at === 'string' ? value.at : null }
}

export async function remindersPaused(store: Pick<Store, 'getSetting'>): Promise<boolean> {
  return (await remindersState(store)).paused
}

export async function setRemindersPaused(store: Pick<Store, 'saveSetting'>, paused: boolean, at: Date, by: string | null): Promise<RemindersState> {
  const state: RemindersState = { paused, at: at.toISOString() }
  await store.saveSetting(SETTING_REMINDERS, state, by)
  return state
}
