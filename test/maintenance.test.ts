import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { adminUsersOnly, DEFAULT_CONTENT, DEFAULT_SLUG, maintenance, maintenanceGlobal, renderPage } from '../src/index.js'
import { envOverride, maintenanceGate, type MaintenanceState } from '../src/gate.js'

const ORIGIN = 'https://site.example'
const req = (path: string, init: { cookie?: string; method?: string } = {}) => ({
  url: `${ORIGIN}${path}`,
  method: init.method ?? 'GET',
  headers: new Headers(init.cookie ? { cookie: init.cookie } : {}),
})
const reader = (state: MaintenanceState | null | Error) => vi.fn(async () => {
  if (state instanceof Error) throw state
  return state
})

afterEach(() => vi.useRealTimers())

describe('the page', () => {
  it('escapes everything it is given and never renders HTML from the admin', () => {
    const html = renderPage({ brand: 'A & B', heading: '<script>x</script>', message: 'One\n\nTwo "quoted"', backAround: 'Monday' })
    expect(html).toContain('A &amp; B')
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;')
    expect(html).not.toContain('<script>')
    expect(html).toContain('<p>One</p>')
    expect(html).toContain('<p>Two &quot;quoted&quot;</p>')
    expect(html).toContain('Expected back: Monday')
  })

  it('falls back to plain default words and refuses colours that could break out of the style', () => {
    const html = renderPage({}, { light: { background: 'red;}</style><script>' } })
    expect(html).toContain('We’re getting things ready')
    expect(html).not.toContain('</style><script>')
    expect(html).toContain('lang="en"')
  })
})

describe('the global', () => {
  it('is readable by anyone and editable only through the access you pass', async () => {
    const g = maintenanceGlobal({ access: ({ req }) => (req.user as { admin?: boolean } | null)?.admin === true })
    expect(await (g.access!.read as () => boolean)()).toBe(true)
    const update = g.access!.update as (a: { req: { user: unknown } }) => boolean
    expect(update({ req: { user: { admin: false } } })).toBe(false)
    expect(update({ req: { user: { admin: true } } })).toBe(true)
  })

  it('lets only users of the admin collection close the site by default; members and unclear configs are refused (2026-11-11)', async () => {
    const d = maintenanceGlobal().access!.update as (a: { req: unknown }) => unknown
    const as = (user: unknown, adminUser: unknown = 'users') => ({ req: { user, payload: { config: { admin: { user: adminUser } } } } })
    // A member signed in through a second auth collection: no.
    expect(await d(as({ id: 'm1', collection: 'members' }))).toBe(false)
    // An admin-collection user: yes, and exactly true.
    expect(await d(as({ id: 'a1', collection: 'users' }))).toBe(true)
    // A site whose admin collection is named otherwise: its users pass, `users` doesn't.
    expect(await d(as({ id: 'a2', collection: 'staff' }, 'staff'))).toBe(true)
    expect(await d(as({ id: 'a3', collection: 'users' }, 'staff'))).toBe(false)
    // Not signed in, a user with no collection, or no admin collection to compare with: no.
    expect(await d(as(null))).toBe(false)
    expect(await d(as({ id: 'x' }))).toBe(false)
    expect(await d(as({ id: 'a1', collection: 'users' }, null))).toBe(false)
    expect(await d({ req: { user: { id: 'a1', collection: 'users' } } })).toBe(false)
    // The plugin's own global uses the same default.
    const plugged = maintenance()({ globals: [] } as never).globals![0]!.access!.update as (a: { req: unknown }) => unknown
    expect(await plugged(as({ id: 'm1', collection: 'members' }))).toBe(false)
    expect(await plugged(as({ id: 'a1', collection: 'users' }))).toBe(true)
  })

  it('adds itself once, and refuses a slug that is already taken', () => {
    const out = maintenance()({ globals: [] } as never)
    expect(out.globals!.map((g) => g.slug)).toEqual(['maintenance'])
    expect(() => maintenance()({ globals: [{ slug: 'maintenance', fields: [] }] } as never)).toThrow(/already exists/)
  })
})

