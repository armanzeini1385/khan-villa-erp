import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LayoutDashboard, Users, Building2, Briefcase, CalendarDays, CheckSquare, UsersRound, Wallet, BarChart3,
  Sparkles, Settings, Search, Sun, Moon, Menu, LogOut, ShieldCheck, X,
} from 'lucide-react';
import { api, get, post } from './api';
import { AppContext, Me, Route, parseHash, navigate } from './context';
import { ToastProvider, PageLoader, useToast } from './ui';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Customers from './pages/Customers';
import CustomerDetail from './pages/CustomerDetail';
import Properties from './pages/Properties';
import Pipeline from './pages/Pipeline';
import Visits from './pages/Visits';
import Tasks from './pages/Tasks';
import Staff from './pages/Staff';
import Finance from './pages/Finance';
import Reports from './pages/Reports';
import Assistant from './pages/Assistant';
import SettingsPage from './pages/Settings';

const NAV_ICONS: Record<string, React.ReactNode> = {
  dashboard: <LayoutDashboard size={18} />,
  customers: <Users size={18} />,
  properties: <Building2 size={18} />,
  pipeline: <Briefcase size={18} />,
  visits: <CalendarDays size={18} />,
  tasks: <CheckSquare size={18} />,
  staff: <UsersRound size={18} />,
  finance: <Wallet size={18} />,
  reports: <BarChart3 size={18} />,
  assistant: <Sparkles size={18} />,
  settings: <Settings size={18} />,
};

const PAGE_TITLES: Record<string, string> = {
  dashboard: 'داشبورد',
  customers: 'مشتریان و سرنخ‌ها',
  properties: 'فایل‌های ملکی',
  pipeline: 'تطبیق و قیف فروش',
  visits: 'جلسات و بازدیدها',
  tasks: 'وظایف و پیگیری‌ها',
  staff: 'کارکنان و ساختار',
  finance: 'مالی و قراردادها',
  reports: 'گزارش‌ها',
  assistant: 'دستیار و خودکارسازی',
  settings: 'تنظیمات محیط نمایشی',
};

function getInitialTheme(): 'light' | 'dark' {
  const current = document.documentElement.dataset.theme;
  return current === 'dark' ? 'dark' : 'light';
}

