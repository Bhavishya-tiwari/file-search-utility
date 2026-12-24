# bhavishya-file-search

A personal file search for this Mac. Type a command in any terminal, get a local
dashboard in the browser, click a result and Finder opens with that file selected.

It does not use Spotlight. It keeps its own index of file and folder names in a SQLite
database, so results are complete and instant, and spelling can be a little off.

## Use it

```sh
bhavishya-file-search                    # open the dashboard
bhavishya-file-search invioce march      # open it searching for "invioce march"
bhavishya-file-search -d                 # open the recent-downloads view
bhavishya-file-search -d payslip         # downloads whose name matches "payslip"
```

| Option | What it does |
| --- | --- |
| `-d`, `--downloads` | Start on the recent-downloads view |
| `--status` | Show whether the server is running and how big the index is |
| `--rescan` | Refresh the index now |
| `--stop` | Stop the background server |
| `--restart` | Stop it and start it again (needed after editing `config.json` or the server code) |
| `--no-open` | Start and refresh without opening the browser |
| `-h`, `--help` | Show help |

In the dashboard:

- **Click a row, press Enter, or use the Show in Finder button:** show the file in Finder, selected inside its parent folder.
- **Cmd+Enter, or the Open button:** open the file itself with its default app.
- **Up / Down:** move the selection. **Esc:** clear the search.
- **Type chips:** Images, Video, Music, Spreadsheets, PDFs, Documents, Folders and so on.
- **Search inside** (on a folder row): limit the search to that folder.
- **Copy path:** copy the full path.

## What the search understands

| You type | It finds | Why |
| --- | --- | --- |
| `invoice` | `Invoice_March_2024.pdf` | Case does not matter |
| `voice march` | `Invoice_March_2024.pdf` | Words can match anywhere in the name, in any order |
| `taxreturn` | `tax_return_final.xlsx` | Spaces, dashes and underscores are ignored |
| `resume` | `Résumé 2025.docx` | Accents are ignored |
| `invioce`, `budgte` | `Invoice…`, `…budget.csv` | One typo is forgiven (two for words of 8+ letters) |
| `scrensh` | `Screenshot 2026-…png` | A misspelt beginning of a longer word still matches |
| `report xlsx` | spreadsheets named "report" | The extension is part of the name |

Ordering: names that really contain what you typed come before spelling guesses, and
within each group your own files come before files inside git repositories. After that,
closer and more recent names rank higher.

With an empty search box the dashboard lists your most recently changed documents and
media that are not inside a git repository.

## Recent downloads

The downloads view merges three sources, newest first:

1. **Chromium browsers:** the download history of every profile of Chrome, Edge, Brave,
   Arc, Vivaldi and Chromium, with the profile name and the site the file came from.
2. **Slack:** its own download list, with the workspace name.
3. **Everything else:** files in `~/Downloads` and `~/Desktop` that macOS tagged as
   downloaded. The tag records the app, which covers Safari, Firefox, AirDrop, WhatsApp
   and others. It also catches files that browsers have already dropped from their
   history (Chrome keeps about 90 days).

Files that were moved or deleted after download are shown greyed out, with a **Find by
name** button that looks for them in the main index.

## How it works

```
bhavishya-file-search  ──starts if needed──▶  Node server on 127.0.0.1:47821
        │                                        ├── serves the React dashboard (web/dist)
        └── opens the browser                    ├── JSON API: search, downloads, reveal, rescan
                                                 ├── scan worker: walks the disk, updates the index
                                                 └── SQLite index: data/index.db
```

- **Index:** one SQLite file, using the SQLite that ships inside Node. A trigram
  full-text index gives fast substring search; a table of every word seen in a file
  name drives the typo correction. There is no Docker container and no database
  server: a container cannot open Finder or read the Mac's disk quickly, and it would
  need Docker Desktop running for every search.
- **Freshness:** every time you run the command, the dashboard shows the saved index
  at once and a background scan brings it up to date (about 12 seconds for roughly
  415,000 items on this Mac). The scan compares each folder with what is stored and
  writes only the differences. The **Refresh** button does the same.
- **Lifetime:** the server stops itself after 30 minutes without use. An open
  dashboard tab does not keep it alive. Nothing starts at login.
- **Ports:** `47821` for the server, and `47822` only while running `npm run dev`.
  Both are outside the ranges that development tools usually pick.

## Configuration

Edit [config.json](config.json), then run `bhavishya-file-search --restart`.

| Key | Meaning |
| --- | --- |
| `roots` | Folders to index. `["~"]` is the whole home folder. Add `/Volumes/Name` for an external drive. |
| `excludePaths` | Exact folders to skip. Currently `~/Library` and two local database data folders. |
| `excludeNames` | Folder names to skip wherever they appear, such as `node_modules`. |
| `includeHidden` | Set to `true` to index names starting with a dot. |
| `downloadFolders` | Folders checked for the macOS "downloaded" tag. |
| `port` | Server port. |
| `idleMinutes` | Minutes without use before the server stops. |

Always skipped: symlinks, and the insides of macOS packages such as `.app` bundles and
Photos or iMovie libraries (the package itself is indexed as one item).

## Privacy and safety

- The server listens on `127.0.0.1` only, so nothing else on the network can reach it.
- It rejects requests from other websites: the `Host` header must be local, and
  cross-origin POSTs are refused. A web page you visit cannot search your files or
  make Finder open things.
- It only opens or previews paths that are already in the index.
- For downloads it stores the file path, app, profile name, source host and time.
  Full download URLs are never stored, because they often contain access tokens.
- Browser history files are read from a temporary copy and are never modified.
- Everything stays on this Mac in `data/`. Delete that folder to wipe the index; it is
  rebuilt on the next run.

## Troubleshooting

- **macOS asks whether the terminal may access Documents, Downloads or Desktop.**
  Allow it. The scan runs as a child of the terminal app you launched it from. If you
  declined earlier, enable it under System Settings → Privacy & Security → Files and
  Folders.
- **"The search server has stopped" in the dashboard.** It shut down after being
  idle. Run the command again.
- **A new file is missing.** Press **Refresh**, or run the command again.
- **Port 47821 is taken.** Change `port` in `config.json`.
- **Something else.** The server log is `data/server.log`.

## Project layout

```
bin/cli.js            the terminal command
server/index.js       HTTP server, API routes, idle shutdown
server/scanner.js     disk walk and incremental index update
server/search.js      matching, typo correction, ranking
server/downloads.js   Chrome / Edge / Slack / macOS download history
server/thumbs.js      preview images (sips and Quick Look), cached in data/thumbs
server/db.js          SQLite schema
web/src/              React dashboard (built with Vite into web/dist)
scripts/install.js    writes the launcher into ~/.local/bin
test/                 search and scanner tests
config.json           what to index
data/                 index, previews and log (generated)
```

## Development

Needs Node 22.13 or newer. No other system dependencies.

```sh
npm run setup    # install, build the dashboard, install the command
npm test         # search and scanner tests against a temporary folder
npm run build    # rebuild the dashboard after changing web/src
npm run dev      # dashboard with hot reload on http://127.0.0.1:47822 (server must be running)
```

After changing files in `server/`, run `bhavishya-file-search --restart`.

To uninstall: `bhavishya-file-search --stop`, delete
`~/.local/bin/bhavishya-file-search`, then delete this folder.
