'use client'

import { useState, useTransition } from 'react'
import Box from '@mui/material/Box'
import MenuItem from '@mui/material/MenuItem'
import Select from '@mui/material/Select'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { LEVELS, type ServiceLevels as Levels } from '@logguber/shared'
import { setServiceLevelsAction } from '../app/actions'
import { C, MONO } from '../lib/tokens'
import { Panel } from './Panel'

/**
 * Per service, the levels every host of it follows: what it sends to LogerHUB and what it
 * prints. A level set here wins over the host's own settings; "set on the host" hands it
 * back. Connected clients get a change within a second.
 */
export function ServiceLevelsPanel() {
  const { data } = useQuery<{ services: string[]; levels: Record<string, Levels> }>({
    queryKey: ['service-levels'],
    queryFn: async () => {
      const res = await fetch('/api/service-levels')
      if (!res.ok) throw new Error(String(res.status))
      return res.json()
    },
  })
  const services = data?.services ?? []
  return (
    <Panel title="Log levels" hint="set here, every host of the service follows; wins over the host's own settings" flush minHeight={0}>
      {services.length === 0 ? (
        <Box sx={{ px: 1.5, py: 2, fontSize: 12, color: C.muted }}>No services yet. A service appears here once a key names it or it sends a line.</Box>
      ) : (
        <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
          <Box component="thead">
            <Box component="tr">
              {['Service', 'Send to LogerHUB', 'Print on the host', ''].map((h) => (
                <Box component="th" key={h} sx={{ textAlign: 'left', fontSize: 11, fontWeight: 500, color: C.text2, px: 1.5, py: 1, background: C.raised, borderBottom: '1px solid ' + C.border }}>{h}</Box>
              ))}
            </Box>
          </Box>
          <Box component="tbody">
            {services.map((s) => <Row key={s} service={s} levels={data?.levels[s] ?? {}} />)}
          </Box>
        </Box>
      )}
    </Panel>
  )
}

function Row({ service, levels }: { service: string; levels: Levels }) {
  const qc = useQueryClient()
  const [send, setSend] = useState(levels.send ?? '')
  const [print, setPrint] = useState(levels.print ?? '')
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null)
  const [pending, start] = useTransition()
  const changed = send !== (levels.send ?? '') || print !== (levels.print ?? '')

  const save = () =>
    start(async () => {
      const r = await setServiceLevelsAction(service, send, print)
      if (!r.ok) { setNote({ text: r.error, bad: true }); return }
      setNote({
        text: r.configured === null
          ? 'Saved. The gateway was not reached now; it picks the change up within 15 seconds.'
          : 'Saved. Applied to ' + r.configured + ' open ' + (r.configured === 1 ? 'connection' : 'connections') + ' now.',
        bad: r.configured === null,
      })
      await qc.invalidateQueries({ queryKey: ['service-levels'] })
    })

  return (
    <Box component="tr" sx={{ '&:hover': { background: C.raised } }}>
      <Box component="td" sx={{ px: 1.5, py: 0.75, fontFamily: MONO, fontSize: 12, borderBottom: '1px solid ' + C.border + '80' }}>{service}</Box>
      <Box component="td" sx={{ px: 1.5, py: 0.75, borderBottom: '1px solid ' + C.border + '80' }}><Choice label={'Send level for ' + service} value={send} onChange={setSend} /></Box>
      <Box component="td" sx={{ px: 1.5, py: 0.75, borderBottom: '1px solid ' + C.border + '80' }}><Choice label={'Print level for ' + service} value={print} onChange={setPrint} /></Box>
      <Box component="td" sx={{ px: 1.5, py: 0.75, borderBottom: '1px solid ' + C.border + '80', fontSize: 11.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25 }}>
          <Box component="button" type="button" disabled={!changed || pending} onClick={save}
            sx={{ background: changed ? C.selected : 'none', border: '1px solid ' + (changed ? C.accent : C.border), color: changed ? C.accent : C.muted, borderRadius: '4px', fontSize: 11.5, px: 1.25, py: 0.4, cursor: changed ? 'pointer' : 'default' }}>
            {pending ? 'Saving' : 'Save'}
          </Box>
          {note && <Box component="span" role="status" sx={{ color: note.bad ? C.warning : C.text2 }}>{note.text}</Box>}
        </Box>
      </Box>
    </Box>
  )
}

/** The console's own dropdown (MUI), as on the Management page: drawn by the page, so it
 *  looks the same in every browser. */
function Choice({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <Select
      value={value}
      displayEmpty
      onChange={(e) => onChange(String(e.target.value))}
      inputProps={{ 'aria-label': label }}
      sx={{ height: 28, fontSize: 12, minWidth: 170, color: value ? C.text : C.muted }}
    >
      <MenuItem value="" sx={{ fontSize: 12, color: C.muted }}>set on the host</MenuItem>
      {LEVELS.map((l) => <MenuItem key={l} value={l} sx={{ fontSize: 12 }}>{l} and above</MenuItem>)}
    </Select>
  )
}
