export const TIERRA_HEADER = '> 🧞‍♂️ Tierra AI:'
/** The header until 2026-12-03: messages sent with it (stored, quoted, or echoed late) are still the bot's own. */
export const OLD_TIERRA_HEADER = '> 🧞‍♂️ Tierra Bot:'

/** Whether a text starts with the bot's header, the current one or the old one. */
export function hasTierraHeader(text: string | null | undefined): boolean {
  const trimmed = text?.trim() ?? ''
  return trimmed.startsWith(TIERRA_HEADER) || trimmed.startsWith(OLD_TIERRA_HEADER)
}

export function isBotEcho(text: string | null | undefined): boolean {
  return hasTierraHeader(text)
}
