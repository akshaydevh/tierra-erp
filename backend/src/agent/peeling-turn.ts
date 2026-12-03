import { hasProcess } from '../domain/group-processes'
import { isPeelingDone, isPeelingQuestion, peelingReply } from '../peeling/brief'
import { isNotImported } from '../queries/meta'
import type { IncomingMessage } from '../whatsapp/parse'
import { PEELING_BRIEF_PURPOSE } from '../workflows/peeling-brief'
import type { AgentDeps } from './deps'
import { knownGroup } from './groups'
import { sendBotText } from './outbox'

/** What the bot says when it is called in a peeling-only group about something else. */
export const PEELING_GROUP_HELP =
  'In this group I share peeling figures. Ask "Tierra Bot, peeling status", "Tierra Bot, infeed today" or "Tierra Bot, peeling yesterday", and the peeling brief is posted here each time the figures change while peeling is on.'

/**
 * A group turn in a group that takes the peeling brief. Like any group turn it only gets here when the bot was called:
 * named ("Tierra Bot, peeling status?", "hey Tierra"), @mentioned, or replied to (whatsapp/parse.ts, audienceFor).
 * - "Peeling completed" gets no answer here: the daily report follows (workflows/peeling-report.ts, from the webhook);
 * - a peeling question gets the brief for the day asked (today unless it names one);
 * - in a group linked to no customer (Administration), anything else gets one line on what the bot does here, and no
 *   "link this group" task: it is an internal group, not a customer waiting to be linked. A reply to a brief is a
 *   peeling question when it asks something ("and yesterday?"); one that asks nothing ("ok", "thanks") is left alone.
 * Undefined: not a peeling group, or a customer group's other questions, which go on as usual.
 */
export async function peelingGroupTurn(deps: AgentDeps, message: IncomingMessage, text: string): Promise<string | null | undefined> {
  const group = await knownGroup(deps, message.remoteJid)
  if (!hasProcess(group, 'peeling_brief')) return undefined
  if (isPeelingDone(text)) return null
  const quoted = message.quotedId ? await deps.store.findMessage(message.quotedId) : null
  const onBrief = quoted?.purpose === PEELING_BRIEF_PURPOSE
  // "and yesterday?" in reply to a brief is a peeling question too
  if (isPeelingQuestion(text) || (onBrief && text.includes('?'))) {
    try {
      return sendBotText(deps, message, await peelingReply(deps.sapSql, text, deps.now()))
    } catch (error) {
      if (!isNotImported(error)) throw error
      return sendBotText(deps, message, 'Peeling figures are not available yet: the peeling scale has not sent any weighments.')
    }
  }
  if (group.partyGroupId) return undefined
  if (onBrief) return null
  // with "Agent enabled" the agent answers everything else
  if (hasProcess(group, 'agent')) return undefined
  return sendBotText(deps, message, PEELING_GROUP_HELP)
}
