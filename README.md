# timeline

Your wall on the open web.

A decentralized Facebook-style social feed. Posts live on **your** pod, not anybody's server — each post is a JSON-LD resource you control. Classic Facebook-blue look, modern under the hood.

**Live**: [solid-apps.github.io/timeline](https://solid-apps.github.io/timeline/)

## Why

Slack on Solid is [`plaza`](https://github.com/solid-apps/plaza). Facebook on Solid is `timeline`. Each pod is your home — your timeline is the wall on the front of it.

- **Decentralised** — every post is a file on your pod. Delete it and it's gone for real.
- **Familiar UI** — the classic 2012 Facebook layout, because it worked: blue header, light-grey feed, white post cards, blue author links. No infinite-scroll algorithm, no ads, no engagement tricks.
- **Interoperable** — `schema:SocialMediaPosting` JSON-LD; any Solid-aware app can read your timeline. The explorer (`solid-apps/explorer`) shows it as a folder of files.
- **Federated by design** — follow other pods, your feed is the union. (Phase 4.)

## Status

Phase 1 (PoC). Single timeline per pod at `/public/timeline/`. Post + read + real-time delivery via JSS `/.notifications` WebSocket.

## Roadmap

| Phase | Scope |
|---|---|
| **1 — PoC** | Single timeline per pod, JSON-LD post resources, real-time, xlogin auth, post + read |
| 2 | Likes (`schema:InteractAction`) + comments (sub-resource per post) |
| 3 | Photo posts (file upload, inline render) |
| 4 | Following — your feed is the union of N pods you subscribe to |
| 5 | Privacy levels via ACL (public / friends-only / specific people) |
| 6 | Mentions + per-user notifications |
| 7 | Profile + cover photo |
| 8 | Search (SPARQL once available) |

## Data shape

Each post is one resource at `/public/timeline/<epoch>-<rand>.jsonld`:

```json
{
  "@context": { "schema": "https://schema.org/" },
  "@id": "",
  "@type": "schema:SocialMediaPosting",
  "schema:articleBody": "Hello, decentralized world",
  "schema:dateCreated": "2026-05-19T10:23:45.000Z",
  "schema:author": { "@id": "https://alice.pod/profile/card#me" }
}
```

Container-of-posts, not single-file — each post is independently addressable and deletable, scales for years of writing.

## URL params

- `?pod=https://alice.pod` — open the timeline at this pod instead of the default

## Sibling apps

- [`solid-apps/plaza`](https://github.com/solid-apps/plaza) — group chat (Slack-shaped)
- [`solid-apps/explorer`](https://github.com/solid-apps/explorer) — file manager (browse your timeline as a folder)
- [`solid-chat/app`](https://github.com/solid-chat/app) — 1:1 direct messaging

## Inspired by

The original [`solid-social/timeline`](https://github.com/solid-social/timeline) by Melvin Carvalho — the same Facebook-shaped social feed, taken in a JSON-LD-first direction and slotted into the solid-apps family.

## Local dev

```bash
git clone https://github.com/solid-apps/timeline.git
cd timeline
python3 -m http.server 8003
# open http://localhost:8003/?pod=http://localhost:4443
```

## License

AGPL-3.0-only
