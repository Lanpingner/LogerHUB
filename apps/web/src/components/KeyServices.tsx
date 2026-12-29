'use client'

import { useState, useTransition } from 'react'
import Box from '@mui/material/Box'
import { Pencil } from 'lucide-react'
import { updateKeyServicesAction } from '../app/actions'
import { C, MONO } from '../lib/tokens'

/**
 * A key's services, editable in place. The key and its secret do not change, so nothing
 * has to be redeployed: a service added here works on its next connection, and the
 * gateway closes open connections for one removed here.
 */
export function KeyServices({ id, services, revoked, knownServices }: { id: string; services: string[]; revoked: boolean; knownServices: string[] }) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(services.join(', '))
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()

  if (!editing) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
        <span>{services.join(', ') || '—'}</span>
        {!revoked && (
          <Box
            component="button"
            type="button"
            aria-label="Edit services"
            title="Edit services"
            onClick={() => { setValue(services.join(', ')); setError(null); setEditing(true) }}
            sx={{ background: 'none', border: 'none', color: C.muted, cursor: 'pointer', p: 0.25, display: 'inline-flex', '&:hover, &:focus-visible': { color: C.text } }}
          >
            <Pencil size={11} />
          </Box>
        )}
      </Box>
    )
  }

  const save = () =>
    start(async () => {
      const r = await updateKeyServicesAction(id, value)
      if (r.ok) setEditing(false)
      else setError(r.error)
    })

  const known = knownServices.filter((s) => !value.split(/[\s,]+/).includes(s))
  return (
    <Box sx={{ minWidth: 240 }}>
      <Box sx={{ display: 'flex', gap: 0.75 }}>
        <Box
          component="input"
          autoFocus
          spellCheck={false}
          value={value}
          aria-label="Services this key may write"
          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setValue(e.target.value)}
          onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') setEditing(false) }}
          sx={{ flex: 1, background: C.bg, border: '1px solid ' + C.border, borderRadius: '4px', color: C.text, fontFamily: MONO, fontSize: 12, px: 1, py: 0.5, outline: 'none', '&:focus': { borderColor: C.accent } }}
        />
        <Box component="button" type="button" disabled={pending} onClick={save}
          sx={{ background: C.selected, border: '1px solid ' + C.accent, color: C.accent, borderRadius: '4px', fontSize: 11.5, px: 1, cursor: 'pointer' }}>
          {pending ? 'Saving' : 'Save'}
        </Box>
        <Box component="button" type="button" disabled={pending} onClick={() => setEditing(false)}
          sx={{ background: 'none', border: '1px solid ' + C.border, color: C.text2, borderRadius: '4px', fontSize: 11.5, px: 1, cursor: 'pointer' }}>
          Cancel
        </Box>
      </Box>
      {known.length > 0 && (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 0.75 }}>
          {known.slice(0, 8).map((s) => (
            <Box key={s} component="button" type="button" onClick={() => setValue((v) => (v.trim() ? v.replace(/[\s,]*$/, '') + ', ' : '') + s)}
              sx={{ background: C.raised, border: '1px solid ' + C.border, color: C.text2, borderRadius: '10px', fontSize: 11, px: 0.9, py: 0.1, cursor: 'pointer', '&:hover': { color: C.text } }}>
              + {s}
            </Box>
          ))}
        </Box>
      )}
      <Box sx={{ fontSize: 11, color: error ? C.error : C.muted, mt: 0.5 }}>
        {error ?? 'Same key and secret. Connections for a removed service close now.'}
      </Box>
    </Box>
  )
}
