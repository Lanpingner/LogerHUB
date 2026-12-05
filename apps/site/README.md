# apps/site

The public landing page at <https://lanpingner.github.io/LogerHUB/>. A Next.js
static export: no server, no data, no API calls.

```bash
pnpm --filter @logguber/site dev     # localhost:3001
pnpm --filter @logguber/site build   # writes out/
```

## It borrows the console's palette rather than copying it

`src/lib/tokens.ts` re-exports `apps/web/src/lib/tokens.ts`, and `layout.tsx`
turns those values into CSS custom properties. There is no second list of
hexes, so a change to the console's theme reaches the site on its next build —
and the hero's log lines colour their methods, statuses and latencies with the
console's own functions, so a 500 is the same red in both places.

The one thing kept in step by hand is `src/components/views.ts`, which mirrors
the sidebar's groups from `apps/web/src/components/NavigationSidebar.tsx`,
including which views are still marked "soon". Importing the real component
would drag in the client store; the list is short, and a page that promises a
view the console does not have is found out on the first click. **If you add or
finish a view there, update it here.**

## Publishing

`.github/workflows/pages.yml` builds this on every push to `main` that touches
the site or the tokens it imports, and uploads `out/` to GitHub Pages. It needs
Settings → Pages → Source set to **GitHub Actions**, once.

A project page is served from `/<repo>/`, so the build needs `PAGES_BASE_PATH`
set to that prefix or every asset 404s. The workflow derives it from the
repository name. Locally it is unset, and the site serves from the root.
