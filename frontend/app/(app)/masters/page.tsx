import { redirect } from 'next/navigation'

/** People and roles moved to Settings → People (2026-12-01); old links land there. */
export default function MastersPage() {
  redirect('/settings?view=people')
}
