import {
  Activity,
  AlertTriangle,
  Bell,
  Boxes,
  Cable,
  Database,
  Gauge,
  KeyRound,
  LayoutDashboard,
  Network,
  Route,
  ScrollText,
  Server,
  Settings,
  Siren,
  Star,
  Terminal,
  TrendingUp,
  Users,
  Workflow,
  Wrench,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

/** The console's own navigation, mirrored so the page cannot promise a view
 *  that does not exist. `ready: false` is shown as "soon", exactly as the
 *  sidebar shows it — the alternative is a page that oversells the product and
 *  is found out on the first click. Kept in step with
 *  apps/web/src/components/NavigationSidebar.tsx by hand; it is a short list
 *  and importing a client component with hooks would drag the store in too. */
export interface View {
  label: string
  icon: LucideIcon
  ready?: boolean
}

export const VIEW_GROUPS: { title: string; items: View[] }[] = [
  {
    title: 'Workspace',
    items: [
      { label: 'Overview', icon: LayoutDashboard, ready: true },
      { label: 'Live Console', icon: Terminal, ready: true },
      { label: 'Log Explorer', icon: ScrollText, ready: true },
      { label: 'API Endpoints', icon: Route, ready: true },
      { label: 'MCP Tools', icon: Wrench, ready: true },
      { label: 'WebSockets', icon: Cable, ready: true },
      { label: 'Request Traces', icon: Network },
    ],
  },
  {
    title: 'Intelligence',
    items: [
      { label: 'Error Intelligence', icon: AlertTriangle, ready: true },
      { label: 'Performance', icon: Gauge, ready: true },
      { label: 'Traffic Analytics', icon: TrendingUp, ready: true },
      { label: 'Anomalies', icon: Activity },
      { label: 'Incidents', icon: Siren },
    ],
  },
  {
    title: 'Infrastructure',
    items: [
      { label: 'Applications', icon: Boxes, ready: true },
      { label: 'Services', icon: Workflow, ready: true },
      { label: 'Instances', icon: Server, ready: true },
      { label: 'Environments', icon: Network, ready: true },
      { label: 'Data Sources', icon: Database },
    ],
  },
  {
    title: 'Management',
    items: [
      { label: 'Alerts', icon: Bell },
      { label: 'Saved Queries', icon: Star, ready: true },
      { label: 'API Keys', icon: KeyRound, ready: true },
      { label: 'Users & Permissions', icon: Users },
      { label: 'Settings', icon: Settings, ready: true },
    ],
  },
]

export const READY_COUNT = VIEW_GROUPS.flatMap((g) => g.items).filter((v) => v.ready).length
export const TOTAL_COUNT = VIEW_GROUPS.flatMap((g) => g.items).length
