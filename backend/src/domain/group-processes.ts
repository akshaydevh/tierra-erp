// Plant processes a WhatsApp group can take part in, chosen per group in Settings → WhatsApp groups.
// A group whose processes were never saved (null) gets the defaults: the TIERRA ADMINISTRATION group, where the
// peeling shed has always posted its figures, gets the peeling brief.

export const GROUP_PROCESSES = [
  {
    id: 'peeling_brief',
    label: 'Peeling brief',
    description: 'While peeling is on, Tierra Bot posts the day so far each time the figures change: infeed, peel waste, stem, unmatured, and the infeed peeled by male and female peelers (kg). Anyone in the group can ask for peeling figures by naming Tierra Bot.',
  },
] as const

export type GroupProcessId = (typeof GROUP_PROCESSES)[number]['id']

export const GROUP_PROCESS_IDS: readonly GroupProcessId[] = GROUP_PROCESSES.map((process) => process.id)

export function isGroupProcess(value: string): value is GroupProcessId {
  return (GROUP_PROCESS_IDS as readonly string[]).includes(value)
}

/** The group the peeling brief goes to when nobody has chosen: its WhatsApp subject names Administration. */
const ADMINISTRATION = /\badministration\b/i

/** The processes a group takes part in: what was saved, or (never saved) the defaults for its subject. */
export function groupProcesses(group: { subject: string | null; processes: string[] | null } | null | undefined): GroupProcessId[] {
  if (!group) return []
  if (group.processes) return group.processes.filter(isGroupProcess)
  return group.subject && ADMINISTRATION.test(group.subject) ? ['peeling_brief'] : []
}

export function hasProcess(group: { subject: string | null; processes: string[] | null } | null | undefined, process: GroupProcessId): boolean {
  return groupProcesses(group).includes(process)
}
