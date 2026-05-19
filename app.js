// timeline — your wall on the open web
//
// Decentralized Facebook-style social feed. Posts live in your pod at
// /public/timeline/ as JSON-LD resources. Anyone with read access sees
// them; the owner writes. Real-time via JSS /.notifications WebSocket.
//
// Phases (see README):
//   1. PoC — own pod, post + read + live updates                    ← here
//   2. Likes (schema:InteractAction) + comments (sub-resource)
//   3. Photo posts (file upload, render inline)
//   4. Following — feed = union of N pods you subscribe to
//   5. Privacy levels via ACL (public / friends / specific)
//   6. Mentions + notifications
//   7. Profile + cover photo
//   8. Search

const TIMELINE_PATH = '/public/timeline/'
const LS_LAST_POD = 'timeline.lastPod'
const SCHEMA = 'https://schema.org/'
const FOAF = 'http://xmlns.com/foaf/0.1/'

const state = {
  podOrigin: null,
  timelineUrl: null,
  posts: [],
  byUrl: new Map(),
  ws: null,
  profiles: new Map()
}

// --- helpers ---

function authFetch(url, opts) {
  if (window.xlogin && window.xlogin.id && window.xlogin.authFetch) {
    return window.xlogin.authFetch(url, opts)
  }
  return fetch(url, opts)
}

function meWebId() { return window.xlogin?.id || null }

function podFromWebId(webId) {
  if (!webId || !webId.startsWith('http')) return null
  try { const u = new URL(webId); return `${u.protocol}//${u.host}` } catch { return null }
}

function escapeHtml(s) {
  if (typeof s !== 'string') s = String(s ?? '')
  return s.replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

function renderText(text) {
  let html = escapeHtml(text || '')
  const codeSlots = []
  html = html.replace(/`([^`]+)`/g, (_, c) => {
    codeSlots.push(c)
    return `\x00CODE${codeSlots.length - 1}\x00`
  })
  html = html.replace(/\b(https?:\/\/[^\s<]+)/g, (url) =>
    `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)
  html = html.replace(/\x00CODE(\d+)\x00/g, (_, i) => `<code>${codeSlots[i]}</code>`)
  return html
}

function timeAgo(d) {
  const now = new Date()
  const diff = (now - d) / 1000
  if (diff < 60) return 'just now'
  if (diff < 3600) {
    const m = Math.floor(diff / 60)
    return `${m} min${m === 1 ? '' : 's'} ago`
  }
  if (diff < 86400) {
    const h = Math.floor(diff / 3600)
    return `${h} hour${h === 1 ? '' : 's'} ago`
  }
  if (diff < 86400 * 7) {
    const days = Math.floor(diff / 86400)
    return `${days} day${days === 1 ? '' : 's'} ago`
  }
  return d.toLocaleDateString(undefined,
    d.getFullYear() === now.getFullYear()
      ? { month: 'short', day: 'numeric' }
      : { year: 'numeric', month: 'short', day: 'numeric' })
}

function hostLabel(webId) {
  try { return new URL(webId).host.split('.')[0] } catch { return webId }
}

function initials(name) {
  if (!name) return '?'
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

// --- profile fetch ---

async function fetchProfile(webId) {
  if (!webId) return null
  if (state.profiles.has(webId)) return state.profiles.get(webId)
  let resolve
  const pending = new Promise(r => resolve = r)
  state.profiles.set(webId, pending)
  try {
    const r = await fetch(webId, { headers: { Accept: 'application/ld+json' } })
    if (!r.ok) throw new Error(`profile ${r.status}`)
    const doc = await r.json()
    const profile = parseProfile(doc, webId)
    state.profiles.set(webId, profile)
    resolve(profile)
    return profile
  } catch {
    const fallback = { name: hostLabel(webId), picture: null }
    state.profiles.set(webId, fallback)
    resolve(fallback)
    return fallback
  }
}

function parseProfile(doc, webId) {
  const nodes = doc['@graph'] ? (Array.isArray(doc['@graph']) ? doc['@graph'] : [doc['@graph']]) : [doc]
  const target = nodes.find(n =>
    n['@id'] === webId ||
    n['@id'] === '#' + (webId.split('#')[1] || '') ||
    n['@id'] === webId.split('#').pop()
  ) || nodes[0]
  if (!target) return { name: hostLabel(webId), picture: null }
  const name =
    target['foaf:name'] || target[FOAF + 'name'] ||
    target['schema:name'] || target[SCHEMA + 'name'] ||
    target['name'] || hostLabel(webId)
  const pic =
    target['foaf:img'] || target[FOAF + 'img'] ||
    target['foaf:depiction'] || target[FOAF + 'depiction'] ||
    target['schema:image'] || target[SCHEMA + 'image'] ||
    target['image'] || null
  const picture = typeof pic === 'string' ? pic : (pic && pic['@id']) || null
  return { name: String(name || hostLabel(webId)), picture }
}

// --- timeline container ---

async function ensureTimeline(url) {
  const r = await authFetch(url, { method: 'HEAD' })
  if (r.ok) return
  if (r.status !== 404) throw new Error(`HEAD timeline: ${r.status}`)
  if (!meWebId()) throw new Error('login required to create the timeline container')
  const parent = url.replace(/[^\/]+\/?$/, '')
  const slug = url.split('/').filter(Boolean).pop()
  const c = await authFetch(parent, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/turtle',
      'Slug': slug,
      'Link': '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"'
    },
    body: ''
  })
  if (!c.ok) throw new Error(`create timeline: ${c.status}`)
}

