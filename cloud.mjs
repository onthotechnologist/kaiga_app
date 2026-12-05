import { createSync } from './sync.mjs';

const ui = id => document.getElementById(id);

let app;
let config;
const notice = message => { ui('cloud-message').textContent = message; };
let client, owner = null, connected = false, sync = null, endLock, ticket = 0, lockRequest = false, persistFailed = false;
let account = null;

function download(data, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function show(status, record, error) {
  ui('cloud-conflict').hidden = status !== 'conflict';
  if (status === 'conflict') ui('cloud-panel').open = true;
  ui('cloud-backup').hidden = !(record?.conflict || record?.backup);
  ui('cloud-copy-guest').hidden = !(status === 'synced' && record.revision === 0 && record.snapshot === null && app.hasGuest());
  ui('cloud-retry').hidden = status !== 'error' && status !== 'locked';
  const details = {
    syncing: 'Проверяем облачное сохранение…',
    synced: record?.revision ? 'Сохранено в облаке' : 'Облако готово к первому сохранению',
    queued: 'Изменения ждут отправки',
    conflict: 'Два устройства изменили кампанию. Выбери версию.',
    locked: 'Кампания открыта в другой вкладке. Закрой её и повтори.',
    error: error?.code === '22023'
      ? 'Кампания не прошла проверку или превышает лимит 512 КиБ. Экспортируй JSON перед закрытием.'
      : 'Не удалось связаться с облаком. Можно продолжать на этом устройстве.'
  };
  notice(details[status] + (persistFailed ? ' Локальная запись недоступна. Экспортируй JSON.' : ''));
  ui('cloud-state').textContent = {
    syncing: 'Синхронизация', synced: 'Облако', queued: 'Ожидает отправки',
    conflict: 'Две версии', error: 'Ошибка связи', locked: 'Другая вкладка'
  }[status];
}

function detach() {
  ticket++;
  lockRequest = false;
  sync?.close();
  sync = null;
  endLock?.();
  endLock = null;
  if (connected) app.useGuest();
  connected = false;
  owner = null;
}

function startSync(user) {
  const cacheKey = 'kaiga.cloud.v1.' + new URL(config.supabaseUrl).host + '.' + user.id;
  persistFailed = false;
  app.useAccount(cacheKey);
  connected = true;
  sync = createSync({
    api: {
      async read() {
        const { data, error } = await client.from('kaiga_player_saves')
          .select('state,revision').eq('user_id', user.id).maybeSingle();
        if (error) throw error;
        return data || { state: null, revision: 0 };
      },
      async write(pending) {
        const { data, error } = await client.rpc('kaiga_save', {
          p_expected_revision: pending.revision, p_state: pending.snapshot, p_write_id: pending.id
        });
        if (error) throw error;
        return data;
      }
    },
    read() {
      try { return JSON.parse(localStorage.getItem(cacheKey)); }
      catch { persistFailed = true; return null; }
    },
    write(record) {
      try { localStorage.setItem(cacheKey, JSON.stringify(record)); }
      catch { persistFailed = true; }
    },
    apply: app.applyCloud,
    validate: app.validate,
    isEmpty: app.isEmpty,
    uuid: () => crypto.randomUUID(),
    onStatus: show
  });
  sync.start();
}

async function attach(session, retry = false) {
  const user = session?.user ?? null;
  if (!retry && owner === (user?.id ?? null) && (sync || lockRequest || !user)) return;
  if (!retry || owner !== user?.id) detach();
  account = user;
  ui('cloud-login').hidden = Boolean(user);
  ui('cloud-account').hidden = !user;
  ui('cloud-email-label').textContent = user?.email || '';
  if (!user) {
    notice('Без входа кампания хранится в этом браузере.');
    ui('cloud-state').textContent = 'Вход';
    ui('cloud-code').hidden = true;
    return;
  }
  owner = user.id;
  if (!navigator.locks) {
    // Older browsers can still edit the guest campaign.
    notice('Для облачного сохранения открой Кайгу в актуальном браузере.');
    ui('cloud-state').textContent = 'Нужен новый браузер';
    return;
  }
  const current = ++ticket;
  lockRequest = true;
  try {
    await navigator.locks.request('kaiga-cloud:' + new URL(config.supabaseUrl).host + ':' + user.id, { ifAvailable: true }, async lock => {
      if (current !== ticket) return;
      lockRequest = false;
      if (!lock) return show('locked');
      try {
        await new Promise(resolve => {
          endLock = resolve;
          startSync(user);
        });
      } catch {
        if (current === ticket) {
          sync?.close();
          sync = null;
          if (connected) app.useGuest();
          connected = false;
          endLock = null;
          show('error');
        }
      }
    });
  } catch {
    if (current === ticket) {
      lockRequest = false;
      show('error');
    }
  }
}

async function submit(form, handler) {
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try { await handler(new FormData(form)); }
  finally { button.disabled = false; }
}

let emailForCode = '';
async function main() {
  app = window.KAIGA_APP;
  config = window.KAIGA_CONFIG || {};
  const url = config.supabaseUrl?.trim();
  const key = config.supabasePublishableKey?.trim();
  if (!url || !key) return;
  if (new URL(url).protocol !== 'https:' || !key.startsWith('sb_publishable_')) {
    throw new Error('В настройках ожидаются HTTPS URL и ключ sb_publishable_.');
  }
  const { createClient } = await import('./supabase-client.mjs');
  client = createClient(url, key, {
    auth: { detectSessionInUrl: false, storageKey: 'kaiga.supabase.' + new URL(url).host }
  });
  ui('cloud-panel').hidden = false;
  if (config.mailReady === false) {
    ui('cloud-login').hidden = true;
    ui('cloud-state').textContent = 'Локальный режим';
    notice('Облачное сохранение ждёт настройки почты. Пока данные сохраняются в этом браузере.');
    return;
  }
  window.KAIGA_CLOUD_CAPTURE = state => {
    if (!sync) return false;
    app.rememberView();
    sync.change(state);
    return true;
  };

  ui('cloud-login').onsubmit = event => {
    event.preventDefault();
    submit(event.currentTarget, async form => {
      const email = String(form.get('email')).trim();
      try {
        const { error } = await client.auth.signInWithOtp({ email, options: { shouldCreateUser: config.allowSignup === true } });
        if (error) throw error;
        emailForCode = email;
        ui('cloud-code').hidden = false;
        ui('cloud-code').elements.namedItem('token').focus();
        notice('Введи код из письма. Если он не пришёл, проверь «Спам».');
      } catch { notice('Не удалось отправить код. Проверь адрес, приглашение или повтори позже.'); }
    });
  };
  ui('cloud-code').onsubmit = event => {
    event.preventDefault();
    submit(event.currentTarget, async form => {
      try {
        const token = String(form.get('token')).trim();
        const { data, error } = await client.auth.verifyOtp({ email: emailForCode, token, type: 'email' });
        if (error) throw error;
        ui('cloud-code').reset();
        ui('cloud-code').hidden = true;
        attach(data.session);
      } catch { notice('Код неверный или истёк. Проверь его или запроси новый.'); }
    });
  };
  ui('cloud-signout').onclick = async () => {
    await sync?.refresh();
    const { error } = await client.auth.signOut({ scope: 'local' });
    if (error) return notice('Не удалось выйти. Повтори попытку.');
    attach(null);
  };
  ui('cloud-retry').onclick = () => sync ? sync.refresh() : account && attach({ user: account }, true);
  ui('cloud-copy-guest').onclick = () => {
    if (!sync || !app.hasGuest()) return;
    if (confirm('Перенести кампанию из локального режима в этот аккаунт?')) {
      const guest = app.readGuest();
      app.applyCloud(guest);
      sync.change(guest);
      sync.refresh();
    }
  };
  ui('cloud-use-remote').onclick = () => sync?.resolve('remote');
  ui('cloud-use-local').onclick = () => sync?.resolve('local');
  ui('cloud-backup').onclick = () => {
    const copies = sync?.copies();
    if (copies) {
      download(copies, 'kaiga-conflict-backup.json');
      notice('Копии скачаны. Для импорта отдельной версии сохрани поле local или cloud как отдельный JSON.');
    }
  };
  window.addEventListener('online', () => sync?.refresh());
  window.addEventListener('focus', () => sync?.refresh());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') sync?.refresh();
  });
  // Leave the SDK callback before making requests with the client.
  client.auth.onAuthStateChange((_event, session) => setTimeout(() => attach(session), 0));
}

function boot() { main().catch(() => {
  ui('cloud-panel').hidden = false;
  ui('cloud-login').hidden = true;
  ui('cloud-state').textContent = 'Облако недоступно';
  notice('Проверь настройки синхронизации. Локальный режим доступен.');
}); }
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();
