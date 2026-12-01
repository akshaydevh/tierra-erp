import { Tabs } from '@/components/tabs'
import { api } from '@/lib/api'
import { first, oneOf, type SearchParams } from '@/lib/query'
import type { Me } from '@/lib/types'
import { SettingsPanel } from './settings-panel'
import { SETTINGS_TABS, SETTINGS_VIEWS } from './views'

export default async function SettingsPage({ searchParams }: { searchParams: SearchParams }) {
  const { user } = await api<{ user: Me }>('/api/auth/me')
  const view = oneOf(first((await searchParams).view), SETTINGS_VIEWS, 'whatsapp')
  return (
    <div className="settings">
      <Tabs label="Settings" options={SETTINGS_TABS} active={view} param="view" path="/settings" query={{ view }} />
      <SettingsPanel me={user} view={view} />
    </div>
  )
}
