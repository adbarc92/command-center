# External sources: writing a feed for Vantage

**Status:** contract version 1, as built in O5b. The design and every choice still open to the owner are in
[superpowers/specs/external-source-design.md](superpowers/specs/external-source-design.md); this page is what
an author of a source needs.

A program outside Vantage (an orchestrator, a fleet supervisor, a CI watcher) can show its sessions and work in
Vantage's sidebar by writing **one JSON file, its feed**. The operator adds the feed in Settings → External
sources. Vantage reads it every 5 seconds and does nothing else with it.

## What a feed can and cannot do

A feed can show rows in its own sidebar section, put `waiting` items under Waiting on you (at most 5 rows, and
at most 1 in the tray's count, while the operator's **Ask for my attention** switch for it is on), put a mark
beside a node of the work graph pane, and name a folder, a session and a web link.

A feed **cannot** make Vantage run a program, choose arguments, reach the network or another computer, listen,
write anything, add or enable itself, or write on the operator's own session rows. What the operator can do
with an item goes only through what Vantage already does:

- **Open session**, when `session` names a session Vantage's own scan lists. The scan's id is used, not the feed's.
- **New session here…**, only when `project` is a folder the operator added, and only after they confirm the
  New session dialog.
- **Open link**, for an http or https `link`, after the operator clicks it.

## The file

- UTF-8 JSON, **at most 1 MiB** (a larger file is refused, not cut).
- **Rewrite it whole each time**: write a temporary file in the same folder, then rename it over the feed. On
  Windows the rename fails while another program has the feed open without delete sharing; retry it for a few
  seconds.
- The feed must be a plain file. Vantage refuses a feed that is a link, or whose path leads to another computer
  (a share, a mapped network drive, or a link or junction on the way to one).

```json
{
  "contract": "vantage.external-source",
  "version": 1,
  "source": { "id": "orchestrator", "name": "Orchestrator" },
  "updatedAt": "2026-12-06T21:04:00Z",
  "items": [
    {
      "id": "run-17/O5a",
      "kind": "work",
      "title": "External-source contract: spec",
      "status": "waiting",
      "detail": "At gate: owner reads the spec",
      "updatedAt": "2026-12-06T21:03:12Z",
      "project": "E:/work/vantage",
      "session": { "source": "claude-code", "id": "1b9f0c2e-6a51-4d0e-9a4e-0d3c2f7e8a11" },
      "graph": { "repo": "vantage", "node": "O5a" },
      "link": "https://github.com/example/repo/pull/140"
    }
  ]
}
```

| Field | Required | Rules | What Vantage does with it |
|---|---|---|---|
| `contract` | yes | exactly `vantage.external-source` | without it the file is "not a feed" |
| `version` | yes | the integer `1` | a higher one shows "this source needs a newer Vantage" and no items |
| `source.id` | yes | `a-z 0-9 - _`, 1–64 | shown in details only |
| `source.name` | yes | plain text, ≤ 60 | the suggested label when the operator adds the feed |
| `updatedAt` | yes | RFC 3339 | "updated … ago" on the section |
| `items` | yes | array; the first 500 are read | the rest are counted in Settings |
| `items[].id` | yes | 1–128 of `A-Z a-z 0-9 . _ : / -` | identity across reads; a repeated id: the first wins |
| `items[].kind` | yes | `session` or `work` | any other value reads as `work` |
| `items[].title` | yes | plain text, ≤ 120 | the row's text |
| `items[].status` | yes | `working`, `waiting`, `idle`, `done`, `failed`; plain text ≤ 40 | the row's mark. Any other value gets a neutral mark and never reaches Waiting on you |
| `items[].updatedAt` | yes | RFC 3339 | newest first; a time ahead of now sorts as now, marked "time ahead" |
| `items[].detail` | no | plain text, ≤ 200 | the row's second line |
| `items[].project` | no | an absolute folder on this computer | groups rows; **New session here…** if the operator added that folder. Ignored when it names another computer |
| `items[].session` | no | `{ source, id }`: `source` as `source.id`, `id` as `items[].id` | **Open session**, and that session's own status beside the item's |
| `items[].graph` | no | `{ repo, node }`; `repo` is the graph file's own top-level `repo` (plain text, ≤ 128), `node` as `items[].id` | a mark beside that node's own state in the graph pane |
| `items[].link` | no | http or https, ≤ 2048, no spaces | **Open link** |

**Plain text** means one line, no control characters (no line breaks or tabs), never Markdown or HTML; nothing
in it is fetched. A required field that breaks its rule leaves out that item (counted in Settings); an optional
one is dropped and the item kept. `done` items older than a day fold under "Older".

**Versioning.** Unknown fields and unknown values are tolerated, so a source may add fields and keep
`version: 1`. A change that would mislead an older reader raises `version`; a source that moves to version 2
while older Vantage builds still read it writes one feed per version (`feed.v1.json`, `feed.v2.json`).

**When a read fails** (the file is missing, half written, too large, not a feed), Settings says why and the
sidebar keeps the last good items for 30 seconds. Nothing of a file that is not a feed is ever shown.

## A minimal writer

A Node script that writes a feed the safe way; the same steps work from any language.

```js
// write-feed.mjs <feed path>
import { renameSync, writeFileSync } from 'node:fs';
const path = process.argv[2];
const now = new Date().toISOString();
const feed = {
  contract: 'vantage.external-source',
  version: 1,
  source: { id: 'example', name: 'Example source' },
  updatedAt: now,
  items: [{ id: 'job-1', kind: 'work', title: 'Nightly import', status: 'waiting', detail: 'Needs a reviewer', updatedAt: now }],
};
const temp = `${path}.${process.pid}.tmp`;
writeFileSync(temp, JSON.stringify(feed, null, 2));
for (let i = 0; ; i++) {
  try {
    renameSync(temp, path);
    break;
  } catch (e) {
    if (i >= 50) throw e; // a reader held it open for over 5 s
    await new Promise((r) => setTimeout(r, 100));
  }
}
```

Then in Vantage: Settings → External sources → **Add source…**, pick the file. Its section appears in the
sidebar under Ready to resume. Each source has its own **On** and **Ask for my attention** switches, and the
whole feature is one setting, **Show external sources** (on by default).

## Not in version 1

Transcripts or messages, parent and child items, cost or tokens, icons, and actions defined by the source
(buttons, commands, callbacks, answer files). A source that needs any of these needs a new spec, and anything
that lets a source run code, reach the network, listen, or receive the operator's decisions waits for the
owner's approval.
