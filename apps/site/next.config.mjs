// The marketing site is a static export: GitHub Pages serves files, not a Node
// server, so nothing here may depend on a request at runtime.
//
// A project page lives under https://<user>.github.io/<repo>/, so every asset
// and link needs that prefix — but only in CI. Locally the site is served from
// the root, and a hardcoded basePath would break `next dev`. The workflow sets
// PAGES_BASE_PATH; an empty value is the correct default everywhere else.
const basePath = process.env.PAGES_BASE_PATH ?? ''

/** @type {import('next').NextConfig} */
export default {
  output: 'export',
  basePath,
  // Pages has no rewrite layer, so /about must resolve to /about/index.html.
  trailingSlash: true,
  // next/image's optimiser needs a server; the export has none.
  images: { unoptimized: true },
  env: { NEXT_PUBLIC_BASE_PATH: basePath },
}
