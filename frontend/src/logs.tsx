import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { envUrl } from './api';
import { Badge, Card, Input, Select, toast } from './ui';
import { useReconnectingSocket } from './ws';

/**
 * Live logs of a container or a whole stack: coloured by level, searchable, and always following the newest line
 * until the reader scrolls up.
 */

const MAX_LINES = 3000;
/** New lines are shown in batches: a chatty container would otherwise re-render the list for each one. */
const FLUSH_MS = 100;

type Level = 'error' | 'warn' | 'info' | 'debug';

interface LogLine {
  id: number;
  container: string;
  /** As Docker wrote it, for sorting; '' if unknown. */
  time: string;
  /** Without escape sequences: what is searched, copied and downloaded. */
  text: string;
  /** The text in its colours, only if the container sent any. */
  parts: { text: string; tone: string }[] | null;
  level: Level | null;
}

// ---- Parsing ----

const TIMESTAMP_RE = /^(\d{4}-\d\d-\d\dT\S+) ?/;
const ESC = String.fromCharCode(27);
const COLOR_RE = new RegExp(`${ESC}\\[([0-9;]*)m`);
/** Cursor movement, window titles and the like: they mean nothing in a list of lines. */
const CONTROL_RE = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[A-Za-ln-z]|\\][^${String.fromCharCode(7)}]*${String.fromCharCode(7)}|[()][A-Z0-9])`,
  'g'
);

/** The eight ANSI colours, in shades that can be read on the dark background. */
const ANSI = [
  'text-slate-500',
  'text-rose-400',
  'text-emerald-400',
  'text-amber-300',
  'text-sky-400',
  'text-violet-400',
  'text-cyan-300',
  'text-slate-200'
];

function parseColors(raw: string): LogLine['parts'] {
  // split() with a group: text, codes, text, codes, text …
  const pieces = raw.split(COLOR_RE);
  if (pieces.length === 1) return null;
  const parts: { text: string; tone: string }[] = [];
  let color = '';
  let bold = false;
  pieces.forEach((piece, i) => {
    if (i % 2 === 0) {
      if (piece) parts.push({ text: piece, tone: `${color} ${bold ? 'font-bold' : ''}` });
      return;
    }
    const codes = piece.split(';').map(Number);
    for (let c = 0; c < codes.length; c++) {
      const code = codes[c];
      if (code === 0) [color, bold] = ['', false];
      else if (code === 1) bold = true;
      else if (code === 22) bold = false;
      else if (code === 39) color = '';
      else if (code >= 30 && code <= 37) color = ANSI[code - 30];
      else if (code >= 90 && code <= 97) color = ANSI[code - 90];
      // 256 and true colours: their parameters must not be read as codes of their own.
      else if (code === 38 || code === 48) c += codes[c + 1] === 5 ? 2 : 4;
    }
  });
  return parts;
}

const LEVELS: [Level, RegExp][] = [
  ['error', /^(err(or)?|fatal|crit(ical)?|panic|alert|emerg(ency)?|severe)$/i],
  ['warn', /^(warn(ing)?|wrn)$/i],
  ['info', /^(info(rmation)?|inf|notice|log)$/i],
  ['debug', /^(debug|dbg|trace|trc|verbose)$/i]
];
/** `level=warn`, `"level":"error"`, `"level":30` */
const LEVEL_FIELD_RE = /\b(?:level|lvl|severity)["']?\s*[=:]\s*["']?(\w+)/i;
const LEVEL_WORD_RE =
  /\b(error|err|fatal|critical|crit|panic|emerg|severe|warning|warn|wrn|info|inf|notice|debug|dbg|trace)\b/i;

const levelOf = (word: string) => LEVELS.find(([, re]) => re.test(word))?.[0] ?? null;

function detectLevel(text: string): Level | null {
  const field = LEVEL_FIELD_RE.exec(text)?.[1];
  if (field) {
    const n = Number(field);
    if (n >= 10) return n >= 50 ? 'error' : n >= 40 ? 'warn' : n >= 30 ? 'info' : 'debug';
    const level = levelOf(field);
    if (level) return level;
  }
  // Near the start, where loggers put it; further on it is more likely part of the message.
  const word = LEVEL_WORD_RE.exec(text.slice(0, 80))?.[1];
  if (word) return levelOf(word);
  return /\b\w*(Exception|Error)\b:/.test(text) ? 'error' : null;
}

function parseLine(id: number, container: string, raw: string): LogLine {
  const time = TIMESTAMP_RE.exec(raw);
  // A carriage return overwrites the line so far (progress bars): keep what would be visible.
  const body = (time ? raw.slice(time[0].length) : raw).replace(CONTROL_RE, '').split('\r').filter(Boolean).pop() ?? '';
  const parts = parseColors(body);
  const text = parts ? parts.map((p) => p.text).join('') : body;
  return { id, container, time: time?.[1] ?? '', text, parts, level: detectLevel(text) };
}

// ---- Receiving ----

interface Logs {
  lines: LogLine[];
  connected: boolean;
  clear: () => void;
}

/** Collects lines in order. After a reconnect the server starts with lines already shown: they are skipped. */
function useLogBuffer() {
  const [lines, setLines] = useState<LogLine[]>([]);
  const incoming = useRef<LogLine[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const nextId = useRef(0);
  const newest = useRef(new Map<string, string>());
  const shownBefore = useRef(new Map<string, string>());

  useEffect(() => () => clearTimeout(timer.current), []);

  const opened = useCallback(() => {
    shownBefore.current = new Map(newest.current);
  }, []);

  const push = useCallback((container: string, raw: string) => {
    const line = parseLine(nextId.current++, container, raw);
    if (line.time && line.time <= (shownBefore.current.get(container) ?? '')) return;
    if (line.time > (newest.current.get(container) ?? '')) newest.current.set(container, line.time);
    incoming.current.push(line);
    timer.current ??= setTimeout(() => {
      timer.current = undefined;
      const batch = incoming.current;
      incoming.current = [];
      setLines((prev) => {
        const all = [...prev, ...batch];
        // Each container's past arrives on its own: put them in order together.
        if (all.some((l, i) => i > 0 && l.time && l.time < all[i - 1].time))
          all.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : a.id - b.id));
        return all.slice(-MAX_LINES);
      });
    }, FLUSH_MS);
  }, []);

  const clear = useCallback(() => {
    incoming.current = [];
    setLines([]);
  }, []);

  return { lines, push, opened, clear };
}

function useContainerLogs(id: string): Logs {
  const { lines, push, opened, clear } = useLogBuffer();
  const [error, setError] = useState('');
  const { connected } = useReconnectingSocket<{ t: 'o' | 'err'; d?: string }>(
    `/api/ws/logs?container=${encodeURIComponent(id)}`,
    (msg) => {
      if (msg.t === 'o') push('', msg.d ?? '');
      else if (msg.d && msg.d !== error) {
        setError(msg.d);
        push('', `error: ${msg.d}`);
      }
    },
    { maxDelayMs: 8000, onOpen: opened }
  );
  return { lines, connected, clear };
}

function useProjectLogs(url: string): Logs {
  const { lines, push, opened, clear } = useLogBuffer();
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    let es: EventSource;
    let timer: ReturnType<typeof setTimeout>;
    const connect = () => {
      es = new EventSource(envUrl(`${url}?follow=1&tail=500`));
      es.onopen = () => {
        opened();
        setConnected(true);
      };
      es.onmessage = (ev) => {
        const msg = JSON.parse(ev.data as string) as { name: string; line: string };
        push(msg.name, msg.line);
      };
      es.onerror = () => {
        setConnected(false);
        // A dropped connection is retried by the browser, a refused one is not.
        if (es.readyState === EventSource.CLOSED) timer = setTimeout(connect, 5000);
      };
    };
    connect();
    return () => {
      clearTimeout(timer);
      es.close();
    };
  }, [url, push, opened]);
  return { lines, connected, clear };
}

// ---- Cards ----

export function ContainerLogsCard({ id, name }: { id: string; name: string }) {
  return <LogsCard logs={useContainerLogs(id)} fileName={name} />;
}

/** Logs of all containers of a stack together. `url` is the stack's log endpoint. */
export function StackLogsCard({ url, project }: { url: string; project: string }) {
  return <LogsCard logs={useProjectLogs(url)} fileName={project} project={project} />;
}

type LevelFilter = 'all' | 'warn' | 'error';
const passes = (level: Level | null, filter: LevelFilter) =>
  filter === 'all' || level === 'error' || (filter === 'warn' && level === 'warn');

const ROW_TONE: Record<Level, string> = {
  error: 'border-rose-500 bg-rose-500/10 text-rose-100',
  warn: 'border-amber-400 bg-amber-400/10 text-amber-100',
  info: 'border-transparent text-slate-200',
  debug: 'border-transparent text-slate-500'
};

/** Tells the containers of a stack apart, next to their name. */
const NAME_TONES = [
  'text-cyan-300',
  'text-amber-300',
  'text-violet-300',
  'text-emerald-300',
  'text-pink-300',
  'text-sky-300'
];

/** A setting remembered in this browser. */
function useStoredFlag(key: string, initial: boolean) {
  const [on, setOn] = useState(() => {
    const saved = localStorage.getItem(key);
    return saved === null ? initial : saved === '1';
  });
  const toggle = () => {
    localStorage.setItem(key, on ? '0' : '1');
    setOn(!on);
  };
  return [on, toggle] as const;
}

/** The clipboard API only exists on HTTPS pages; many installations run on plain HTTP in the home network. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

const clock = (time: string) => new Date(time).toLocaleTimeString([], { hour12: false });

function LogsCard({ logs, fileName, project }: { logs: Logs; fileName: string; project?: string }) {
  const { lines, connected, clear } = logs;
  const [query, setQuery] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [container, setContainer] = useState('');
  const [wrap, toggleWrap] = useStoredFlag('dwui.logs.wrap', true);
  const [times, toggleTimes] = useStoredFlag('dwui.logs.times', true);
  const [full, setFull] = useState(false);

  const box = useRef<HTMLDivElement | null>(null);
  /** Whether the view sticks to the newest line; scrolling up lets go of it. */
  const [following, setFollowing] = useState(true);
  /** The newest line when the reader scrolled up, to count what came since. */
  const [leftAt, setLeftAt] = useState(0);

  // Every container that has logged something, in a fixed order so that its colour stays.
  const [containers, setContainers] = useState<string[]>([]);
  useEffect(() => {
    if (!project) return;
    setContainers((known) => {
      const fresh = [...new Set(lines.map((l) => l.container))].filter((n) => !known.includes(n));
      return fresh.length ? [...known, ...fresh.sort()] : known;
    });
  }, [lines, project]);

  const term = query.trim().toLowerCase();
  const shown = useMemo(
    () =>
      lines.filter(
        (l) =>
          passes(l.level, level) &&
          (!container || l.container === container) &&
          (!term || l.text.toLowerCase().includes(term))
      ),
    [lines, level, container, term]
  );
  const missed = following ? 0 : shown.filter((l) => l.id > leftAt).length;

  useLayoutEffect(() => {
    if (following && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown, following, full, wrap, times]);

  useEffect(() => {
    if (!full) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setFull(false);
    window.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [full]);

  function onScroll() {
    const el = box.current;
    if (!el) return;
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
    if (atEnd === following) return;
    if (!atEnd) setLeftAt(lines.reduce((max, l) => Math.max(max, l.id), 0));
    setFollowing(atEnd);
  }

  /** "shop-web-1" of the stack "shop" is just "web-1". */
  const shortName = (name: string) =>
    project && name.startsWith(`${project}-`) ? name.slice(project.length + 1) : name;

  const asText = () =>
    shown.map((l) => [l.time, project && shortName(l.container), l.text].filter(Boolean).join(' ')).join('\n');

  async function copy() {
    const ok = await copyText(asText());
    toast(ok ? `${shown.length} lines copied` : 'Could not copy to the clipboard', ok ? 'success' : 'error');
  }

  function download() {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([`${asText()}\n`], { type: 'text/plain' }));
    link.download = `${fileName}-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.log`;
    link.click();
    URL.revokeObjectURL(link.href);
  }

  const filtered = level !== 'all' || !!container || !!term;

  const content = (
    <div className={full ? 'flex min-h-0 flex-1 flex-col' : ''}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search logs…"
          aria-label="Search logs"
          className="w-full sm:w-56"
        />
        <Select
          value={level}
          onChange={(e) => setLevel(e.target.value as LevelFilter)}
          aria-label="Level"
          className="min-w-0 flex-1 sm:flex-none"
        >
          <option value="all">All levels</option>
          <option value="warn">Warnings & errors</option>
          <option value="error">Errors only</option>
        </Select>
        {containers.length > 1 && (
          <Select
            value={container}
            onChange={(e) => setContainer(e.target.value)}
            aria-label="Container"
            className="min-w-0 flex-1 sm:flex-none"
          >
            <option value="">All containers</option>
            {containers.map((n) => (
              <option key={n} value={n}>
                {shortName(n)}
              </option>
            ))}
          </Select>
        )}
        <div className="flex flex-wrap gap-1 sm:ml-auto">
          <Tool on={times} onClick={toggleTimes} title="Show when each line was logged">
            Time
          </Tool>
          <Tool on={wrap} onClick={toggleWrap} title="Break long lines">
            Wrap
          </Tool>
          <Tool onClick={() => void copy()} disabled={shown.length === 0} title="Copy the lines shown">
            Copy
          </Tool>
          <Tool onClick={download} disabled={shown.length === 0} title="Save the lines shown as a file">
            Save
          </Tool>
          <Tool onClick={clear} disabled={lines.length === 0} title="Empty the view; the logs themselves are kept">
            Clear
          </Tool>
          <Tool
            on={full}
            onClick={() => setFull(!full)}
            title={full ? 'Back to the page (Esc)' : 'Use the whole window'}
          >
            {full ? 'Close' : 'Expand'}
          </Tool>
        </div>
      </div>

      <div className={`relative ${full ? 'min-h-0 flex-1' : ''}`}>
        <div
          ref={box}
          onScroll={onScroll}
          tabIndex={0}
          role="log"
          aria-label="Log output"
          className={`overflow-auto rounded-lg border border-slate-800 bg-slate-950 py-2 font-mono text-xs leading-5 ${
            full ? 'h-full' : 'h-96 sm:h-[32rem]'
          }`}
        >
          {shown.length === 0 ? (
            <p className="px-3 text-slate-500">
              {lines.length > 0 && filtered
                ? 'No line matches the filter.'
                : connected
                  ? 'Waiting for output…'
                  : 'Connecting…'}
            </p>
          ) : (
            <div className={wrap ? '' : 'w-max min-w-full'}>
              {shown.map((l) => (
                <Row
                  key={l.id}
                  line={l}
                  name={project ? shortName(l.container) : ''}
                  nameTone={NAME_TONES[Math.max(0, containers.indexOf(l.container)) % NAME_TONES.length]}
                  showTime={times}
                  wrap={wrap}
                  term={term}
                />
              ))}
            </div>
          )}
        </div>
        {!following && shown.length > 0 && (
          <button
            type="button"
            onClick={() => setFollowing(true)}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-cyan-600 px-4 py-2 text-xs font-medium text-white shadow-lg shadow-black/50 hover:bg-cyan-500 sm:py-1.5"
          >
            ↓ {missed > 0 ? `${missed} new ${missed === 1 ? 'line' : 'lines'}` : 'Jump to latest'}
          </button>
        )}
      </div>
      <div className="mt-1.5 text-xs text-slate-500">
        {filtered ? `${shown.length} of ${lines.length} lines` : `${lines.length} lines`}
        {lines.length >= MAX_LINES && ' · older ones are dropped'}
      </div>
    </div>
  );

  const status = !connected ? (
    <Badge>connecting…</Badge>
  ) : following ? (
    <Badge tone="green">live</Badge>
  ) : (
    <Badge tone="amber" title="New lines keep coming in below">
      scrolled up
    </Badge>
  );

  if (full)
    return (
      <div
        className="fixed inset-0 z-50 flex flex-col bg-slate-900 p-3"
        role="dialog"
        aria-label={`Logs of ${fileName}`}
      >
        <div className="mb-2 flex items-center justify-between gap-3">
          <h3 className="truncate text-sm font-semibold text-slate-100">Logs · {fileName}</h3>
          {status}
        </div>
        {content}
      </div>
    );
  return (
    <Card title="Logs" action={status}>
      {content}
    </Card>
  );
}

function Tool({
  on,
  children,
  ...props
}: {
  /** For switches: whether it is on. */
  on?: boolean;
  onClick: () => void;
  disabled?: boolean;
  title: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      {...props}
      className={`whitespace-nowrap rounded-md px-2.5 py-2 text-xs font-medium disabled:opacity-40 sm:py-1.5 ${
        on ? 'bg-cyan-500/15 text-cyan-300' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
      }`}
    >
      {children}
    </button>
  );
}

const Row = memo(function Row({
  line,
  name,
  nameTone,
  showTime,
  wrap,
  term
}: {
  line: LogLine;
  name: string;
  nameTone: string;
  showTime: boolean;
  wrap: boolean;
  term: string;
}) {
  return (
    <div
      className={`border-l-2 px-2.5 hover:bg-slate-800/60 ${wrap ? 'whitespace-pre-wrap break-words [overflow-wrap:anywhere] sm:flex' : 'flex whitespace-pre'} ${ROW_TONE[line.level ?? 'info']}`}
    >
      {showTime && line.time && (
        <span className="mr-2.5 shrink-0 select-none text-slate-500" title={new Date(line.time).toLocaleString()}>
          {clock(line.time)}
        </span>
      )}
      {name && <span className={`mr-2.5 shrink-0 select-none ${nameTone}`}>{name}</span>}
      <span className="min-w-0">
        {term ? (
          <Marked text={line.text} term={term} />
        ) : line.parts ? (
          line.parts.map((p, i) => (
            <span key={i} className={p.tone}>
              {p.text}
            </span>
          ))
        ) : (
          line.text
        )}
      </span>
    </div>
  );
});

/** The text with every occurrence of the (lower-case) search term highlighted. */
function Marked({ text, term }: { text: string; term: string }) {
  const lower = text.toLowerCase();
  const out: ReactNode[] = [];
  let from = 0;
  for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, from)) {
    out.push(text.slice(from, at));
    from = at + term.length;
    out.push(
      <mark key={at} className="rounded-sm bg-amber-300 text-slate-950">
        {text.slice(at, from)}
      </mark>
    );
  }
  return (
    <>
      {out}
      {text.slice(from)}
    </>
  );
}
