import { C } from '../lib/tokens'
import { LogStream } from '../components/LogStream'
import { VIEW_GROUPS, READY_COUNT, TOTAL_COUNT } from '../components/views'

const REPO = 'https://github.com/Lanpingner/LogerHUB'
const NPM = 'https://www.npmjs.com/package/@leviathan.systems/logerhub-client'

export default function Home() {
  return (
    <>
      <header className="topbar">
        <div className="wrap" style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
          <a className="brand" href="#top">
            <span className="brand-mark" aria-hidden />
            LogerHub
          </a>
          <span className="muted mono topbar-tagline" style={{ fontSize: 11 }}>
            Every request. Every insight.
          </span>
          <nav className="topbar-links">
            <a className="topbar-link topbar-link-secondary" href="#path">
              How it works
            </a>
            <a className="topbar-link topbar-link-secondary" href="#client">
              Client
            </a>
            <a className="topbar-link" href="#run">
              Self-host
            </a>
            <a className="topbar-link" href={REPO}>
              Source
            </a>
          </nav>
        </div>
      </header>

      <main id="top">
        <section className="wrap hero">
          <div className="hero-copy">
            <h1>Self-hosted logs and per-client API usage for your Express services.</h1>
            <p className="lede dim">
              Your services stream logs over one persistent WebSocket to a gateway you run. It
              stores them in Loki, counts usage per client as they pass, and a console searches
              them, tails them live, and shows how much of your API each customer uses.
            </p>
            <p className="dim">
              Four containers on one machine. Nothing leaves your network, and there is no
              per-gigabyte bill at the end of the month.
            </p>
            <div className="hero-actions">
              <a className="btn btn-primary" href="#run">
                Set up a gateway
              </a>
              <a className="btn" href="#client">
                Add it to a service
              </a>
              <a className="btn" href={REPO}>
                Read the source
              </a>
            </div>
          </div>
          <LogStream />
        </section>

        <hr className="rule" />

        <section className="wrap section" id="path">
          <div className="section-head">
            <h2>The path one log line takes</h2>
          </div>
          <p className="prose dim" style={{ marginBottom: 22 }}>
            Four parts, and only one of them writes to storage. All authentication lives in the
            gateway, so a compromised service can write its own logs and nothing else.
          </p>

          <div className="flow">
            <div className="flow-step">
              <div className="flow-name">
                <span style={{ color: C.info }}>①</span> your Express app
              </div>
              <p className="flow-text">
                The client package wraps your middleware. It prints to your terminal and queues the
                entry in the same call, redacting headers against an allowlist and stripping
                password-like keys at any depth — in your process, before anything is sent.
              </p>
            </div>
            <div className="flow-step">
              <div className="flow-name">
                <span style={{ color: C.warning }}>②</span> local SQLite spool
              </div>
              <p className="flow-text">
                Only used when the gateway is unreachable. Batches are written to a file on disk and
                replayed on reconnect, each deleted only once the gateway acknowledges it. An outage
                costs you delay, not logs.
              </p>
            </div>
            <div className="flow-step">
              <div className="flow-name">
                <span style={{ color: C.accent }}>③</span> ingest gateway
              </div>
              <p className="flow-text">
                Checks the key and its environment scope, counts usage per hour against your
                drill-down hierarchy, deduplicates on batch id so a replay cannot double-count, and
                fans each line out to the console before it writes.
              </p>
            </div>
            <div className="flow-step">
              <div className="flow-name">
                <span style={{ color: C.purple }}>④</span> Loki and SQLite
              </div>
              <p className="flow-text">
                Loki holds the log lines: errors for 90 days, routine traffic for 14. SQLite holds
                keys, settings and the usage counters — which outlive the raw logs, so last
                quarter&rsquo;s numbers survive retention.
              </p>
            </div>
            <div className="flow-step">
              <div className="flow-name">
                <span style={{ color: C.text2 }}>⑤</span> the console
              </div>
              <p className="flow-text">
                Search, live tail, endpoint and error breakdowns, usage per customer. It reads both
                stores and writes to neither.
              </p>
            </div>
          </div>
        </section>

        <section className="wrap section" id="client">
          <div className="section-head">
            <h2>Add it to a service</h2>
            <span className="tally">one dependency</span>
          </div>
          <p className="prose dim" style={{ marginBottom: 22 }}>
            Node 24 or newer, because the spool uses the built-in <code>node:sqlite</code>. ESM and
            CommonJS both work, with TypeScript declarations for each. The only runtime dependency
            is <code>ws</code>.
          </p>

          <div className="grid grid-2 grid-top">
            <div className="panel">
              <div className="panel-head">
                <span>Install</span>
                <span className="panel-hint">npm</span>
              </div>
              <pre className="code">
                <code>npm install @leviathan.systems/logerhub-client</code>
              </pre>
            </div>
            <div className="panel">
              <div className="panel-head">
                <span>What you get per request</span>
              </div>
              <div className="panel-body">
                <p className="flow-text" style={{ fontSize: 13 }}>
                  One entry carrying method, the matched route pattern rather than the raw path so
                  cardinality stays bounded, status, duration, request id, redacted headers, the
                  query string, both payload sizes, and whichever client dimensions you resolve.
                </p>
              </div>
            </div>
          </div>

          <div className="panel" style={{ marginTop: 14 }}>
            <div className="panel-head">
              <span>server.js</span>
              <span className="panel-hint">
                the middleware runs when the response finishes, so req.user is populated
              </span>
            </div>
            <pre className="code">
              <code>
                {`import express from 'express'
import { createLogger } from '@leviathan.systems/logerhub-client'

const log = createLogger({
  url: process.env.LOGGUBER_URL,     // wss://logs.example.com/v1/stream
  apiKey: process.env.LOGGUBER_KEY,
  service: 'billing-api',
  env: process.env.NODE_ENV,
  spool: { dir: '/var/lib/billing-api/logguber' },
})

const app = express()
app.use(express.json())

app.use(log.expressMiddleware({
  resolveDims: (req) => ({
    company_id: req.user?.companyId,
    user_id: req.user?.id,
    api_key_id: req.apiKey?.id,
  }),
  ignore: (req) => req.path === '/healthz',
}))

process.on('SIGTERM', () => log.close())`}
              </code>
            </pre>
          </div>

          <div className="grid grid-3" style={{ marginTop: 14 }}>
            <div className="note">
              <h3>Plain logging, too</h3>
              <p>
                <code>log.info(&apos;invoice sent&apos;, &#123; dims, meta &#125;)</code>. An{' '}
                <code>Error</code> argument contributes its stack instead of being dropped, and{' '}
                <code>log.child()</code> stamps dimensions on everything under it.
              </p>
            </div>
            <div className="note">
              <h3>WebSocket connections</h3>
              <p>
                Connections your service accepts and connections it makes are both recorded, with
                close codes and the handshake query string, redacted.
              </p>
            </div>
            <div className="note">
              <h3>MCP tool calls</h3>
              <p>
                <code>log.wrapMcpTool()</code> records one entry per call — tool, arguments, result,
                duration, outcome. It wraps your own function, so no MCP SDK is involved.
              </p>
            </div>
          </div>
        </section>

        <section className="wrap section" id="console">
          <div className="section-head">
            <h2>What the console shows</h2>
            <span className="tally">
              {READY_COUNT} of {TOTAL_COUNT} views built
            </span>
          </div>
          <p className="prose dim" style={{ marginBottom: 22 }}>
            The sidebar as it stands today. The rest are named because they are planned, and the
            console marks them the same way rather than hiding them.
          </p>

          <div className="views">
            {VIEW_GROUPS.map((group) => (
              <div className="view-group" key={group.title}>
                <div className="view-group-name">{group.title}</div>
                {group.items.map((item) => {
                  const Icon = item.icon
                  return (
                    <div className="view" key={item.label}>
                      <Icon
                        size={13}
                        aria-hidden
                        style={{ flex: 'none', color: item.ready ? C.accent : C.muted }}
                      />
                      <span style={{ color: item.ready ? C.text2 : C.muted }}>{item.label}</span>
                      {!item.ready ? <span className="view-soon">soon</span> : null}
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        </section>

        <section className="wrap section" id="run">
          <div className="section-head">
            <h2>Run it yourself</h2>
            <span className="tally">one host</span>
          </div>
          <p className="prose dim" style={{ marginBottom: 22 }}>
            One server runs everything. You terminate TLS with your own reverse proxy — an nginx
            config is included — or let the bundled Caddy fetch certificates for you.
          </p>

          <div className="steps">
            <div className="step">
              <div className="step-head">
                <h3>Clone it and generate the two secrets</h3>
              </div>
              <pre className="code">
                <code>
                  {`git clone ${REPO}.git && cd LogerHUB
make env`}
                </code>
              </pre>
              <p className="flow-text" style={{ marginTop: 10 }}>
                <code>make env</code> never overwrites an existing <code>.env</code>, refuses to
                write anything if <code>openssl</code> fails, and builds the file under{' '}
                <code>umask 077</code>. Set <code>TRUSTED_PROXY_HOPS</code> to the number of proxies
                in front of it, or per-key IP allowlists check your proxy&rsquo;s address instead of
                the caller&rsquo;s.
              </p>
            </div>
            <div className="step">
              <div className="step-head">
                <h3>Build the images on a workstation, not the server</h3>
              </div>
              <pre className="code">
                <code>
                  {`make push        # on your workstation: build both images, push to your registry
make deploy      # on the server: pull, restart, check /health and /login`}
                </code>
              </pre>
              <p className="flow-text" style={{ marginTop: 10 }}>
                <code>next build</code> needs about 2GB of memory and is killed by the OOM killer
                below roughly 1.5GB, which is why the server pulls rather than builds.{' '}
                <code>docker compose up -d --build</code> works if you would rather build there
                anyway.
              </p>
            </div>
            <div className="step">
              <div className="step-head">
                <h3>Log in immediately</h3>
              </div>
              <p className="flow-text">
                On first start the gateway creates <code>admin</code> / <code>admin</code> and says
                so in its logs. The console serves nothing but a change-password screen until you
                replace it — but until you do, anyone who reaches the console first can set the
                password themselves. Log in right after the first deploy, or set{' '}
                <code>BOOTSTRAP_ADMIN=off</code> and create the account from the CLI, which reads
                the password from stdin so it stays out of your shell history.
              </p>
            </div>
            <div className="step">
              <div className="step-head">
                <h3>Mint one key per service</h3>
              </div>
              <p className="flow-text">
                In the console under API Keys, or with <code>seed.ts</code> over{' '}
                <code>docker compose exec</code>. An environment scope is required: a key without
                one may write any environment name, and each new name becomes another Loki stream.
                Each secret is shown once, and only its hash is stored.
              </p>
            </div>
          </div>

          <div className="grid grid-2 grid-top" style={{ marginTop: 14 }}>
            <div className="panel">
              <div className="panel-head">
                <span>What runs where</span>
                <span className="panel-hint">containers publish to loopback only</span>
              </div>
              <table className="facts">
                <thead>
                  <tr>
                    <th>Service</th>
                    <th>Port</th>
                    <th>Reachable from</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>caddy</td>
                    <td className="mono">80, 443</td>
                    <td>the internet</td>
                  </tr>
                  <tr>
                    <td>web</td>
                    <td className="mono">3000</td>
                    <td>caddy only</td>
                  </tr>
                  <tr>
                    <td>ingest</td>
                    <td className="mono">8080</td>
                    <td>
                      caddy only, on <span className="mono">/v1/*</span> and{' '}
                      <span className="mono">/health</span>
                    </td>
                  </tr>
                  <tr>
                    <td>loki</td>
                    <td className="mono">3100</td>
                    <td>gateway and console only</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="panel">
              <div className="panel-head">
                <span>Check the whole path works</span>
              </div>
              <pre className="code">
                <code>
                  {`curl -X POST https://logs.example.com/v1/logs \\
  -H "authorization: Bearer $KEY" \\
  -H 'content-type: application/json' \\
  -d '{"batch_id":"test-1","service":"billing-api",
       "env":"prod","entries":[{"level":"info",
       "msg":"hello"}]}'`}
                </code>
              </pre>
              <div className="panel-body" style={{ borderTop: '1px solid ' + C.border }}>
                <p className="flow-text" style={{ fontSize: 13 }}>
                  <code style={{ color: C.accent }}>202 {'{"accepted":1}'}</code> means auth, the
                  scope check, the counters and the Loki write are all working.
                </p>
              </div>
            </div>
          </div>
        </section>

        <section className="wrap section" id="limits">
          <div className="section-head">
            <h2>Things worth knowing before you commit</h2>
          </div>
          <p className="prose dim" style={{ marginBottom: 22 }}>
            Including the ceilings that were chosen rather than overlooked.
          </p>

          <div className="grid grid-2">
            <div className="note">
              <h3>It stays on one host</h3>
              <p>
                The gateway and the console share one SQLite file, so they must live on the same
                machine — and not on NFS, which breaks SQLite&rsquo;s locking. That is a deliberate
                ceiling: it keeps the deployment to four containers and one file to back up. Going
                wider means moving to Postgres first, and all database access sits behind one thin
                module so that swap stays contained.
              </p>
            </div>
            <div className="note">
              <h3>Usage is counted at ingest</h3>
              <p>
                Loki has no index on company or user, so querying usage from the logs would scan
                weeks of data on every page load. Counters are written per hour per hierarchy
                prefix instead. The hierarchy is <code>service → company → user</code> by default
                and editable; a level you add starts recording from that moment, and older lines
                read <code>unknown</code>.
              </p>
            </div>
            <div className="note">
              <h3>Bodies are captured for errors only</h3>
              <p>
                A metadata-only line is a few hundred bytes; the same line with request and response
                bodies is kilobytes. Capturing everything is one config line away if you want it.
                Redaction has one known limit: a key spelled with a Unicode homoglyph is not
                matched.
              </p>
            </div>
            <div className="note">
              <h3>The live tail is actually live</h3>
              <p>
                The gateway fans each accepted line out to the console before it pushes to Loki,
                because Loki&rsquo;s own tail endpoint lags by design.
              </p>
            </div>
          </div>
        </section>

        <footer className="wrap footer">
          <div className="footer-links">
            <a href={REPO}>Source</a>
            <a href={`${REPO}#readme`}>Setup guide</a>
            <a href={`${REPO}/tree/main/packages/client#readme`}>Client options</a>
            <a href={NPM}>npm package</a>
            <a href={`${REPO}/issues`}>Issues</a>
          </div>
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            MIT licensed. Built with Express, Loki, SQLite and Next.js.
          </p>
        </footer>
      </main>
    </>
  )
}
