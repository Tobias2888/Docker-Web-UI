import { useCallback, useEffect, useState } from 'react';
import { NavLink, Outlet, Link, useLocation, useNavigate } from 'react-router-dom';
import { useSelfInfo } from './selfUpdate';
import { getCurrentEnv } from './api';
import { EnvironmentSwitcher } from './environments';
import { useAuth } from './auth';
import UserEditModal from './UserEdit';
import { Badge, NAV_SHORTCUTS, ShortcutsHelp } from './ui';
import type { Role } from './types';

const navItems = [
  { to: '/', label: 'Dashboard', icon: '◧', show: () => true, end: true, shortcut: 'G D' },
  { to: '/stacks', label: 'Stacks', icon: '▤', show: () => true, shortcut: 'G S' },
  { to: '/containers', label: 'Containers', icon: '◫', show: () => true, shortcut: 'G C' },
  { to: '/images', label: 'Images', icon: '❖', show: () => true, shortcut: 'G I' },
  { to: '/volumes', label: 'Volumes', icon: '▦', show: () => true, shortcut: 'G V' },
  { to: '/networks', label: 'Networks', icon: '⌗', show: () => true, shortcut: 'G N' },
  { to: '/system', label: 'System', icon: '⟳', show: (role: Role) => role !== 'stack_member', shortcut: 'G Y' },
  { to: '/agents', label: 'AI agents', icon: '✦', show: () => true },
  { to: '/servers', label: 'Servers', icon: '⧉', show: (role: Role) => role === 'admin' },
  { to: '/registries', label: 'Registries', icon: '⇅', show: (role: Role) => role === 'admin' },
  { to: '/activity', label: 'Activity', icon: '☰', show: (role: Role) => role === 'admin' },
  { to: '/webhooks', label: 'Webhooks', icon: '↯', show: (role: Role) => role === 'admin' },
  { to: '/admin', label: 'Admin', icon: '⚙', show: (role: Role) => role === 'admin' }
];

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
  );
}

export default function Layout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const { info: self } = useSelfInfo(user?.role === 'admin');
  const location = useLocation();
  // The mobile menu closes once a page is chosen.
  useEffect(() => setMenuOpen(false), [location.pathname]);
  // Pages remount when the environment changes, so their data and live streams come from the new host.
  const [envKey, setEnvKey] = useState(getCurrentEnv);
  const switchEnv = useCallback(
    (slug: string) => {
      setEnvKey(slug);
      // Detail pages (a stack, a container) belong to the old host: go to the section's list.
      const section = location.pathname.split('/')[1];
      navigate(section ? `/${section}` : '/');
    },
    [location.pathname, navigate]
  );

  useEffect(() => {
    let pendingG = false;
    let pendingTimer: ReturnType<typeof setTimeout> | undefined;

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'k' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        document.querySelector<HTMLInputElement>('input[placeholder*="Filter"]')?.focus();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
      if (e.key === '?') {
        setShortcutsOpen(true);
        return;
      }
      const key = e.key.toLowerCase();
      if (pendingG) {
        pendingG = false;
        clearTimeout(pendingTimer);
        const target = NAV_SHORTCUTS[key];
        if (target) navigate(target.path);
        return;
      }
      if (key === 'g') {
        pendingG = true;
        pendingTimer = setTimeout(() => (pendingG = false), 1500);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      clearTimeout(pendingTimer);
    };
  }, [navigate]);

  if (!user) return null;
  const role = user.role;
  const selfUpdate = self?.updateStatus === 'update_available';

  const sidebar = (
    <>
      <div className="flex items-center border-b border-slate-800 px-4 py-3">
        <Link to="/" className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-cyan-600 text-sm font-black text-white">
            D
          </span>
          <span className="flex flex-col leading-tight">
            <span className="text-sm font-bold tracking-tight text-slate-100">Docker Web UI</span>
            <span className="font-mono text-[11px] text-slate-500" title="Docker Web UI version">
              v{__APP_VERSION__}
            </span>
          </span>
        </Link>
        <button
          type="button"
          onClick={() => setMenuOpen(false)}
          aria-label="Close menu"
          className="-mr-2 ml-auto flex h-9 w-9 items-center justify-center rounded-md text-slate-400 hover:bg-slate-800 md:hidden"
        >
          ✕
        </button>
      </div>
      <EnvironmentSwitcher onSwitch={switchEnv} />
      <nav className="flex-1 space-y-0.5 overflow-y-auto p-2">
        {navItems
          .filter((n) => n.show(role))
          .map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.end}
              className={({ isActive }) =>
                `flex items-center gap-2.5 rounded-md px-3 py-2.5 text-sm md:py-2 ${
                  isActive ? 'bg-cyan-500/10 text-cyan-300' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                }`
              }
            >
              <span className="w-4 text-center">{n.icon}</span>
              {n.label}
              {n.to === '/admin' && selfUpdate && (
                <span
                  className="h-2 w-2 rounded-full bg-cyan-400"
                  title="A new version of Docker Web UI is available"
                />
              )}
              {n.shortcut && (
                <span className="ml-auto hidden font-mono text-xs text-slate-500 md:inline">{n.shortcut}</span>
              )}
            </NavLink>
          ))}
      </nav>
      <div className="flex items-center gap-2 border-t border-slate-800 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <button
          type="button"
          onClick={() => setProfileOpen(true)}
          title="Edit your name, email and password"
          className="min-w-0 flex-1 rounded-md px-1 py-0.5 text-left hover:bg-slate-800"
        >
          <div className="truncate text-xs font-medium text-slate-200">{user.name}</div>
          <div className="flex items-center gap-1 truncate">
            <Badge>{user.role}</Badge>
          </div>
        </button>
        <button
          onClick={() => {
            void logout();
          }}
          className="rounded-md px-2 py-1.5 text-xs text-slate-500 hover:bg-slate-800 hover:text-slate-200"
        >
          Sign out
        </button>
      </div>
    </>
  );

  const current = navItems.find((n) => (n.end ? location.pathname === n.to : location.pathname.startsWith(n.to)));

  return (
    <div className="flex h-full flex-col md:flex-row">
      {/* Phones and small tablets: a top bar; the menu slides in from the left. */}
      <header className="flex shrink-0 items-center gap-2 border-b border-slate-800 bg-slate-900/80 px-2 pt-[env(safe-area-inset-top)] md:hidden">
        <button
          type="button"
          onClick={() => setMenuOpen(true)}
          aria-label="Open menu"
          aria-expanded={menuOpen}
          className="flex h-11 w-11 items-center justify-center rounded-md text-lg text-slate-300 hover:bg-slate-800"
        >
          ☰
        </button>
        <Link to="/" className="flex min-w-0 items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-cyan-600 text-sm font-black text-white">
            D
          </span>
          <span className="truncate text-sm font-semibold text-slate-100">{current?.label ?? 'Docker Web UI'}</span>
        </Link>
      </header>
      {menuOpen && (
        <div className="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm md:hidden" onClick={() => setMenuOpen(false)} />
      )}
      <aside
        className={`fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col border-r border-slate-800 bg-slate-900 pt-[env(safe-area-inset-top)] shadow-2xl transition-transform duration-200 md:static md:z-auto md:w-56 md:translate-x-0 md:bg-slate-900/80 md:pt-0 md:shadow-none ${
          menuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {sidebar}
      </aside>
      <main className="min-w-0 flex-1 overflow-y-auto p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:p-5">
        <Outlet key={envKey} />
      </main>
      <UserEditModal target={profileOpen ? user : null} onClose={() => setProfileOpen(false)} />
      <ShortcutsHelp open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
    </div>
  );
}
