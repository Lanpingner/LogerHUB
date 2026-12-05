import { C } from '../lib/tokens'

/** The console's status bar, kept as the site's footer chrome.
 *
 *  It is the product's signature, and it earns its place by carrying facts
 *  rather than decoration: where the source is, what licence it is under, and
 *  which version of the client package is published. */
export function StatusBar() {
  return (
    <footer className="statusbar">
      <span className="cell">
        <span className="dot" aria-hidden />
        <span style={{ color: C.success }}>self-hosted</span>
      </span>
      <span className="cell cell-optional">MIT</span>
      <span className="cell cell-optional">node ≥ 24</span>
      <span className="cell-spacer" />
      <a className="cell" href="https://github.com/Lanpingner/LogerHUB">
        github
      </a>
      <a
        className="cell"
        href="https://www.npmjs.com/package/@leviathan.systems/logerhub-client"
      >
        npm
      </a>
    </footer>
  )
}
