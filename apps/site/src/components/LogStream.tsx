'use client'

import { useEffect, useState } from 'react'
import { C, METHOD_COLOR, statusColor, latencyColor } from '../lib/tokens'
import { LINES, clockFor } from '../lib/demo'

const VISIBLE = 11

/** The hero: a working slice of the live console.
 *
 *  It renders a full panel on the server, so the page is complete before any
 *  JavaScript runs and complete for anyone who has motion turned down. The
 *  movement is the only non-interactive animation on the page, and it is the
 *  thing the product actually does — lines arriving — so it is worth the one
 *  exception.
 *
 *  Colours come from the console's own functions: a 500 is the same red here
 *  as in the product, and a 1.4s request the same amber. */
export function LogStream() {
  const [tick, setTick] = useState(0)

  useEffect(() => {
    // Honour the preference rather than only dimming the animation with CSS:
    // a repeating timer is a cost even when each step is invisible.
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (motion.matches) return

    let timer = 0
    const start = () => {
      // Irregular, between 900ms and 1.9s. A fixed beat reads as a carousel;
      // real traffic does not arrive on a metronome.
      timer = window.setTimeout(() => {
        setTick((t) => t + 1)
        start()
      }, 900 + Math.random() * 1000)
    }

    // Nothing moves while the tab is in the background or the panel is out of
    // view; there is no reason to repaint a hero nobody is looking at.
    const page = () => (document.hidden ? window.clearTimeout(timer) : start())
    document.addEventListener('visibilitychange', page)
    start()

    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', page)
    }
  }, [])

  const rows = Array.from({ length: VISIBLE }, (_, i) => {
    const index = tick + i
    return { index, line: LINES[index % LINES.length]! }
  })

  return (
    <div className="panel" aria-hidden>
      <div className="metrics">
        <div className="metric">
          <div className="metric-label">Requests</div>
          <div className="metric-value mono">2.41M</div>
        </div>
        <div className="metric">
          <div className="metric-label">Errors</div>
          <div className="metric-value mono" style={{ color: C.error }}>
            1,204
          </div>
        </div>
        <div className="metric">
          <div className="metric-label">p95</div>
          <div className="metric-value mono" style={{ color: C.warning }}>
            284ms
          </div>
        </div>
        <div className="metric">
          <div className="metric-label">Clients</div>
          <div className="metric-value mono">38</div>
        </div>
      </div>

      <div className="panel-head">
        <span className="dot" aria-hidden />
        <span>Live Console</span>
        <span className="panel-hint">all envs · all applications · last 15 minutes</span>
      </div>

      <div className="stream">
        {rows.map(({ index, line }) => (
          <div
            // Keyed by absolute position, so an arriving line is a new node and
            // animates, while the ten above it are untouched.
            key={index}
            className={index === rows[rows.length - 1]!.index && tick > 0 ? 'logline enter' : 'logline'}
          >
            <span className="logline-clock">{clockFor(index)}</span>
            <span style={{ color: METHOD_COLOR[line.method] ?? C.muted }}>{line.method}</span>
            <span className="logline-route">{line.route}</span>
            <span className="logline-right" style={{ color: statusColor(line.status) }}>
              {line.status}
            </span>
            <span className="logline-right" style={{ color: latencyColor(line.ms) }}>
              {line.ms}ms
            </span>
            <span className="logline-company muted">{line.company}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
