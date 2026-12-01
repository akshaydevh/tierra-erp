// The Settings tabs (?view=…). Kept apart from the client panels so the server page can read them.

export const SETTINGS_VIEWS = ['whatsapp', 'people', 'groups', 'customers'] as const
export type SettingsView = (typeof SETTINGS_VIEWS)[number]

export const SETTINGS_TABS: Array<{ key: SettingsView; label: string }> = [
  { key: 'whatsapp', label: 'WhatsApp' },
  { key: 'people', label: 'People' },
  { key: 'groups', label: 'WhatsApp groups' },
  { key: 'customers', label: 'Customers' },
]
