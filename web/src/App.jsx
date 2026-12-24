import { useCallback, useEffect, useRef, useState } from 'react';
import { KIND_LABELS, KIND_ORDER, api, count, fileSize, fullTime, highlight, relativeTime, tildify } from './format.js';

const PAGE = 60;
const PREVIEW_KINDS = new Set(['image', 'video', 'pdf']);

function readUrl() {
  const p = new URLSearchParams(window.location.search);
  return {
    view: p.get('view') === 'downloads' ? 'downloads' : 'files',
    q: p.get('q') || '',
    kind: KIND_LABELS[p.get('kind')] ? p.get('kind') : '',
    app: p.get('app') || '',
    inDir: p.get('in') || '',
  };
}

function useDebounced(value, delay) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

export default function App() {
  const initial = useRef(readUrl()).current;
  const [view, setView] = useState(initial.view);
  const [q, setQ] = useState(initial.q);
  const [kind, setKind] = useState(initial.kind);
  const [app, setApp] = useState(initial.app);
  const [inDir, setInDir] = useState(initial.inDir);
  const [limit, setLimit] = useState(PAGE);
  const [selected, setSelected] = useState(0);

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [status, setStatus] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const [toast, setToast] = useState(null);

  const inputRef = useRef(null);
  const listRef = useRef(null);
  const debouncedQ = useDebounced(q, 90);
  const isDownloads = view === 'downloads';
  const home = status?.home || '';
  const results = data?.results || [];

  // ------------------------------------------------------------ data

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ q: debouncedQ, limit: String(limit) });
    if (kind) params.set('kind', kind);
    if (isDownloads && app) params.set('app', app);
    if (!isDownloads && inDir) params.set('in', inDir);
    setLoading(true);
    api(`/api/${isDownloads ? 'downloads' : 'search'}?${params}`, { signal: controller.signal })
      .then((body) => {
        setData(body);
        setError('');
        setOffline(false);
        setLoading(false);
      })
      .catch((err) => {
        if (err.name === 'AbortError') return;
        if (err.offline) setOffline(true);
        else setError(err.message);
        setLoading(false);
      });
    return () => controller.abort();
  }, [isDownloads, debouncedQ, kind, app, inDir, limit, refresh]);

  // Index status. Polls only while a scan is running, so an open tab does not keep the
  // server from shutting itself down when idle.
  const pollRef = useRef(() => {});
  useEffect(() => {
    let timer;
    let cancelled = false;
    let lastPhase = null;
    let ticks = 0;
    const poll = async () => {
      clearTimeout(timer);
      try {
        const s = await api('/api/status');
        if (cancelled) return;
        setStatus(s);
        setOffline(false);
        const phase = s.scanning ? s.progress?.phase || 'files' : 'idle';
        ticks++;
        // Reload results when a scan stage completes, and every few seconds during the
        // very first scan so the list fills in while the index is being built.
        if ((lastPhase !== null && phase !== lastPhase) || (s.scanning && !s.lastScan && ticks % 3 === 0)) {
          setRefresh((n) => n + 1);
        }
        lastPhase = phase;
        if (s.scanning) timer = setTimeout(poll, 1000);
      } catch (err) {
        if (!cancelled && err.offline) setOffline(true);
      }
    };
    pollRef.current = poll;
    poll();
    const onVisible = () => document.visibilityState === 'visible' && poll();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  // Keep the address bar in step, so a reload or a bookmark restores the same search.
  useEffect(() => {
    const params = new URLSearchParams();
    if (isDownloads) params.set('view', 'downloads');
    if (q) params.set('q', q);
    if (kind) params.set('kind', kind);
    if (isDownloads && app) params.set('app', app);
    if (!isDownloads && inDir) params.set('in', inDir);
    window.history.replaceState(null, '', `${window.location.pathname}${params.size ? `?${params}` : ''}`);
  }, [isDownloads, q, kind, app, inDir]);

  useEffect(() => {
    setLimit(PAGE);
    setSelected(0);
  }, [isDownloads, debouncedQ, kind, app, inDir]);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(timer);
  }, [toast]);

  // ------------------------------------------------------------ actions

  const notify = (text, bad = false) => setToast({ text, bad, id: Date.now() });

  const reveal = useCallback(async (item, open = false) => {
    if (item.present === false) {
      notify('This file was moved or deleted after it was downloaded.', true);
      return;
    }
    try {
      await api('/api/reveal', { body: { path: item.path, open } });
      notify(open ? `Opened ${item.name}` : `Showing ${item.name} in Finder`);
    } catch (err) {
      if (err.offline) setOffline(true);
      else notify(err.message, true);
      if (err.status === 410) pollRef.current();
    }
  }, []);

  const copyPath = async (item) => {
    try {
      await navigator.clipboard.writeText(item.path);
      notify('Path copied');
    } catch {
      notify('Could not copy the path', true);
    }
  };

  const searchInside = (item) => {
    setView('files');
    setInDir(item.path);
    setQ('');
    setKind('');
    inputRef.current?.focus();
  };

  const findByName = (item) => {
    setView('files');
    setInDir('');
    setKind('');
    setQ(item.name.replace(/\.[^.]+$/, ''));
    inputRef.current?.focus();
  };

  const rescan = async () => {
    try {
      await api('/api/rescan', { body: {} });
      pollRef.current();
    } catch (err) {
      if (err.offline) setOffline(true);
      else notify(err.message, true);
    }
  };

  const switchView = (next) => {
    setView(next);
    setKind('');
    inputRef.current?.focus();
  };

  // ------------------------------------------------------------ keyboard

  useEffect(() => {
    const onKey = (event) => {
      const typing = document.activeElement === inputRef.current;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (!results.length) return;
        event.preventDefault();
        setSelected((i) => Math.min(results.length - 1, Math.max(0, i + (event.key === 'ArrowDown' ? 1 : -1))));
      } else if (event.key === 'Enter' && (typing || document.activeElement === document.body)) {
        const item = results[selected];
        if (!item) return;
        event.preventDefault();
        reveal(item, event.metaKey || event.ctrlKey);
      } else if (event.key === 'Escape') {
        if (q) setQ('');
        else if (inDir) setInDir('');
        inputRef.current?.focus();
      } else if (event.key === '/' && !typing) {
        event.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [results, selected, q, inDir, reveal]);

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  // ------------------------------------------------------------ render

  const counts = data?.counts || {};
  const kinds = (status?.kinds ? KIND_ORDER.filter((k) => status.kinds.includes(k)) : KIND_ORDER).filter(
    (k) => k === kind || counts[k] > 0,
  );
  const apps = Object.entries(data?.apps || {}).sort((a, b) => b[1] - a[1]);
  const plus = data?.countsCapped ? '+' : '';
  const corrections = Object.entries(data?.corrections || {});
  const firstBuild = status?.scanning && !status.lastScan;
  const mixedMatches = results.some((r) => r.fuzzy) && results.some((r) => !r.fuzzy);

  let summary = '';
  if (data && !error) {
    const n = `${count(data.total)}${data.capped ? '+' : ''}`;
    if (isDownloads) summary = `${n} ${data.total === 1 ? 'download' : 'downloads'}${debouncedQ ? ' match' : ', newest first'}`;
    else if (debouncedQ.trim()) summary = `${n} ${data.total === 1 ? 'result' : 'results'} · ${data.tookMs} ms`;
    else if (kind) summary = `${n} ${KIND_LABELS[kind].toLowerCase()}, most recently changed first, files inside git repositories last`;
    else summary = `${n} documents and media files outside git repositories, most recently changed first`;
  }

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          File Search
        </div>
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={!isDownloads} className={!isDownloads ? 'on' : ''} onClick={() => switchView('files')}>
            All files
          </button>
          <button role="tab" aria-selected={isDownloads} className={isDownloads ? 'on' : ''} onClick={() => switchView('downloads')}>
            Recent downloads
          </button>
        </div>
        <IndexStatus status={status} onRescan={rescan} />
      </header>

      <div className="sticky">
        <div className="search">
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <circle cx="8.5" cy="8.5" r="5.5" />
            <path d="M13 13l4.5 4.5" />
          </svg>
          {!isDownloads && inDir && (
            <button className="scope" onClick={() => setInDir('')} title="Search everywhere again">
              in {tildify(inDir, home)} <span aria-hidden="true">×</span>
            </button>
          )}
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={isDownloads ? 'Filter downloads by name' : 'Search files and folders by name'}
            aria-label="Search"
            autoFocus
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
          {q && (
            <button className="clear" onClick={() => { setQ(''); inputRef.current?.focus(); }} aria-label="Clear search">
              ×
            </button>
          )}
        </div>

        {isDownloads && apps.length > 0 && (
          <div className="chips" aria-label="Downloaded with">
            <Chip on={!app} onClick={() => setApp('')}>All apps</Chip>
            {apps.map(([name, n]) => (
              <Chip key={name} on={app === name} onClick={() => setApp(app === name ? '' : name)} n={count(n)}>
                {name}
              </Chip>
            ))}
          </div>
        )}
        <div className="chips" aria-label="File type">
          <Chip on={!kind} onClick={() => setKind('')}>All types</Chip>
          {kinds.map((k) => (
            <Chip key={k} on={kind === k} onClick={() => setKind(kind === k ? '' : k)} n={`${count(counts[k])}${plus}`} hue={k}>
              {KIND_LABELS[k]}
            </Chip>
          ))}
        </div>

        <div className="summary" aria-live="polite">
          {corrections.length > 0 && (
            <span className="correction">
              {mixedMatches ? 'Also showing close matches for' : 'No exact match. Showing results for'}{' '}
              {corrections.map(([typed, words], i) => (
                <span key={typed}>
                  {i > 0 && ', '}
                  <b>{words.join(' / ')}</b>
                </span>
              ))}
              .{' '}
            </span>
          )}
          {summary}
        </div>
      </div>

      {offline && (
        <div className="banner">
          The search server has stopped (it shuts down after {status?.idleMinutes || 30} minutes without use). Run{' '}
          <code>bhavishya-file-search</code> in a terminal to start it again.
        </div>
      )}
      {error && !offline && <div className="banner">{error}</div>}

      <main ref={listRef} role="listbox" aria-label="Results" className={loading ? 'results loading' : 'results'}>
        {results.map((item, i) => (
          <Row
            key={item.path}
            item={item}
            home={home}
            selected={i === selected}
            isDownload={isDownloads}
            tagFuzzy={mixedMatches}
            onSelect={() => setSelected(i)}
            onReveal={reveal}
            onCopy={copyPath}
            onSearchInside={searchInside}
            onFindByName={findByName}
          />
        ))}

        {data && !results.length && !error && !offline && (
          <div className="empty">
            {firstBuild ? (
              <>
                <b>Building the index for the first time.</b>
                <span>{count(status.progress?.items)} items found so far. Results appear here as they are indexed.</span>
              </>
            ) : isDownloads ? (
              <>
                <b>No downloads {debouncedQ || kind || app ? 'match' : 'found'}.</b>
                <span>This view reads the download history of Chrome, Edge and Slack, plus files macOS marked as downloaded.</span>
              </>
            ) : (
              <>
                <b>Nothing matches{debouncedQ.trim() ? ` “${debouncedQ.trim()}”` : ''}.</b>
                <span>
                  {kind || inDir ? 'Try removing the type filter or the folder scope.' : 'Try fewer or shorter words. Folders such as Library and node_modules are not indexed.'}
                </span>
              </>
            )}
          </div>
        )}

        {data && results.length < data.total && (
          <button className="more" onClick={() => setLimit((n) => n + PAGE * 2)}>
            Show more ({count(data.total - results.length)}{data.capped ? '+' : ''} left)
          </button>
        )}
      </main>

      <footer className="keys">
        <span><kbd>↑</kbd><kbd>↓</kbd> select</span>
        <span><kbd>↵</kbd> show in Finder</span>
        <span><kbd>⌘</kbd><kbd>↵</kbd> open</span>
        <span><kbd>esc</kbd> clear</span>
      </footer>

      {toast && (
        <div key={toast.id} className={toast.bad ? 'toast bad' : 'toast'} role="status">
          {toast.text}
        </div>
      )}
    </div>
  );
}

