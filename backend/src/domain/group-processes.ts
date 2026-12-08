// Plant processes a WhatsApp group can take part in, chosen per group in Settings → WhatsApp groups.
// A group whose processes were never saved (null) gets the defaults: the TIERRA ADMINISTRATION group, where the
// peeling shed has always posted its figures, gets the peeling brief; the Qc Dept group, where QC posts its caliper
// photos, gets the thickness readings. The thickness report and production incidents have no default: someone picks the
// group (production incidents post in the group they watch, so they start only when someone turns them on).

export const GROUP_PROCESSES = [
  {
    id: 'peeling_brief',
    label: 'Peeling brief',
    description: 'While peeling is on, Tierra AI posts the day so far each time the figures change: infeed, peel waste, stem, unmatured, and the infeed peeled by male and female peelers (kg). When someone here says peeling is completed, and 15 minutes after the weighing PC is switched off, it posts the day\'s peeling report. Anyone in the group can ask for peeling figures by naming Tierra AI.',
  },
  {
    id: 'agent',
    label: 'Agent enabled',
    description: 'Tierra AI answers here when someone calls it (names it, @mentions it or replies to it). A member with a Tierra account gets the same answers as in a direct chat, limited to their role, and everyone in the group sees the reply. Members without an account get no business data. No effect in a group linked to a customer.',
  },
  {
    id: 'thickness_watch',
    label: 'Thickness readings (QC)',
    description: 'Tierra AI saves the day\'s "Thickness for …" targets posted here and reads every RM / FG caliper album: the value in each photo, the average and the SD. It posts nothing in this group.',
  },
  {
    id: 'production_stops',
    label: 'Production incidents',
    description: 'Tierra AI logs the production incidents posted here. Stops of the line ("Production stopped") and of a packing machine ("P2 stopped"): on the restart it replies with how long it was stopped, tagging whoever posted the stop and the restart, and asks for the reason and what was rectified; when all three are in it posts "Stop logged". A stop with no restart after 60 min gets one question. Other incidents (air leaks, weight, sealing, print, machine faults, late starts, metal detected, clusters, ripened or oily chips, pouches dumped, chips held in bulk bags): 15 min after the post it asks whoever posted it for whatever is missing of the reason and what was done. Answers are replies to its message; vague ones ("issue", "rectified", "corrective action initiated") get a pointed question, an unanswered one is asked again after 30 min, at most 3 times each. A power failure is kept with the time stopped and no question: a stop gets one line, "Power failure logged". Pause reminders (above) stops every question; incidents are still logged.',
  },
  {
    id: 'production_hourly',
    label: 'Hourly production reports',
    description: 'Tierra AI reads the hourly "Production report" posted here and sends each hour\'s output to the hourly output group. From "Production started" (here or in the production incidents group) until a report closes the run ("to 11:45 pm"), a report is due every hour: 65 min with no report, Tierra AI asks here, tagging who posted the last one (again every 65 min, 3 times at most); at 75 min it tags the admin and the manager here. Once every product of the latest report is posted as completed ("P3 Let\'s Try 54g completed"), it waits for the next report or "Production started" instead. Pause reminders (above) stops the asks and the admin/manager message; reports are still read and posted.',
  },
  {
    id: 'production_hourly_report',
    label: 'Hourly output report',
    description: 'Each hourly production report read from the production group is posted here as a table of the run so far: a row per report with the kg packed, in bulk bags and in all since the report before it, then the shift total and kg per hour. The latest hour\'s packed kg is in bold; bulk bags QC gave a reason for (⚠️) and QC\'s notes (📝) follow the table.',
  },
  {
    id: 'thickness_report',
    label: 'Thickness SD report',
    description: 'Each thickness check read from the QC group is posted here: the readings, average, SD, how many slices are outside the band and the share expected off-band. The admin gets a DM when more than 5% of slices are expected off-band.',
  },
] as const

export type GroupProcessId = (typeof GROUP_PROCESSES)[number]['id']

export const GROUP_PROCESS_IDS: readonly GroupProcessId[] = GROUP_PROCESSES.map((process) => process.id)

export function isGroupProcess(value: string): value is GroupProcessId {
  return (GROUP_PROCESS_IDS as readonly string[]).includes(value)
}

/** The group the peeling brief goes to when nobody has chosen: its WhatsApp subject names Administration. */
const ADMINISTRATION = /\badministration\b/i
/** The group QC posts thickness albums in ("Qc Dept Tierra"). */
const QC_DEPT = /\bqc\s*dept\b/i

/** The processes a group takes part in: what was saved, or (never saved) the defaults for its subject. */
export function groupProcesses(group: { subject: string | null; processes: string[] | null } | null | undefined): GroupProcessId[] {
  if (!group) return []
  if (group.processes) return group.processes.filter(isGroupProcess)
  if (!group.subject) return []
  if (ADMINISTRATION.test(group.subject)) return ['peeling_brief']
  if (QC_DEPT.test(group.subject)) return ['thickness_watch']
  return []
}

export function hasProcess(group: { subject: string | null; processes: string[] | null } | null | undefined, process: GroupProcessId): boolean {
  return groupProcesses(group).includes(process)
}