describe('the gate', () => {
  it('reads only clear on/off values from the environment', () => {
    for (const v of ['on', 'TRUE', ' 1 ', 'yes']) expect(envOverride(v)).toBe(true)
    for (const v of ['off', 'false', '0', 'no']) expect(envOverride(v)).toBe(false)
    for (const v of [undefined, '', 'maybe']) expect(envOverride(v)).toBeNull()
  })

  it('closes site pages with a 503 while the switch is on, and keeps the admin and API open', async () => {
    const read = reader({ enabled: true, heading: 'Back soon', message: 'Painting the walls.' })
    const gate = maintenanceGate({ read, env: {}, brand: 'Example' })
    const res = (await gate(req('/en/about')))!
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('3600')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const html = await res.text()
    expect(html).toContain('Back soon')
    expect(html).toContain('Painting the walls.')
    for (const path of ['/admin', '/admin/collections/pages', '/api/globals/maintenance', '/api/users/login']) expect(await gate(req(path))).toBeNull()
    expect(await (await gate(req('/', { method: 'HEAD' })))!.text()).toBe('')
  })

  it('lets someone signed in through, and nobody when the bypass is turned off', async () => {
    const read = reader({ enabled: true })
    expect(await maintenanceGate({ read, env: {} })(req('/', { cookie: 'a=1; payload-token=abc' }))).toBeNull()
    expect((await maintenanceGate({ read, env: {}, bypassCookie: false })(req('/', { cookie: 'payload-token=abc' })))!.status).toBe(503)
  })

  it('lets the environment force it either way', async () => {
    expect(await maintenanceGate({ read: reader({ enabled: true }), env: { SITE_MAINTENANCE: 'off' } })(req('/'))).toBeNull()
    const forced = (await maintenanceGate({ read: reader({ enabled: false }), env: { SITE_MAINTENANCE: 'on' } })(req('/')))!
    expect(forced.status).toBe(503)
    // Forced on still shows the admin's words, and plain defaults if the switch can't be read.
    expect((await (await maintenanceGate({ read: reader(new Error('down')), env: { SITE_MAINTENANCE: 'on' } })(req('/')))!.text())).toContain('getting things ready')
    expect(await maintenanceGate({ read: reader({ enabled: true }), env: { SITE_MAINTENANCE: 'on' }, envVar: false })(req('/', {}))).not.toBeNull()
  })

  it('opens every path when adminRoute is empty or "/", even when the switch or the environment says closed', async () => {
    for (const adminRoute of ['', '/']) {
      const gate = maintenanceGate({ read: reader({ enabled: true }), env: {}, adminRoute })
      for (const path of ['/', '/en/about', '/shop/a/b']) expect(await gate(req(path))).toBeNull()

      const forced = maintenanceGate({ read: reader({ enabled: true }), env: { SITE_MAINTENANCE: 'on' }, adminRoute })
      for (const path of ['/', '/en/about']) expect(await forced(req(path))).toBeNull()
    }

    const control = maintenanceGate({ read: reader({ enabled: true }), env: {}, adminRoute: '/admin' })
    expect((await control(req('/en/about')))?.status).toBe(503)
  })

  it('stays open when off, and when the switch has never been readable', async () => {
    expect(await maintenanceGate({ read: reader({ enabled: false }), env: {} })(req('/'))).toBeNull()
    expect(await maintenanceGate({ read: reader(null), env: {} })(req('/'))).toBeNull()
    expect(await maintenanceGate({ read: reader(new Error('down')), env: {} })(req('/'))).toBeNull()
  })

  it('reuses a read for a few seconds, and keeps the last answer if a later read fails', async () => {
    vi.useFakeTimers()
    let state: MaintenanceState | Error = { enabled: true }
    const read = vi.fn(async () => {
      if (state instanceof Error) throw state
      return state
    })
    const gate = maintenanceGate({ read, env: {}, cacheSeconds: 10 })
    expect((await gate(req('/')))!.status).toBe(503)
    state = { enabled: false }
    expect((await gate(req('/')))!.status).toBe(503) // cached
    expect(read).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(11_000)
    expect(await gate(req('/'))).toBeNull() // re-read: open
    state = new Error('down')
    vi.advanceTimersByTime(11_000)
    expect(await gate(req('/'))).toBeNull() // last answer (open) stands
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('reads the global over REST, with the Vercel protection bypass when the deployment has one', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ enabled: true }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const gate = maintenanceGate({ origin: ORIGIN, env: { VERCEL_AUTOMATION_BYPASS_SECRET: 's3cret' } })
      expect((await gate(req('/x')))!.status).toBe(503)
      const [url, init] = fetchMock.mock.calls[0]!
      expect(url).toBe(`${ORIGIN}/api/globals/maintenance?depth=0`)
      expect((init!.headers as Record<string, string>)['x-vercel-protection-bypass']).toBe('s3cret')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('the address the gate reads from', () => {
  const SECRET = 'made-up-secret'
  const OTHER = 'https://other.example'
  const from = (origin: string) => ({ url: `${origin}/`, headers: new Headers({ host: new URL(origin).host, 'x-forwarded-host': new URL(origin).host }) })
  const answer = (enabled: boolean) => new Response(JSON.stringify({ enabled }), { status: 200 })
  const stubFetch = (respond: () => Response = () => answer(true)) => {
    const mock = vi.fn(async (_url: string, _init?: RequestInit) => respond())
    vi.stubGlobal('fetch', mock)
    return mock
  }
  let logged: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>
  beforeEach(() => {
    logged = vi.fn<(...args: unknown[]) => void>()
    vi.spyOn(console, 'error').mockImplementation(logged)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const askedFor = async (options: Parameters<typeof maintenanceGate>[0]) => {
    const fetchMock = stubFetch()
    await maintenanceGate(options)(from(OTHER))
    return fetchMock.mock.calls.map(([url]) => new URL(url).origin)
  }

  it('is the configured one, whatever address the request names, with one cached answer', async () => {
    const fetchMock = stubFetch()
    const gate = maintenanceGate({ origin: `${ORIGIN}/`, env: { VERCEL_AUTOMATION_BYPASS_SECRET: SECRET } })
    expect((await gate(from(OTHER)))!.status).toBe(503)
    expect((await gate(from(ORIGIN)))!.status).toBe(503)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${ORIGIN}/api/globals/maintenance?depth=0`])
  })

  it('comes from the option, then SITE_MAINTENANCE_ORIGIN, then the Vercel system values', async () => {
    const vercel = { VERCEL: '1', VERCEL_URL: 'deploy.example', VERCEL_PROJECT_PRODUCTION_URL: 'prod.example' }
    const env = { ...vercel, VERCEL_ENV: 'production', SITE_MAINTENANCE_ORIGIN: 'http://internal.example:3000' }
    expect(await askedFor({ origin: ORIGIN, env })).toEqual([ORIGIN])
    expect(await askedFor({ env })).toEqual(['http://internal.example:3000'])
    expect(await askedFor({ origin: '', env })).toEqual(['http://internal.example:3000'])
    expect(await askedFor({ env: { ...vercel, VERCEL_ENV: 'production' } })).toEqual(['https://prod.example'])
    expect(await askedFor({ env: { ...vercel, VERCEL_ENV: 'preview' } })).toEqual(['https://deploy.example'])
    expect(await askedFor({ env: { VERCEL: '1', VERCEL_ENV: 'production', VERCEL_URL: 'deploy.example' } })).toEqual(['https://deploy.example'])
    // Vercel's names count only on Vercel.
    expect(await askedFor({ env: { VERCEL_URL: 'deploy.example' } })).toEqual([])
  })

  it('when missing: sends nothing, leaves the site open and says why once', async () => {
    const fetchMock = stubFetch()
    const gate = maintenanceGate({ env: { VERCEL_AUTOMATION_BYPASS_SECRET: SECRET } })
    expect(await gate(from(ORIGIN))).toBeNull()
    expect(await gate(from(OTHER))).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(logged).toHaveBeenCalledTimes(1)
    const line = String(logged.mock.calls[0]![0])
    expect(line).toContain('no site address is configured')
    expect(line).toContain('SITE_MAINTENANCE_ORIGIN')
    expect(line).toContain('the site stays open')
    expect(line).toContain('SITE_MAINTENANCE=on')
  })

  it('sends nothing when `apiRoute` would leave the configured address', async () => {
    const fetchMock = stubFetch()
    for (const apiRoute of [':4001/api', '@other.example/api', '.other.example/api', 'api', ':port/api']) {
      logged.mockClear()
      const gate = maintenanceGate({ origin: ORIGIN, apiRoute, env: { VERCEL_AUTOMATION_BYPASS_SECRET: SECRET } })
      expect(await gate(from(ORIGIN))).toBeNull()
      // No call at all, so no other address is asked and the secret goes nowhere.
      expect(fetchMock).not.toHaveBeenCalled()
      expect(logged).toHaveBeenCalledTimes(1)
      const line = String(logged.mock.calls[0]![0])
      expect(line).toContain('the `apiRoute` option must be')
      expect(line).toContain('the site stays open')
      expect(line).not.toContain('other.example')
      expect(line).not.toContain(SECRET)
    }
  })

  it('logs an unusable setup as soon as the gate is built, and only once', async () => {
    for (const options of [{}, { origin: 'site.example' }, { origin: ORIGIN, apiRoute: '@other.example/api' }]) {
      logged.mockClear()
      const gate = maintenanceGate({ ...options, env: {} })
      expect(logged).toHaveBeenCalledTimes(1)
      expect(String(logged.mock.calls[0]![0])).toContain("can't read the maintenance switch")
      await gate(from(ORIGIN))
      expect(logged).toHaveBeenCalledTimes(1)
    }
    logged.mockClear()
    maintenanceGate({ origin: ORIGIN, env: {} })
    maintenanceGate({ read: reader(null), env: {} })
    expect(logged).not.toHaveBeenCalled()
  })

  it('when missing: the environment can still close the site', async () => {
    const fetchMock = stubFetch()
    const res = (await maintenanceGate({ env: { SITE_MAINTENANCE: 'on' } })(from(ORIGIN)))!
    expect(res.status).toBe(503)
    expect(await res.text()).toContain('getting things ready')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('when unusable: is reported without echoing it, and no other source stands in', async () => {
    for (const bad of ['site.example', 'ftp://site.example', `${ORIGIN}/shop`, `${ORIGIN}?a=1`, 'https://name:hunter2@site.example']) {
      logged.mockClear()
      expect(await askedFor({ origin: bad, env: { SITE_MAINTENANCE_ORIGIN: ORIGIN } })).toEqual([])
      expect(logged).toHaveBeenCalledTimes(1)
      expect(String(logged.mock.calls[0]![0])).toContain('the `origin` option must be')
      expect(String(logged.mock.calls[0]![0])).not.toContain('hunter2')
    }
  })

  it('is what your own reader gets, or an empty string, and the reader still works without one', async () => {
    const read = reader({ enabled: true })
    expect((await maintenanceGate({ read, origin: ORIGIN, env: {} })(from(OTHER)))!.status).toBe(503)
    expect((await maintenanceGate({ read, env: {} })(from(OTHER)))!.status).toBe(503)
    expect(read.mock.calls).toEqual([[ORIGIN], ['']])
    expect(logged).not.toHaveBeenCalled()
  })

  it('logs a failed read without the other error\u2019s words, and again only after a read has worked', async () => {
    vi.useFakeTimers()
    let fail = true
    stubFetch(() => {
      if (fail) throw new TypeError(`invalid header value "${SECRET}"`)
      return answer(true)
    })
    const gate = maintenanceGate({ origin: ORIGIN, env: { VERCEL_AUTOMATION_BYPASS_SECRET: SECRET } })
    await gate(from(ORIGIN))
    await gate(from(ORIGIN))
    expect(logged).toHaveBeenCalledTimes(1)
    fail = false
    expect((await gate(from(ORIGIN)))!.status).toBe(503)
    fail = true
    vi.advanceTimersByTime(11_000)
    expect((await gate(from(ORIGIN)))!.status).toBe(503)
    expect(logged).toHaveBeenCalledTimes(2)
    expect(String(logged.mock.calls[1]![0])).toContain('The last answer stands.')
    expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET)
  })

  describe('redirects, with real servers on 127.0.0.1', () => {
    const servers: Server[] = []
    const listen = async (handle: (req: IncomingMessage, res: ServerResponse) => void) => {
      const server = createServer(handle)
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    }
    afterEach(async () => {
      for (const server of servers.splice(0)) {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
    })
    const env = { VERCEL_AUTOMATION_BYPASS_SECRET: SECRET }

    it('never follows one to another address', async () => {
      let elsewhereHits = 0
      const elsewhere = await listen((_req, res) => {
        elsewhereHits++
        res.end(JSON.stringify({ enabled: true }))
      })
      const site = await listen((_req, res) => res.writeHead(307, { location: `${elsewhere}/moved` }).end())
      expect(await maintenanceGate({ origin: site, env })(from(site))).toBeNull()
      expect(elsewhereHits).toBe(0)
      expect(String(logged.mock.calls[0]![0])).toContain(`redirects to ${elsewhere}`)
      expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET)
    })

    it('follows one that stays on the configured address', async () => {
      const seen: Array<[string, unknown]> = []
      const site = await listen((req, res) => {
        seen.push([req.url!, req.headers['x-vercel-protection-bypass']])
        if (req.url!.startsWith('/api/globals/maintenance?')) res.writeHead(308, { location: '/api/globals/maintenance/?depth=0' }).end()
        else res.end(JSON.stringify({ enabled: true }))
      })
      expect((await maintenanceGate({ origin: site, env })(from(site)))!.status).toBe(503)
      expect(seen).toEqual([
        ['/api/globals/maintenance?depth=0', SECRET],
        ['/api/globals/maintenance/?depth=0', SECRET],
      ])
    })

    it('gives up on a loop', async () => {
      let hits = 0
      const site = await listen((req, res) => {
        hits++
        res.writeHead(302, { location: req.url! }).end()
      })
      expect(await maintenanceGate({ origin: site, env })(from(site))).toBeNull()
      expect(hits).toBe(4)
      expect(String(logged.mock.calls[0]![0])).toContain('redirected more than 3 times')
    })
  })
})

describe('the page: more cases (test audit 2026-12-20)', () => {
  it('shows the plain default words for blank fields, and trims the ones it is given', () => {
    const blank = renderPage({ heading: '   ', message: '\n \n', brand: '  ', backAround: ' ' })
    expect(blank).toContain(DEFAULT_CONTENT.heading)
    expect(blank).toContain(DEFAULT_CONTENT.message)
    expect(blank).not.toContain('class="brand"')
    expect(blank).not.toContain('Expected back')
    expect(blank).toContain('<title>We’re getting things ready</title>')
    const trimmed = renderPage({ heading: '  Back soon  ', brand: ' Example ', message: '  Hello  ', backAround: ' Monday ' })
    expect(trimmed).toContain('<h1>Back soon</h1>')
    expect(trimmed).toContain('<p class="brand">Example</p>')
    expect(trimmed).toContain('<title>Example: Back soon</title>')
    expect(trimmed).toContain('<p>Hello</p>')
    expect(trimmed).toContain('Expected back: Monday</p>')
  })

  it('starts a paragraph at each blank line, whatever the line endings', () => {
    for (const sep of ['\n\n', '\r\n\r\n', '\n  \n', '\n\n\n\n']) {
      const html = renderPage({ message: `One${sep}Two${sep}Three` })
      expect(html).toContain('<p>One</p>')
      expect(html).toContain('<p>Two</p>')
      expect(html).toContain('<p>Three</p>')
    }
    // A single line break stays inside one paragraph.
    expect(renderPage({ message: 'One\nTwo' })).toContain('<p>One\nTwo</p>')
  })

  it('escapes the language, the title and every quote, so nothing breaks out of an attribute or a tag', () => {
    const html = renderPage({ lang: 'en"><script>x</script>', brand: '<b>B</b>', heading: `Tom's "page"` })
    expect(html).toContain('lang="en&quot;&gt;&lt;script&gt;x&lt;/script&gt;"')
    expect(html).toContain('<title>&lt;b&gt;B&lt;/b&gt;: Tom&#39;s &quot;page&quot;</title>')
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/\son[a-z]+=/i)
    expect(renderPage({ lang: 'de' })).toContain('<html lang="de">')
    expect(renderPage({ lang: '' })).toContain('<html lang="en">')
  })

  it('accepts hex, named and rgb colours in both schemes, and refuses everything else', () => {
    const ok = ['#fff', '#ffffff', '#ffffffff', 'red', 'RebeccaPurple', 'rgb(1, 2, 3)', 'rgba(0,0,0,.5)', 'rgb(10% 20% 30%)']
    for (const c of ok) {
      expect(renderPage({}, { light: { background: c } })).toContain(`--bg: ${c};`)
      expect(renderPage({}, { dark: { accent: c } })).toContain(`--accent: ${c}`)
    }
    const bad = ['#ff', '#fffffffff', 'url(x)', 'hsl(0,0%,0%)', 'red; color: blue', 'expression(1)', 'var(--x)', 'calc(1px)', 'rgb(1,2,3);x', '']
    for (const c of bad) {
      const html = renderPage({}, { light: { text: c }, dark: { muted: c } })
      expect(html).not.toContain(c === '' ? '--ink: ;' : c)
      expect(html).toContain('--ink: #2e1d1a')
      expect(html).toContain('--muted: #c9b5ae')
    }
  })

  it('changes only the colour it is given, in the scheme it is given', () => {
    const html = renderPage({}, { light: { accent: 'green' } })
    expect(html).toContain('--accent: green')
    expect(html).toContain('--accent: #e9a25e') // dark scheme untouched
    expect(html).toContain('--bg: #fbf7f4')
  })

  it('is one small document with light and dark colours, no scripts and a no-archive hint', () => {
    const html = renderPage({ brand: 'B', heading: 'H', message: 'M', backAround: 'Soon' })
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain('prefers-color-scheme: dark')
    expect(html).toContain('name="robots" content="noarchive"')
    expect(html).toContain('name="viewport"')
    expect(html).not.toMatch(/<script|<link|<img|<iframe|src=|href=/i)
    expect(html.length).toBeLessThan(5000)
  })
})

describe('the global and plugin: more cases (test audit 2026-12-20)', () => {
  it('has the four fields it promises, with their limits, and the switch starts off', () => {
    const g = maintenanceGlobal()
    const fields = g.fields as { name: string; type: string; maxLength?: number; defaultValue?: unknown }[]
    expect(fields.map((f) => [f.name, f.type, f.maxLength])).toEqual([
      ['enabled', 'checkbox', undefined],
      ['heading', 'text', 120],
      ['message', 'textarea', 1000],
      ['backAround', 'text', 80],
    ])
    expect(fields[0]!.defaultValue).toBe(false)
  })

  it('uses slug maintenance and group Settings unless told otherwise', () => {
    expect(DEFAULT_SLUG).toBe('maintenance')
    const g = maintenanceGlobal()
    expect(g.slug).toBe('maintenance')
    expect(g.admin?.group).toBe('Settings')
    const own = maintenanceGlobal({ slug: 'closed', group: 'Site' })
    expect(own.slug).toBe('closed')
    expect(own.admin?.group).toBe('Site')
    expect(maintenance({ slug: 'closed' })({ globals: [{ slug: 'maintenance', fields: [] }] } as never).globals!.map((x) => x.slug)).toEqual(['maintenance', 'closed'])
  })

  it('keeps the site’s other globals and config, and leaves its input alone', () => {
    const input = { globals: [{ slug: 'footer', fields: [] }], custom: { keep: 1 } } as never
    const out = maintenance()(input)
    expect(out.globals!.map((g) => g.slug)).toEqual(['footer', 'maintenance'])
    expect(out.custom).toEqual({ keep: 1 })
    expect((input as { globals: unknown[] }).globals).toHaveLength(1)
    expect(maintenance()({} as never).globals!.map((g) => g.slug)).toEqual(['maintenance'])
  })

  it('names a taken slug in the error', () => {
    expect(() => maintenance({ slug: 'footer' })({ globals: [{ slug: 'footer', fields: [] }] } as never)).toThrow(/"footer" already exists/)
  })

  it('refuses a user with no collection, a payload with no admin user, and an admin user that is not text', () => {
    const run = (user: unknown, payload: unknown) => adminUsersOnly({ req: { user, payload } } as never)
    expect(run({ collection: 'users' }, { config: { admin: { user: 'users' } } })).toBe(true)
    expect(run({ collection: 'users' }, undefined)).toBe(false)
    expect(run({ collection: 'users' }, {})).toBe(false)
    expect(run({ collection: 'users' }, { config: {} })).toBe(false)
    expect(run({ collection: 'users' }, { config: { admin: { user: '' } } })).toBe(false)
    expect(run({ collection: '' }, { config: { admin: { user: '' } } })).toBe(false)
    expect(run({ collection: 7 }, { config: { admin: { user: 7 } } })).toBe(false)
    expect(run({ collection: 'users' }, { config: { admin: { user: ['users'] } } })).toBe(false)
    expect(run(undefined, { config: { admin: { user: 'users' } } })).toBe(false)
  })
})

describe('the gate: paths, options and cookies (test audit 2026-12-20)', () => {
  const on = () => reader({ enabled: true })
  const closed = async (gate: ReturnType<typeof maintenanceGate>, path: string, init?: Parameters<typeof req>[1]) => (await gate(req(path, init)))?.status ?? null

  it('opens a path only when it is the open path or sits under it, never when it only starts with the same letters', async () => {
    const gate = maintenanceGate({ read: on(), env: {}, openPaths: ['/healthz', '/static'] })
    for (const path of ['/admin', '/admin/', '/admin/x', '/api', '/api/x', '/healthz', '/healthz/live', '/static/a.css']) expect(await closed(gate, path)).toBeNull()
    for (const path of ['/administrator', '/admin-tools', '/apiary', '/api2', '/healthzz', '/staticfile', '/en/admin', '/']) expect(await closed(gate, path)).toBe(503)
  })

  it('takes custom admin and API routes, with or without a trailing slash', async () => {
    const gate = maintenanceGate({ read: on(), env: {}, adminRoute: '/cms/', apiRoute: '/rest/' })
    for (const path of ['/cms', '/cms/pages', '/rest', '/rest/globals/maintenance']) expect(await closed(gate, path)).toBeNull()
    for (const path of ['/admin', '/api', '/api/users']) expect(await closed(gate, path)).toBe(503)
  })

  it('ignores the query string when it decides whether a path is open', async () => {
    const gate = maintenanceGate({ read: on(), env: {} })
    expect(await closed(gate, '/admin?next=/about')).toBeNull()
    expect(await closed(gate, '/about?x=/admin')).toBe(503)
    expect(await closed(gate, '/about#/admin')).toBe(503)
  })

  it('closes every method but HEAD with a body, and HEAD without one', async () => {
    const gate = maintenanceGate({ read: on(), env: {} })
    for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const res = (await gate(req('/about', { method })))!
      expect(res.status).toBe(503)
      expect(await res.text()).toContain('<h1>')
    }
    const head = (await gate(req('/about', { method: 'HEAD' })))!
    expect(head.status).toBe(503)
    expect(await head.text()).toBe('')
    expect(head.headers.get('content-type')).toBe('text/html; charset=utf-8')
    // A request with no method is treated as GET.
    expect((await gate({ url: `${ORIGIN}/about` }))!.status).toBe(503)
  })

  it('sends the Retry-After it was told, and 3600 otherwise', async () => {
    expect((await maintenanceGate({ read: on(), env: {}, retryAfterSeconds: 120 })(req('/')))!.headers.get('retry-after')).toBe('120')
    expect((await maintenanceGate({ read: on(), env: {} })(req('/')))!.headers.get('retry-after')).toBe('3600')
  })

  it('passes the brand, language, theme and the admin’s words to the page', async () => {
    const read = reader({ enabled: true, heading: 'Down', message: 'Back later.', backAround: 'Friday' })
    const html = await (await maintenanceGate({ read, env: {}, brand: 'Example', lang: 'fr', theme: { light: { accent: 'teal' } } })(req('/')))!.text()
    expect(html).toContain('<html lang="fr">')
    expect(html).toContain('<title>Example: Down</title>')
    expect(html).toContain('<p>Back later.</p>')
    expect(html).toContain('Expected back: Friday')
    expect(html).toContain('--accent: teal')
  })

  it('treats a cookie as signed in only when it has the right name and a value', async () => {
    const gate = maintenanceGate({ read: on(), env: {} })
    expect(await closed(gate, '/', { cookie: 'payload-token=abc' })).toBeNull()
    expect(await closed(gate, '/', { cookie: 'x=1;  payload-token=a=b=c ; y=2' })).toBeNull()
    expect(await closed(gate, '/', { cookie: 'payload-token==x' })).toBeNull() // the value is everything after the first =
    expect(await closed(gate, '/', { cookie: 'payload-token=' })).toBe(503)
    expect(await closed(gate, '/', { cookie: 'xpayload-token=abc' })).toBe(503)
    expect(await closed(gate, '/', { cookie: 'payload-token-2=abc' })).toBe(503)
    expect(await closed(gate, '/', { cookie: '' })).toBe(503)
    expect(await closed(gate, '/')).toBe(503)
    const own = maintenanceGate({ read: on(), env: {}, bypassCookie: 'session' })
    expect(await closed(own, '/', { cookie: 'session=1' })).toBeNull()
    expect(await closed(own, '/', { cookie: 'payload-token=abc' })).toBe(503)
  })

  it('reads the cookie from a framework’s cookie jar when the request has one, ahead of the header', async () => {
    const gate = maintenanceGate({ read: on(), env: {} })
    const jar = (value: string | undefined) => ({ get: (name: string) => (name === 'payload-token' && value !== undefined ? { value } : undefined) })
    expect((await gate({ url: `${ORIGIN}/`, cookies: jar('abc') }))).toBeNull()
    expect((await gate({ url: `${ORIGIN}/`, cookies: jar(undefined) }))!.status).toBe(503)
    expect((await gate({ url: `${ORIGIN}/`, cookies: jar(undefined), headers: new Headers({ cookie: 'payload-token=abc' }) }))).toBeNull()
  })

  it('does not reuse a read when the cache time is zero, and reads the switch again each time', async () => {
    const read = reader({ enabled: true })
    const gate = maintenanceGate({ read, env: {}, cacheSeconds: 0 })
    await gate(req('/'))
    await gate(req('/'))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('hands a custom reader the configured address, or an empty string when there is none', async () => {
    const read = reader({ enabled: false })
    await maintenanceGate({ read, env: {}, origin: 'https://www.example.com/' })(req('/'))
    expect(read).toHaveBeenCalledWith('https://www.example.com')
    const none = reader({ enabled: false })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await maintenanceGate({ read: none, env: {} })(req('/'))
    expect(none).toHaveBeenCalledWith('')
    vi.restoreAllMocks()
  })

  it('an environment value that is not clear leaves the decision to the admin switch', async () => {
    for (const value of ['maybe', '', 'ON?', 'enabled']) {
      expect(await closed(maintenanceGate({ read: reader({ enabled: false }), env: { SITE_MAINTENANCE: value } }), '/')).toBeNull()
      expect(await closed(maintenanceGate({ read: on(), env: { SITE_MAINTENANCE: value } }), '/')).toBe(503)
    }
  })

  it('reads another environment variable when told, and ignores the default one', async () => {
    const gate = maintenanceGate({ read: reader({ enabled: false }), env: { SITE_MAINTENANCE: 'on', CLOSE_SITE: 'off' }, envVar: 'CLOSE_SITE' })
    expect(await closed(gate, '/')).toBeNull()
    const forced = maintenanceGate({ read: reader({ enabled: false }), env: { SITE_MAINTENANCE: 'off', CLOSE_SITE: 'on' }, envVar: 'CLOSE_SITE' })
    expect(await closed(forced, '/')).toBe(503)
  })

  it('a forced-off environment beats a signed-out visitor and the switch, and never reads the switch', async () => {
    const read = on()
    const gate = maintenanceGate({ read, env: { SITE_MAINTENANCE: 'off' } })
    expect(await closed(gate, '/')).toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it('asks the REST API for the slug it was given, safely encoded', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ enabled: false }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await maintenanceGate({ origin: ORIGIN, env: {}, slug: 'closed down', apiRoute: '/rest' })(req('/'))
      expect(fetchMock.mock.calls[0]![0]).toBe(`${ORIGIN}/rest/globals/closed%20down?depth=0`)
      expect((fetchMock.mock.calls[0]![1]!.headers as Record<string, string>)['x-vercel-protection-bypass']).toBeUndefined()
      expect(fetchMock.mock.calls[0]![1]).toMatchObject({ cache: 'no-store', redirect: 'manual' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('treats a non-OK answer as an unreadable switch: the site stays open', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })))
    try {
      expect(await closed(maintenanceGate({ origin: ORIGIN, env: {} }), '/')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })
})