async function loadPosts() {
  const r = await authFetch(state.timelineUrl, { headers: { Accept: 'application/ld+json' } })
  if (!r.ok) {
    if (r.status === 404) return []
    throw new Error(`load timeline: ${r.status}`)
  }
  const doc = await r.json()
  const contains = doc['ldp:contains'] || doc['http://www.w3.org/ns/ldp#contains'] || doc['contains'] || []
  const arr = Array.isArray(contains) ? contains : [contains]
  const urls = arr
    .map(x => typeof x === 'string' ? x : x['@id'])
    .filter(Boolean)
    .filter(u => /\/[0-9]+-[a-z0-9]+\.jsonld$/.test(u))
  const posts = await Promise.all(urls.map(fetchPost))
  return posts
    .filter(Boolean)
    .sort((a, b) => b.dateCreated - a.dateCreated) // newest first
}

async function fetchPost(url) {
  try {
    const r = await authFetch(url, { headers: { Accept: 'application/ld+json' } })
    if (!r.ok) return null
    const doc = await r.json()
    return parsePost(doc, url)
  } catch { return null }
}

function parsePost(doc, url) {
  const node = doc['@graph'] ? (Array.isArray(doc['@graph']) ? doc['@graph'][0] : doc['@graph']) : doc
  if (!node) return null
  const text =
    node['schema:articleBody'] || node[SCHEMA + 'articleBody'] ||
    node['schema:text'] || node[SCHEMA + 'text'] ||
    node['articleBody'] || node['text'] || ''
  const created =
    node['schema:dateCreated'] || node[SCHEMA + 'dateCreated'] ||
    node['dateCreated'] || null
  const author =
    (node['schema:author'] && (node['schema:author']['@id'] || node['schema:author'])) ||
    (node[SCHEMA + 'author'] && (node[SCHEMA + 'author']['@id'] || node[SCHEMA + 'author'])) ||
    node['author'] || null
  if (!text || !created) return null
  return {
    url,
    text: String(text),
    author: typeof author === 'string' ? author : author?.['@id'] || null,
    dateCreated: new Date(created)
  }
}

async function sendPost(text) {
  text = text.trim()
  if (!text) return
  if (!meWebId()) throw new Error('login required to post')
  const ts = Date.now()
  const rand = Math.random().toString(36).slice(2, 8)
  const filename = `${ts}-${rand}.jsonld`
  const url = state.timelineUrl + filename
  const doc = {
    '@context': { schema: SCHEMA },
    '@id': '',
    '@type': 'schema:SocialMediaPosting',
    'schema:articleBody': text,
    'schema:dateCreated': new Date(ts).toISOString(),
    'schema:author': { '@id': meWebId() }
  }
  const r = await authFetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/ld+json' },
    body: JSON.stringify(doc)
  })
  if (!r.ok) {
    let detail = ''
    try { detail = (await r.text()).slice(0, 200) } catch {}
    throw new Error(`HTTP ${r.status}${detail ? ' — ' + detail : ''}`)
  }
  const local = parsePost(doc, url)
  if (local) insertPost(local)
}

function insertPost(post) {
  if (!post || state.byUrl.has(post.url)) return
  // Newest-first ordering
  const arr = state.posts
  let lo = 0, hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid].dateCreated >= post.dateCreated) lo = mid + 1
    else hi = mid
  }
  arr.splice(lo, 0, post)
  state.byUrl.set(post.url, post)
  renderFeed()
}

