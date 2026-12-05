import './globals.css'
import type { ReactNode } from 'react'
import type { Metadata } from 'next'
import { IBM_Plex_Sans, JetBrains_Mono } from 'next/font/google'
import { cssVariables } from '../lib/tokens'
import { StatusBar } from '../components/StatusBar'

// The same two faces the console loads, declared the same way, so the site and
// the product set type identically. Self-hosted at build time: a page about a
// self-hosted tool should not need a third-party request to render its text.
const sans = IBM_Plex_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  display: 'swap',
  variable: '--font-sans',
})

const mono = JetBrains_Mono({
  subsets: ['latin'],
  weight: ['400', '500'],
  display: 'swap',
  variable: '--font-mono',
})

const url = 'https://lanpingner.github.io/LogerHUB/'

export const metadata: Metadata = {
  metadataBase: new URL(url),
  title: 'LogerHub — self-hosted logs and per-client API usage',
  description:
    'Your Express services stream logs over a persistent WebSocket to a gateway you run. It stores them in Loki, counts usage per client as they pass, and a console searches, tails and charts them.',
  openGraph: {
    title: 'LogerHub',
    description: 'Self-hosted logs and per-client API usage for your own Express services.',
    url,
    siteName: 'LogerHub',
    type: 'website',
  },
  // Pages serves this at a project path; a canonical keeps the two spellings of
  // the URL (with and without the trailing slash) from being indexed twice.
  alternates: { canonical: url },
}

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <head>
        {/* Generated from the console's tokens, so the palette has one source. */}
        <style>{cssVariables}</style>
        <meta name="color-scheme" content="dark" />
      </head>
      <body>
        {children}
        <StatusBar />
      </body>
    </html>
  )
}