function GlobalSearch({ onPick }: { onPick?: () => void }) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (q.trim().length < 2) {
      setItems([]);
      setOpen(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const data = await get(`/api/search?q=${encodeURIComponent(q.trim())}`);
        if (!cancelled) {
          setItems(data.items || []);
          setOpen(true);
        }
      } catch {
        if (!cancelled) setItems([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [q]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, []);

  const typeLabels: Record<string, string> = { customer: 'مشتری', property: 'فایل', contract: 'قرارداد', staff: 'کارمند' };

  return (
    <div className="global-search" ref={boxRef}>
      <Search size={17} className="search-icon" />
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onFocus={() => { if (items.length) setOpen(true); }}
        placeholder="جست‌وجوی مشتری، فایل، قرارداد یا کارمند…"
        aria-label="جست‌وجوی سراسری"
      />
      {q ? (
        <button className="icon-btn ghost search-clear" onClick={() => { setQ(''); setItems([]); setOpen(false); }} aria-label="پاک کردن جست‌وجو">
          <X size={14} />
        </button>
      ) : null}
      {open ? (
        <div className="search-pop">
          {loading ? <div className="search-empty">در حال جست‌وجو…</div> : null}
          {!loading && items.length === 0 ? <div className="search-empty">نتیجه‌ای در محدودهٔ دسترسی شما پیدا نشد.</div> : null}
          {items.map((item) => (
            <button
              key={`${item.type}-${item.id}`}
              className="search-item"
              onClick={() => {
                window.location.hash = (item.href || '').replace(/^#/, '');
                setOpen(false);
                setQ('');
                onPick?.();
              }}
            >
              <span className="search-type">{typeLabels[item.type] || item.type}</span>
              <span className="search-text">
                <strong>{item.title}</strong>
                <small>{item.subtitle}</small>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Shell({ me, route, onLogout, theme, toggleTheme }: { me: Me; route: Route; onLogout: () => void; theme: 'light' | 'dark'; toggleTheme: () => void }) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [userMenu, setUserMenu] = useState(false);
  const currentPage = route.page === 'customers' && route.id ? 'customers' : route.page;
  const menuKeys = me.menu.map((m) => m.key);
  const allowed = route.page === 'dashboard' ? true : menuKeys.includes(route.page) || (route.page === 'customers' && menuKeys.includes('customers'));

  useEffect(() => {
    setSidebarOpen(false);
    setUserMenu(false);
  }, [route.raw]);

  useEffect(() => {
    const title = PAGE_TITLES[route.page] || 'خان ویلا';
    document.title = `${title} | خان ویلا`;
  }, [route.page]);

  let pageContent: React.ReactNode;
  if (!allowed) {
    pageContent = (
      <div className="panel" style={{ maxWidth: 520, margin: '40px auto', textAlign: 'center', padding: 32 }}>
        <ShieldCheck size={36} style={{ opacity: 0.5 }} />
        <h3 style={{ margin: '12px 0 6px' }}>دسترسی به این بخش برای نقش شما مجاز نیست</h3>
        <p className="muted">این محدودیت در سرور اعمال می‌شود؛ حتی با تایپ مستقیم نشانی نیز داده‌ای برگردانده نمی‌شود.</p>
        <button className="btn" onClick={() => navigate('/dashboard')}>بازگشت به داشبورد</button>
      </div>
    );
  } else {
    switch (route.page) {
      case 'dashboard': pageContent = <Dashboard />; break;
      case 'customers': pageContent = route.id ? <CustomerDetail route={route} /> : <Customers route={route} />; break;
      case 'properties': pageContent = <Properties route={route} />; break;
      case 'pipeline': pageContent = <Pipeline />; break;
      case 'visits': pageContent = <Visits route={route} />; break;
      case 'tasks': pageContent = <Tasks route={route} />; break;
      case 'staff': pageContent = <Staff route={route} />; break;
      case 'finance': pageContent = <Finance route={route} />; break;
      case 'reports': pageContent = <Reports />; break;
      case 'assistant': pageContent = <Assistant />; break;
      case 'settings': pageContent = <SettingsPage />; break;
      default:
        pageContent = (
          <div className="panel" style={{ maxWidth: 480, margin: '40px auto', textAlign: 'center', padding: 32 }}>
            <h3>صفحه پیدا نشد</h3>
            <p className="muted">نشانی واردشده در سامانه وجود ندارد.</p>
            <button className="btn" onClick={() => navigate('/dashboard')}>بازگشت به داشبورد</button>
          </div>
        );
    }
  }

  return (
    <div className="app-shell">
      <aside className={sidebarOpen ? 'sidebar open' : 'sidebar'} aria-label="ناوبری اصلی">
        <div className="brand-card">
          <img src={`${import.meta.env.BASE_URL}assets/khan-villa-logo.png`} alt="خان ویلا" />
        </div>
        <div className="sidebar-section-label">فضای کاری</div>
        <nav className="nav-list">
          {me.menu.map((item) => (
            <a
              key={item.key}
              href={`#/${item.key}`}
              className={currentPage === item.key ? 'nav-item active' : 'nav-item'}
              onClick={() => setSidebarOpen(false)}
            >
              <span className="nav-icon">{NAV_ICONS[item.key] || <LayoutDashboard size={18} />}</span>
              <span>{item.label}</span>
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="sidebar-demo-note">
            <span className="demo-dot" />
            <div>
              <strong>محیط نمایشی</strong>
              <small>دادهٔ ساختگی · بدون ارسال واقعی</small>
            </div>
          </div>
          <div className="sidebar-user">
            <span className="avatar">{me.user.full_name?.slice(0, 1)}</span>
            <div className="sidebar-user-text">
              <strong>{me.user.full_name}</strong>
              <small>{me.role_meta.label}</small>
            </div>
            <button className="icon-btn ghost-light" onClick={onLogout} title="خروج از حساب" aria-label="خروج از حساب">
              <LogOut size={17} />
            </button>
          </div>
        </div>
      </aside>
      {sidebarOpen ? <div className="sidebar-overlay" onClick={() => setSidebarOpen(false)} /> : null}
      <div className="main">
        <header className="topbar">
          <button className="icon-btn mobile-menu" onClick={() => setSidebarOpen(true)} aria-label="باز کردن منو">
            <Menu size={20} />
          </button>
          <GlobalSearch />
          <div className="topbar-actions">
            <span className="demo-badge" title="همهٔ داده‌ها ساختگی است و هیچ سرویس خارجی فراخوانی نمی‌شود">
              <i className="demo-dot" />
              DEMO ENVIRONMENT
            </span>
            <button className="icon-btn" onClick={toggleTheme} title={theme === 'light' ? 'رفتن به حالت تاریک' : 'رفتن به حالت روشن'} aria-label="تغییر پوسته">
              {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
            </button>
            <div className="user-chip-wrap">
              <button className="user-chip" onClick={() => setUserMenu((v) => !v)} aria-label="حساب کاربری">
                <span className="avatar small">{me.user.full_name?.slice(0, 1)}</span>
                <span className="user-chip-text">
                  <strong>{me.user.full_name}</strong>
                  <small>{me.role_meta.label}</small>
                </span>
              </button>
              {userMenu ? (
                <div className="user-drop">
                  <div className="user-drop-head">
                    <strong>{me.user.full_name}</strong>
                    <small>{me.user.title} · {me.user.unit_name || '—'}</small>
                    <small className="mono">{me.user.code}</small>
                  </div>
                  <button className="user-drop-item" onClick={onLogout}>
                    <LogOut size={16} /> خروج از حساب
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </header>
        <main className="content" key={route.raw + me.user.id}>{pageContent}</main>
      </div>
    </div>
  );
}

function Root() {
  const [me, setMe] = useState<Me | null>(null);
  const [booting, setBooting] = useState(true);
  const [theme, setTheme] = useState<'light' | 'dark'>(getInitialTheme);
  const [route, setRoute] = useState<Route>(parseHash);
  const toast = useToast();

  useEffect(() => {
    const onHash = () => setRoute(parseHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('kv-theme', theme); } catch { /* ignore */ }
  }, [theme]);

  const refreshMe = useCallback(async () => {
    try {
      const data = await api('/api/auth/me');
      setMe(data);
    } catch {
      setMe(null);
    }
  }, []);

  useEffect(() => {
    refreshMe().finally(() => setBooting(false));
  }, [refreshMe]);

  const toggleTheme = useCallback(() => setTheme((t) => (t === 'light' ? 'dark' : 'light')), []);

  const logout = useCallback(async () => {
    try { await post('/api/auth/logout'); } catch { /* ignore */ }
    setMe(null);
    window.location.hash = '';
  }, []);

  const can = useCallback((perm: string) => Boolean(me?.permissions.includes(perm)), [me]);

  const ctxValue = useMemo(() => (me ? {
    me, can, navigate, refreshMe, logout, theme, toggleTheme,
  } : null), [me, can, refreshMe, logout, theme, toggleTheme]);

  if (booting) {
    return <div className="boot-screen"><PageLoader /></div>;
  }
  if (!me || !ctxValue) {
    return (
      <Login
        theme={theme}
        toggleTheme={toggleTheme}
        onLoggedIn={(data: Me) => {
          setMe(data);
          if (!window.location.hash) window.location.hash = '#/dashboard';
          toast(`خوش آمدید، ${data.user.full_name}`, 'success');
        }}
      />
    );
  }
  return (
    <AppContext.Provider value={ctxValue}>
      <Shell me={me} route={route} onLogout={logout} theme={theme} toggleTheme={toggleTheme} />
    </AppContext.Provider>
  );
}

export default function App() {
  return (
    <ToastProvider>
      <Root />
    </ToastProvider>
  );
}
