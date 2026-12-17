import { createSync } from './sync.mjs';

const ui = id => document.getElementById(id);
let app, apiBase, browserKey, session, sync, unlock;
let invite = '', persistenceFailed = false, connecting = false;
let generation = 0;
const notice = message => { ui('cloud-message').textContent = message; };
const messages = {
  rate_limited: 'Слишком много попыток. Попробуй позже.',
  link_invalid: 'Ссылка истекла или уже использована. Попроси ведущего выдать новую.',
  password_length: 'Пароль должен содержать минимум 12 символов и занимать до 256 байт.',
  login_failed: 'Логин или пароль неверен.',
  session_required: 'Нужно войти снова.',
  unsupported_browser: 'Для синхронизации открой сайт в актуальном браузере по HTTPS.',
  save_too_large: 'Сохранение больше 512 КиБ. Экспортируй JSON и освободи место.',
  invalid_campaign: 'Сервер отклонил формат кампании. Экспортируй JSON для проверки.'
};

async function request(path, { method = 'GET', payload, authenticated = false } = {}) {
  const headers = {};
  if (payload !== undefined) headers['Content-Type'] = 'application/json';
  if (authenticated && session) headers.Authorization = 'Bearer ' + session.token;
  const response = await fetch(apiBase + path,{
    method, headers, body:payload===undefined?undefined:JSON.stringify(payload),
    credentials:'omit', cache:'no-store', signal:AbortSignal.timeout(12000)
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error(result.error),{ code:result.error,status:response.status });
  return result;
}

function download(data, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
  const link=document.createElement('a');
  link.href=url;
  link.download=filename;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(url),2000);
}

function show(status, record, error) {
  const conflict = status==='conflict';
  ui('cloud-conflict').hidden=!conflict;
  if (conflict) ui('cloud-panel').open=true;
  ui('cloud-backup').hidden=!(record?.conflict||record?.backup);
  ui('cloud-retry').hidden=status!=='error'&&status!=='locked';
  ui('cloud-copy-guest').hidden=!(status==='synced'&&record.revision===0&&record.snapshot===null&&app.hasGuest());
  ui('cloud-state').textContent={
    syncing:'Синхронизация',synced:'Сервер',queued:'Ожидает отправки',conflict:'Две версии',error:'Нет синхронизации',locked:'Другая вкладка'
  }[status];
  const text={
    syncing:'Проверяем сохранение…',
    synced:record?.revision?'Сохранено на сервере.':'Сервер готов к первому сохранению.',
    queued:'Изменения ждут отправки.',
    conflict:'Другой лист уже сохранил изменения. Выбери версию.',
    error:messages[error?.code]||'Сервер недоступен. Можно продолжать на этом устройстве.',
    locked:'Сохранение уже открыто в другой вкладке. Закрой её и повтори.'
  }[status];
  notice(text+(persistenceFailed?' Браузер не смог записать локальную копию. Скачай JSON.':''));
}

function storeSession(value) {
  try {
    if(value) sessionStorage.setItem(browserKey,JSON.stringify(value));
    else sessionStorage.removeItem(browserKey);
  } catch { /* The current tab can still hold a session in memory. */ }
}

function openLogin(message) {
  generation++;
  const hadSync=Boolean(sync);
  sync?.close();
  sync=null;
  unlock?.();
  unlock=null;
  connecting=false;
  session=null;
  storeSession(null);
  if(hadSync)app.useGuest();
  ui('cloud-account').hidden=true;
  ui('cloud-redeem').hidden=true;
  ui('cloud-login').hidden=false;
  ui('cloud-state').textContent='Вход';
  notice(message);
}

function startSync(account) {
  const cacheKey=browserKey+'.'+account.user.id;
  persistenceFailed=false;
  app.useAccount(cacheKey);
  sync=createSync({
    api:{
      read:()=>request('/api/save',{authenticated:true}),
      write:packet=>request('/api/save',{method:'PUT',payload:packet,authenticated:true})
    },
    read() {
      try { return JSON.parse(localStorage.getItem(cacheKey)); } catch { persistenceFailed=true; return null; }
    },
    write(record) {
      try { localStorage.setItem(cacheKey,JSON.stringify(record)); } catch { persistenceFailed=true; }
    },
    apply:app.applyCloud,
    validate:app.validate,
    isEmpty:app.isEmpty,
    uuid:()=>crypto.randomUUID(),
    onStatus(status,record,error) {
      if(error?.status===401) {
        openLogin('Сессия истекла. Войди снова, чтобы отправить сохранённые на устройстве изменения.');
        return;
      }
      show(status,record,error);
    }
  });
  sync.start();
}

