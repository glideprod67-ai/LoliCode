const fs = require('fs');
const { JSDOM } = require('jsdom');

const REAL = '/storage/emulated/0/LoliCode/android/assets/real';
const html = fs.readFileSync(REAL + '/index.html', 'utf8').replace('<script src="app.js"></script>', '');
const appJs = fs.readFileSync(REAL + '/app.js', 'utf8');

function assert(cond, msg) {
  if (!cond) { console.error('FAIL: ' + msg); process.exitCode = 1; }
  else console.log('ok - ' + msg);
}

async function tick(ms) { await new Promise(r => setTimeout(r, ms || 10)); }

(async () => {
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;

  const calls = { oc: [], pick: [], removed: [] };
  const session = { access_token: 'tok', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'u1', email: 'u@lolicode.app' } };

  function ocRespond(id, status, body) {
    window.LoliEvents.emit('opencodeResponse', { id, status, body: typeof body === 'string' ? body : JSON.stringify(body) });
  }
  let round = 0;
  function messagesForRound() {
    const list = [
      { info: { id: 'm1', role: 'user', sessionID: 'ses_1', time: { created: 1 } }, parts: [
        { id: 'p1', type: 'text', text: 'Что на фото?' },
        { id: 'p2', type: 'file', mime: 'image/jpeg', filename: 'photo.jpg', url: 'file:///root/.loli-attachments/0_x_photo.jpg' }
      ] },
      { info: { id: 'm2', role: 'assistant', sessionID: 'ses_1', finish: 'stop', time: { created: 2, completed: 3 } }, parts: [
        { id: 'p3', type: 'text', text: 'Котик' }
      ] }
    ];
    for (let r = 1; r <= round; r++) {
      list.push({ info: { id: 'u' + r, role: 'user', sessionID: 'ses_1', time: { created: 10 + r } }, parts: [{ id: 'up' + r, type: 'text', text: 'вопрос ' + r }] });
      list.push({ info: { id: 'a' + r, role: 'assistant', sessionID: 'ses_1', finish: 'stop', time: { created: 20 + r, completed: 21 + r } }, parts: [{ id: 'ap' + r, type: 'text', text: 'Ответ ' + r }] });
    }
    return list;
  }

  window.LoliNative = {
    getSession: () => JSON.stringify(session),
    saveSession: () => {},
    clearSession: () => {},
    getDeviceInfo: () => JSON.stringify({ versionName: '0.2.4', versionCode: 7, sdk: 34, model: 'test', allFiles: true, notifications: true, linux: { state: 'running', running: true, workDir: '/storage/emulated/0/LoliCode' } }),
    getLinuxStatus: () => JSON.stringify({ state: 'running', running: true, workDir: '/storage/emulated/0/LoliCode', version: '1.19.6' }),
    startLinux: () => {},
    stopLinux: () => {},
    getProviders: () => JSON.stringify({ providers: [] }),
    saveProviders: () => JSON.stringify({ ok: true, restarting: false }),
    pickAttachments: (id) => { calls.pick.push(id); },
    removeAttachment: (p) => { calls.removed.push(p); },
    opencodeRequest: (id, method, path, body) => {
      let b = body; try { b = body ? JSON.parse(body) : null; } catch (e) {}
      calls.oc.push({ id, method, path, body: b });
      setTimeout(() => {
        if (method === 'GET' && path === '/provider') return ocRespond(id, 200, { all: [{ id: 'opencode', name: 'OpenCode', models: { 'deepseek-v4.1-flash-free': { name: 'DeepSeek', capabilities: { reasoning: true } } } }] });
        if (method === 'GET' && path.indexOf('/session?directory=') === 0) {
          return ocRespond(id, 200, [{ id: 'ses_1', title: 'Тест', directory: '/storage/emulated/0/LoliCode', time: { created: Date.now() - 1000, updated: Date.now() - 500 } }]);
        }
        if (method === 'GET' && path === '/session') return ocRespond(id, 200, []);
        if (method === 'GET' && path === '/session/ses_1/message') {
          return ocRespond(id, 200, messagesForRound());
        }
        if (method === 'GET' && path === '/session/ses_1') return ocRespond(id, 200, { id: 'ses_1', title: 'Тест', directory: '/storage/emulated/0/LoliCode' });
        if (method === 'GET' && path === '/session/status') return ocRespond(id, 200, {});
        if (method === 'POST' && path === '/session/ses_1/prompt_async') {
          setTimeout(function () { round++; }, 30);
          return ocRespond(id, 204, '');
        }
        return ocRespond(id, 200, {});
      }, 5);
    }
  };

  window.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: 'u1', email: 'u@lolicode.app' }) });

  window.eval(appJs);
  await tick(80);

  // Открываем чат из списка
  const openBtn = document.querySelector('#sessionsList [data-action="open"]');
  assert(!!openBtn, 'чат появился в списке');
  openBtn.click();
  await tick(80);

  const box = document.getElementById('chatMessages');
  assert(box.textContent.indexOf('Что на фото?') >= 0, 'история текста загружена');
  const histChip = box.querySelector('.msg--user .attach-chip');
  assert(!!histChip && histChip.textContent.indexOf('photo.jpg') >= 0, 'вложение из истории показано чипом');
  assert(!!box.querySelector('.msg--user .attach-chip__thumb .ic'), 'у вложения из истории есть иконка');

  // Кнопка + вызывает picker
  const attachBtn = document.getElementById('composerAttach');
  assert(!!attachBtn, 'кнопка + есть в композере');
  attachBtn.click();
  await tick(10);
  assert(calls.pick.length === 1 && calls.pick[0].indexOf('att-') === 0, 'pickAttachments вызван с id');
  assert(attachBtn.disabled === true, 'кнопка + заблокирована, пока открыт выбор');
  const firstId = calls.pick[0];

  // Пришёл первый выбор из 2 файлов
  window.LoliEvents.emit('attachmentsPicked', {
    id: firstId,
    files: [
      { name: 'photo.jpg', mime: 'image/jpeg', size: 123456, path: '/cache/chat_attachments/0_x_photo.jpg', guest: '/root/.loli-attachments/0_x_photo.jpg', thumb: 'data:image/jpeg;base64,AAAA' },
      { name: 'note.txt', mime: 'text/plain', size: 512, path: '/cache/chat_attachments/1_x_note.txt', guest: '/root/.loli-attachments/1_x_note.txt' }
    ],
    skipped: []
  });
  await tick(10);
  const strip = document.getElementById('composerAttachments');
  assert(strip.hidden === false, 'панель вложений показана');
  assert(strip.querySelectorAll('.attach-chip').length === 2, 'добавлены 2 вложения');
  assert(!!strip.querySelector('.attach-chip__thumb img'), 'у фото есть миниатюра');
  assert(attachBtn.disabled === false, 'кнопка + снова доступна');

  // Повторный выбор добавляет ещё файл
  attachBtn.click();
  await tick(10);
  const secondId = calls.pick[1];
  window.LoliEvents.emit('attachmentsPicked', {
    id: secondId,
    files: [{ name: 'video.mp4', mime: 'video/mp4', size: 2000000, path: '/cache/chat_attachments/2_x_video.mp4', guest: '/root/.loli-attachments/2_x_video.mp4' }],
    skipped: []
  });
  await tick(10);
  assert(strip.querySelectorAll('.attach-chip').length === 3, 'повторный выбор добавил третье вложение');

  // Чужой id игнорируется
  window.LoliEvents.emit('attachmentsPicked', { id: 'att-other', files: [{ name: 'bad.bin', mime: 'application/octet-stream', size: 1, path: '/x', guest: '/root/.loli-attachments/x' }], skipped: [] });
  await tick(10);
  assert(strip.querySelectorAll('.attach-chip').length === 3, 'ответ с другим id игнорируется');

  // Удаление чипа крестиком
  strip.querySelector('.attach-chip__x').click();
  await tick(10);
  assert(strip.querySelectorAll('.attach-chip').length === 2, 'крестик убрал вложение');
  assert(calls.removed.length === 1 && calls.removed[0] === '/cache/chat_attachments/0_x_photo.jpg', 'файл удалён из кэша при снятии чипа');

  // Отправка: текст + файлы
  const input = document.getElementById('composerInput');
  const form = document.getElementById('composer');
  const sendBtn = document.getElementById('composerSend');
  input.value = '';
  input.dispatchEvent(new window.Event('input'));
  assert(sendBtn.disabled === false, 'отправка доступна без текста, если есть вложения');
  input.value = 'Посмотри файл';
  input.dispatchEvent(new window.Event('input'));
  const ocMark = calls.oc.length;
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick(120);
  const prompt = calls.oc.slice(ocMark).find(c => c.path === '/session/ses_1/prompt_async');
  assert(!!prompt, 'prompt_async отправлен');
  const parts = prompt ? prompt.body.parts : [];
  assert(parts.length === 3, 'в запросе 3 части (текст + 2 файла)');
  assert(parts[0] && parts[0].type === 'text' && parts[0].text === 'Посмотри файл', 'текстовая часть на месте');
  assert(parts[1] && parts[1].type === 'file' && parts[1].url === 'file:///root/.loli-attachments/1_x_note.txt' && parts[1].filename === 'note.txt' && parts[1].mime === 'text/plain', 'file-часть note.txt корректна');
  assert(parts[2] && parts[2].type === 'file' && parts[2].url === 'file:///root/.loli-attachments/2_x_video.mp4' && parts[2].mime === 'video/mp4', 'file-часть video.mp4 корректна');
  assert(strip.hidden === true && strip.querySelectorAll('.attach-chip').length === 0, 'после отправки панель вложений очищена');
  assert(calls.removed.length === 1, 'отправленный файл не удаляется из кэша сразу');
  const userMsgs = box.querySelectorAll('.msg--user');
  const lastUser = userMsgs[userMsgs.length - 1];
  assert(lastUser.textContent.indexOf('Посмотри файл') >= 0 && lastUser.querySelectorAll('.attach-chip').length === 2, 'в сообщении пользователя видны текст и 2 вложения');

  // Ответ пришёл, отправка завершилась
  await tick(1600);
  assert(box.textContent.indexOf('Котик') >= 0, 'ответ ассистента показан');

  // Отправка только вложений (без текста)
  attachBtn.click();
  await tick(10);
  window.LoliEvents.emit('attachmentsPicked', {
    id: calls.pick[calls.pick.length - 1],
    files: [{ name: 'a.png', mime: 'image/png', size: 10, path: '/cache/chat_attachments/9_x_a.png', guest: '/root/.loli-attachments/9_x_a.png' }],
    skipped: []
  });
  await tick(10);
  input.value = '';
  input.dispatchEvent(new window.Event('input'));
  assert(sendBtn.disabled === false, 'отправка только файла доступна');
  const ocMark2 = calls.oc.length;
  form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  await tick(60);
  const prompt2 = calls.oc.slice(ocMark2).find(c => c.path === '/session/ses_1/prompt_async');
  assert(prompt2 && prompt2.body.parts.length === 1 && prompt2.body.parts[0].type === 'file' && prompt2.body.parts[0].filename === 'a.png', 'сообщение только с файлом отправлено');

  // Лимиты: 11 файлов за раз — берётся 10 и предупреждение
  await tick(1600);
  attachBtn.click();
  await tick(10);
  const many = [];
  for (let i = 0; i < 11; i++) many.push({ name: 'f' + i + '.txt', mime: 'text/plain', size: 1, path: '/cache/chat_attachments/' + i + '.txt', guest: '/root/.loli-attachments/' + i + '.txt' });
  window.LoliEvents.emit('attachmentsPicked', { id: calls.pick[calls.pick.length - 1], files: many, skipped: [{ name: 'Ещё 1 файл(ов)', reason: 'за один раз можно до 10 файлов' }] });
  await tick(10);
  assert(strip.querySelectorAll('.attach-chip').length === 10, 'добавлено не больше 10 вложений');
  const toast = document.getElementById('toast');
  assert(toast && toast.textContent.indexOf('10 файлов') >= 0, 'показано предупреждение о лимите');

  // 11-й файл отдельным выбором отклоняется
  attachBtn.click();
  await tick(10);
  window.LoliEvents.emit('attachmentsPicked', { id: calls.pick[calls.pick.length - 1], files: [{ name: 'extra.txt', mime: 'text/plain', size: 1, path: '/cache/extra.txt', guest: '/root/.loli-attachments/extra.txt' }], skipped: [] });
  await tick(10);
  assert(strip.querySelectorAll('.attach-chip').length === 10, 'сверх лимита вложение не добавлено');
  assert(calls.removed.indexOf('/cache/extra.txt') >= 0, 'лишний файл удалён из кэша');

  // Слишком большой файл
  strip.querySelector('.attach-chip__x').click();
  await tick(10);
  attachBtn.click();
  await tick(10);
  window.LoliEvents.emit('attachmentsPicked', { id: calls.pick[calls.pick.length - 1], files: [{ name: 'big.zip', mime: 'application/zip', size: 30 * 1024 * 1024, path: '/cache/big.zip', guest: '/root/.loli-attachments/big.zip' }], skipped: [] });
  await tick(10);
  assert(strip.querySelectorAll('.attach-chip').length === 9, 'файл больше 25 МБ отклонён');
  assert(calls.removed.indexOf('/cache/big.zip') >= 0, 'большой файл удалён из кэша');

  // Отмена выбора
  attachBtn.click();
  await tick(10);
  window.LoliEvents.emit('attachmentsPicked', { id: calls.pick[calls.pick.length - 1], files: [], cancelled: true });
  await tick(10);
  assert(attachBtn.disabled === false && strip.querySelectorAll('.attach-chip').length === 9, 'отмена выбора ничего не ломает');

  console.log('\nВсе проверки завершены' + (process.exitCode ? ' С ОШИБКАМИ' : ' УСПЕШНО'));
  window.close();
  process.exit(process.exitCode || 0);
})().catch(e => { console.error('CRASH', e); process.exit(1); });