function removePost(url) {
  if (!state.byUrl.has(url)) return
  state.posts = state.posts.filter(p => p.url !== url)
  state.byUrl.delete(url)
  renderFeed()
}

// --- rendering ---

function renderFeed() {
  const listEl = document.getElementById('posts')
  const emptyEl = document.getElementById('feed-empty')
  emptyEl.hidden = state.posts.length > 0
  if (!emptyEl.hidden) updateEmptyState()
  listEl.innerHTML = ''
  const frag = document.createDocumentFragment()
  for (const post of state.posts) {
    frag.appendChild(renderPostCard(post))
  }
  listEl.appendChild(frag)
}

function renderPostCard(post) {
  const li = document.createElement('li')
  li.className = 'post'
  li.dataset.url = post.url
  li.innerHTML = `
    <div class="post-header">
      <span class="post-avatar"></span>
      <div class="post-meta">
        <a class="post-author" href="${escapeHtml(post.author || '#')}" target="_blank" rel="noopener noreferrer"></a>
        <span class="post-time"><a href="${escapeHtml(post.url)}" target="_blank" rel="noopener noreferrer"></a></span>
      </div>
    </div>
    <div class="post-body"></div>
    <div class="post-footer">
      <button class="post-action" data-action="like">Like</button>
      <button class="post-action" data-action="comment">Comment</button>
      <button class="post-action" data-action="share">Share</button>
    </div>
  `
  li.querySelector('.post-body').innerHTML = renderText(post.text)
  li.querySelector('.post-time a').textContent = timeAgo(post.dateCreated)
  li.querySelector('.post-time a').title = post.dateCreated.toLocaleString()
  fillAuthor(li, post.author)
  return li
}

async function fillAuthor(li, webId) {
  const avEl = li.querySelector('.post-avatar')
  const auEl = li.querySelector('.post-author')
  if (!webId) {
    avEl.textContent = '?'
    auEl.textContent = 'unknown'
    return
  }
  auEl.textContent = hostLabel(webId)
  avEl.textContent = initials(hostLabel(webId))
  const profile = await fetchProfile(webId)
  if (!profile) return
  auEl.textContent = profile.name
  if (profile.picture) {
    avEl.innerHTML = `<img alt="" src="${escapeHtml(profile.picture)}" referrerpolicy="no-referrer">`
  } else {
    avEl.textContent = initials(profile.name)
  }
}

// --- composer ---

function bindComposer() {
  const inp = document.getElementById('composer-input')
  const btn = document.getElementById('composer-send')
  const avEl = document.getElementById('composer-avatar')
  const refresh = () => { btn.disabled = !inp.value.trim() || !meWebId() }
  inp.addEventListener('input', () => {
    refresh()
    inp.style.height = 'auto'
    inp.style.height = Math.min(inp.scrollHeight, 220) + 'px'
  })
  inp.addEventListener('keydown', (e) => {
    // Cmd/Ctrl+Enter submits — Enter alone makes a newline (FB convention)
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      submit()
    }
  })
  btn.addEventListener('click', submit)
  async function submit() {
    if (btn.disabled) return
    const text = inp.value
    inp.value = ''
    inp.style.height = 'auto'
    refresh()
    try {
      await sendPost(text)
    } catch (e) {
      showToast(`Couldn't post: ${e.message}`, 5000)
      inp.value = text
      refresh()
    }
  }
  // Composer avatar reflects logged-in user
  fillComposerAvatar()
  refresh()
}

async function fillComposerAvatar() {
  const av = document.getElementById('composer-avatar')
  const me = meWebId()
  if (!me) {
    av.textContent = '?'
    return
  }
  av.textContent = initials(hostLabel(me))
  const profile = await fetchProfile(me)
  if (!profile) return
  if (profile.picture) {
    av.innerHTML = `<img alt="" src="${escapeHtml(profile.picture)}" referrerpolicy="no-referrer">`
  } else {
    av.textContent = initials(profile.name)
  }
}

// --- subscription ---

function setStatus(s) {
  const el = document.getElementById('ws-status')
  el.className = 'appbar-status ' + s
  el.title = s === 'live' ? 'live' : s === 'connecting' ? 'connecting…' : 'disconnected'
}