async function attach(account) {
  if(connecting||sync)return;
  session=account;
  storeSession(account);
  ui('cloud-login').hidden=true;
  ui('cloud-redeem').hidden=true;
  ui('cloud-account').hidden=false;
  ui('cloud-user').textContent=account.user.login;
  if(!navigator.locks) return show('error',null,{code:'unsupported_browser'});
  const current=++generation;
  connecting=true;
  try {
    await navigator.locks.request(browserKey+':'+account.user.id,{ifAvailable:true},async lock=>{
      if(current!==generation)return;
      connecting=false;
      if(!lock)return show('locked');
      await new Promise(resolve=>{
        unlock=resolve;
        startSync(account);
      });
    });
  } catch {
    if(current===generation) {
      if(sync) { sync.close(); sync=null; app.useGuest(); }
      connecting=false;
      unlock=null;
      show('error');
    }
  }
}

async function submit(form, handler) {
  const button=form.querySelector('button[type="submit"]');
  button.disabled=true;
  try { await handler(new FormData(form)); }
  catch(error) { notice(messages[error.code]||'Не удалось связаться с сервером. Попробуй ещё раз.'); }
  finally { button.disabled=false; }
}

async function main() {
  app=window.KAIGA_APP;
  const config=window.KAIGA_CONFIG?.apiBase;
  if(!config)return;
  apiBase=new URL(config).origin;
  browserKey='kaiga.vps.session.v1:'+location.pathname+':'+apiBase;
  ui('cloud-panel').hidden=false;
  window.KAIGA_CLOUD_CAPTURE=state=>{
    if(!sync)return false;
    app.rememberView();
    sync.change(state);
    return true;
  };

  ui('cloud-login').onsubmit=event=>{
    event.preventDefault();
    const form=event.currentTarget;
    submit(form,async data=>{
      const account=await request('/api/login',{method:'POST',payload:{login:data.get('login'),password:data.get('password')}});
      form.reset();
      attach(account);
    });
  };
  ui('cloud-redeem').onsubmit=event=>{
    event.preventDefault();
    const form=event.currentTarget;
    submit(form,async data=>{
      if(data.get('password')!==data.get('repeat'))return notice('Пароли не совпадают.');
      const account=await request('/api/redeem',{method:'POST',payload:{code:invite,password:data.get('password')}});
      invite='';
      form.reset();
      attach(account);
    });
  };
  ui('cloud-retry').onclick=()=>sync?sync.refresh():session&&attach(session);
  ui('cloud-signout').onclick=async()=>{
    ui('cloud-signout').disabled=true;
    try {
      await sync?.refresh();
      if(session)await request('/api/logout',{method:'POST',authenticated:true});
      openLogin('Ты вышел. Гостевой режим хранится в этом браузере.');
    } catch(error) {
      if(error.status===401)openLogin('Сессия уже завершена.');
      else notice('Выход не подтверждён сервером. Повтори при подключении к сети.');
    } finally {ui('cloud-signout').disabled=false;}
  };
  ui('cloud-copy-guest').onclick=()=>{
    if(!sync||!app.hasGuest())return;
    if(confirm('Перенести локальную кампанию в этот аккаунт?')) {
      const guest=app.readGuest();
      app.applyCloud(guest);
      sync.change(guest);
      sync.refresh();
    }
  };
  ui('cloud-use-remote').onclick=()=>sync?.resolve('remote');
  ui('cloud-use-local').onclick=()=>sync?.resolve('local');
  ui('cloud-backup').onclick=()=>{
    const copies=sync?.copies();
    if(!copies)return;
    if(copies.local)download(copies.local,'kaiga-local.json');
    if(copies.cloud)download(copies.cloud,'kaiga-server.json');
  };
  window.addEventListener('online',()=>sync?.refresh());
  window.addEventListener('focus',()=>sync?.refresh());
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState==='visible')sync?.refresh();
  });

  invite=location.hash.match(/^#invite=([A-Za-z0-9_-]{43})$/)?.[1]||'';
  if(invite) {
    history.replaceState(null,'',location.pathname+location.search);
    ui('cloud-panel').open=true;
    try {
      const link=await request('/api/link',{method:'POST',payload:{code:invite}});
      ui('cloud-state').textContent=link.kind==='reset'?'Сброс пароля':'Приглашение';
      ui('cloud-invite-label').textContent='Аккаунт: '+link.login;
      ui('cloud-redeem').hidden=false;
      notice('Выбери пароль длиной от 12 символов.');
    } catch(error) { openLogin(messages[error.code]||'Не удалось проверить ссылку. Открой её ещё раз.'); }
    return;
  }
  let saved=null;
  try { saved=JSON.parse(sessionStorage.getItem(browserKey)); } catch {}
  if(saved?.user?.id&&saved?.token&&saved?.expires>Date.now()) attach(saved);
  else openLogin('Войди, чтобы сохранить прогресс между устройствами.');
}

function boot() {
  main().catch(()=>{
    ui('cloud-panel').hidden=false;
    ui('cloud-state').textContent='Локальный режим';
    notice('Не удалось запустить синхронизацию. Лист доступен в этом браузере.');
  });
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot,{once:true});
else boot();
