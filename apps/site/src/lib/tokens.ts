// The site's colours are the console's colours, imported rather than copied.
// A landing page that drifts from the product it shows is worse than no page,
// and a second hex list would drift the first time the theme is touched.
// If this import ever breaks, this is the one file to repoint.
export { C, MONO, SANS, METHOD_COLOR, statusColor, latencyColor } from '@console/tokens'
import { C } from '@console/tokens'

/** The tokens as custom properties, so CSS can use them without a second list. */
export const cssVariables = `:root{${Object.entries(C)
  .map(([k, v]) => `--c-${k}:${v}`)
  .join(';')}}`