function openSubscription() {
  if (state.ws) { try { state.ws.close() } catch {} state.ws = null }
  const u = new URL(state.timelineUrl)
  const wsUrl = (u.protocol === 'https:' ? 'wss://' : 'ws://') + u.host + '/.notifications'
  setStatus('connecting')
  let ws
  try { ws = new WebSocket(wsUrl) } catch { setStatus('error'); return }
  state.ws = ws
  ws.addEventListener('open', () => {
    try { ws.send('sub ' + state.timelineUrl) } catch {}
    setStatus('live')
  })
  ws.addEventListener('message', async (ev) => {
    const data = String(ev.data || '')
    if (!data.startsWith('pub ')) return
    await reconcile()
  })
  ws.addEventListener('close', () => {
    setStatus('error')
    state.ws = null
    setTimeout(openSubscription, 2500)
  })
  ws.addEventListener('error', () => setStatus('error'))
}

async function reconcile() {
  try {
    const fresh = await loadPosts()
    const freshUrls = new Set(fresh.map(p => p.url))
    for (const url of [...state.byUrl.keys()]) if (!freshUrls.has(url)) removePost(url)
    for (const p of fresh) if (!state.byUrl.has(p.url)) insertPost(p)
  } catch {}
}

// --- identity ---

function renderIdentity() {
  const pill = document.getElementById('topbar-id')
  const id = meWebId()
  if (id) {
    let label
    if (id.startsWith('http')) { try { label = new URL(id).host } catch { label = id } }
    else label = id.length > 16 ? id.slice(0, 8) + '…' + id.slice(-4) : id
    pill.textContent = label
    pill.hidden = false
  } else {
    pill.hidden = true
  }
  fillComposerAvatar()
  const inp = document.getElementById('composer-input')
  document.getElementById('composer-send').disabled = !inp.value.trim() || !id
  updateEmptyState()
}

function watchLogin() {
  let last = meWebId()
  setInterval(() => {
    const now = meWebId()
    if (now !== last) {
      const wasNull = !last
      last = now
      renderIdentity()
      if (wasNull && now && !state.podOrigin) bootForPod(podFromWebId(now))
    }
  }, 400)
}

function updateEmptyState() {
  const title = document.getElementById('empty-title')
  const body = document.getElementById('empty-body')
  if (!title || !body) return
  const loggedIn = !!meWebId()
  const host = (() => { try { return new URL(state.timelineUrl || '').host } catch { return 'this pod' } })()
  if (loggedIn) {
    title.textContent = 'Your timeline is empty.'
    body.textContent = `Write something above to make your first post on ${host}.`
  } else {
    title.textContent = 'No posts yet.'
    body.textContent = `Log in (top right) to start your timeline on ${host}.`
  }
}

// --- toast ---

let toastTimer = null
function showToast(message, duration = 4000) {
  if (!message) return
  const el = document.getElementById('toast')
  document.getElementById('toast-msg').textContent = message
  el.hidden = false
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(hideToast, duration)
}
function hideToast() {
  document.getElementById('toast').hidden = true
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null }
}

// --- boot ---

function defaultPod() {
  try {
    const loc = window.location
    if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/.test(loc.host)) {
      return `${loc.protocol}//${loc.host}`
    }
  } catch {}
  return 'http://localhost:4443'
}

function pickPodOrigin() {
  try {
    const p = new URLSearchParams(location.search).get('pod')
    if (p) return p
  } catch {}
  try {
    const cached = localStorage.getItem(LS_LAST_POD)
    if (cached) return cached
  } catch {}
  const me = meWebId()
  if (me) {
    const own = podFromWebId(me)
    if (own) return own
  }
  return defaultPod()
}

async function bootForPod(origin) {
  if (!origin) return
  state.podOrigin = origin
  state.timelineUrl = origin + TIMELINE_PATH
  try { localStorage.setItem(LS_LAST_POD, origin) } catch {}
  document.getElementById('composer-where').textContent = state.timelineUrl

  try {
    const posts = await loadPosts()
    state.posts = posts
    state.byUrl = new Map(posts.map(p => [p.url, p]))
    renderFeed()
  } catch (e) {
    showToast(`Couldn't load timeline: ${e.message}`, 6000)
  }
  updateEmptyState()
  openSubscription()
}

function init() {
  bindComposer()
  renderIdentity()
  watchLogin()
  document.getElementById('toast-close').addEventListener('click', hideToast)
  bootForPod(pickPodOrigin())
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init)
} else {
  init()
}