function Chip({ on, onClick, n, hue, children }) {
  return (
    <button className={on ? 'chip on' : 'chip'} data-kind={hue} aria-pressed={on} onClick={onClick}>
      {hue && <i aria-hidden="true" />}
      {children}
      {n !== undefined && <small>{n}</small>}
    </button>
  );
}

function IndexStatus({ status, onRescan }) {
  if (!status) return <div className="index-status" />;
  let text;
  if (status.scanning) {
    const p = status.progress || {};
    text = !status.lastScan
      ? `Building index… ${count(p.items)} items`
      : p.phase === 'downloads'
        ? 'Reading download history…'
        : `Refreshing… ${count(p.items)} of ${count(status.total)} checked`;
  } else if (status.error) {
    text = `Last refresh failed: ${status.error}`;
  } else if (status.lastScan) {
    text = `${count(status.total)} items · refreshed ${relativeTime(status.lastScan.finishedAt)}`;
  } else {
    text = 'Not indexed yet';
  }
  return (
    <div className="index-status">
      <span className={status.scanning ? 'pulse' : ''} title={status.roots?.join('\n')}>
        {text}
      </span>
      <button onClick={onRescan} disabled={status.scanning}>
        Refresh
      </button>
    </div>
  );
}

function Preview({ item }) {
  const [failed, setFailed] = useState(false);
  const label = item.isDir ? '' : (item.ext || '').slice(0, 4).toUpperCase() || '·';
  const canPreview = PREVIEW_KINDS.has(item.kind) && item.present !== false && !failed;
  return (
    <span className="preview" data-kind={item.kind}>
      {item.isDir ? (
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6c.6 0 1.2.3 1.6.8l1 1.2h6.8A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.500 19h-13A2.5 2.5 0 0 1 3 16.500z" />
        </svg>
      ) : (
        <em>{label}</em>
      )}
      {canPreview && (
        <img
          src={`/api/thumb?path=${encodeURIComponent(item.path)}&v=${item.mtime}`}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

function Row({ item, home, selected, isDownload, tagFuzzy, onSelect, onReveal, onCopy, onSearchInside, onFindByName }) {
  const missing = item.present === false;
  const act = (fn) => (event) => {
    event.stopPropagation();
    fn(item);
  };
  const source = isDownload ? [item.app, item.profile, item.host].filter(Boolean).join(' · ') : '';
  return (
    <div
      role="option"
      aria-selected={selected}
      className={`row${selected ? ' selected' : ''}${missing ? ' missing' : ''}`}
      onClick={() => {
        onSelect();
        onReveal(item);
      }}
      onMouseMove={selected ? undefined : onSelect}
      title={missing ? 'Moved or deleted since it was downloaded' : `Show in Finder: ${item.path}`}
    >
      <Preview item={item} />
      <div className="text">
        <div className="name">
          {highlight(item.name, item.match).map((part, i) => (part.hit ? <mark key={i}>{part.text}</mark> : <span key={i}>{part.text}</span>))}
          {item.fuzzy && tagFuzzy && <span className="tag">close match</span>}
          {missing && <span className="tag warn">moved or deleted</span>}
        </div>
        <div className="where">
          {source && <span className="source">{source}</span>}
          <span className="dir">{tildify(item.dir, home)}</span>
        </div>
      </div>
      <div className="actions">
        {missing ? (
          <button onClick={act(onFindByName)} title="Look for a file with this name in the index">
            Find by name
          </button>
        ) : (
          <>
            {item.isDir && (
              <button onClick={act(onSearchInside)} title="Search only inside this folder">
                Search inside
              </button>
            )}
            <button onClick={act((it) => onReveal(it))} title="Show it selected inside its parent folder in Finder">
              Show in Finder
            </button>
            <button onClick={act((it) => onReveal(it, true))} title={item.isDir ? 'Open this folder in Finder' : 'Open with the default app'}>
              Open
            </button>
            <button onClick={act(onCopy)} title="Copy the full path">
              Copy path
            </button>
          </>
        )}
      </div>
      <div className="meta">
        <span title={fullTime(item.mtime)}>{relativeTime(item.mtime)}</span>
        <span>{item.isDir ? 'Folder' : fileSize(item.size)}</span>
      </div>
    </div>
  );
}
