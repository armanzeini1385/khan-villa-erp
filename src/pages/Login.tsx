import React, { useEffect, useState } from 'react';
import { Moon, Sun, LogIn, ShieldCheck, SunMoon, Sparkles } from 'lucide-react';
import { get, post, ApiError } from '../api';
import { Me } from '../context';
import { useToast } from '../ui';
import { classNames } from '../utils';

export default function Login({ theme, toggleTheme, onLoggedIn }: { theme: 'light' | 'dark'; toggleTheme: () => void; onLoggedIn: (me: Me) => void }) {
  const toast = useToast();
  const [accounts, setAccounts] = useState<any[]>([]);
  const [username, setUsername] = useState('manager');
  const [password, setPassword] = useState('demo1234');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    get('/api/demo/accounts').then((data) => setAccounts(data.accounts || [])).catch(() => setAccounts([]));
  }, []);

  const doLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy('form');
    try {
      const data = await post('/api/auth/login', { username, password });
      onLoggedIn(data);
    } catch (err: any) {
      setError(err instanceof ApiError ? err.message : 'ورود ناموفق بود');
    } finally {
      setBusy(null);
    }
  };

  const quickLogin = async (accountUsername: string) => {
    setError('');
    setBusy(accountUsername);
    try {
      const data = await post('/api/auth/demo-login', { username: accountUsername });
      onLoggedIn(data);
    } catch (err: any) {
      const msg = err instanceof ApiError ? err.message : 'ورود نمایشی ناموفق بود';
      setError(msg);
      toast(msg, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="login-page">
      <button className="icon-btn theme-fab" onClick={toggleTheme} aria-label="تغییر پوسته" title={theme === 'light' ? 'حالت تاریک' : 'حالت روشن'}>
        {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
      </button>
      <div className="login-art">
        <div className="login-logo">
          <img src={`${import.meta.env.BASE_URL}assets/khan-villa-logo.png`} alt="خان ویلا" />
        </div>
        <span className="demo-badge on-dark"><i className="demo-dot" /> DEMO ENVIRONMENT</span>
        <h1>سامانهٔ مدیریت املاک خان ویلا</h1>
        <p className="login-lead">
          نسخهٔ نمایشی مستقل برای مدیریت مشتریان، فایل‌های ملکی، بازدیدها، قیف فروش، قراردادها و تسویهٔ کمیسیون.
          همهٔ داده‌ها ساختگی است و هیچ پیام یا پرداخت واقعی انجام نمی‌شود.
        </p>
        <ul className="login-points">
          <li><ShieldCheck size={18} /> کنترل دسترسی و محدودهٔ داده در سمت سرور، نه فقط پنهان‌کردن دکمه‌ها</li>
          <li><Sparkles size={18} /> تطبیق توضیح‌پذیر مشتری با فایل و دستیار محلی بدون سرویس بیرونی</li>
          <li><SunMoon size={18} /> پوستهٔ روشن و تاریک با فونت پیدا و رنگ سازمانی مینیمال</li>
        </ul>
        <div className="login-art-foot">همهٔ اطلاعات، شماره‌ها و مبالغ این محیط ساختگی و با برچسب DEMO هستند.</div>
      </div>
      <div className="login-panel">
        <div className="login-card">
          <div className="login-card-head">
            <h2>ورود به سامانه</h2>
            <p>برای ورود سریع یکی از نقش‌های نمایشی را انتخاب کنید یا نام کاربری و رمز را وارد کنید.</p>
          </div>
          {error ? <div className="error-box" role="alert">{error}</div> : null}
          <form onSubmit={doLogin} className="login-form">
            <label className="field">
              <span className="field-label">نام کاربری</span>
              <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" dir="ltr" />
            </label>
            <label className="field">
              <span className="field-label">رمز عبور</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" dir="ltr" />
              <span className="field-hint">رمز همهٔ حساب‌های نمایشی: <code dir="ltr">demo1234</code></span>
            </label>
            <button className="btn btn-primary btn-block" type="submit" disabled={busy !== null}>
              <LogIn size={17} /> {busy === 'form' ? 'در حال ورود…' : 'ورود با نام کاربری'}
            </button>
          </form>

          <div className="login-divider"><span>ورود سریع نمایشی</span></div>
          <div className="account-grid">
            {accounts.map((acc) => (
              <button
                key={acc.username}
                className={classNames('account-card', busy === acc.username && 'busy')}
                onClick={() => quickLogin(acc.username)}
                disabled={busy !== null}
                type="button"
              >
                <span className="account-role">{acc.label}</span>
                <small>{acc.hint}</small>
                <code dir="ltr">{acc.username}</code>
              </button>
            ))}
          </div>
          <p className="login-note">این صفحه فقط برای محیط نمایشی است؛ حساب‌های بالا ساختگی‌اند و هیچ ارتباطی با سامانهٔ واقعی ندارند.</p>
        </div>
      </div>
    </div>
  );
}
