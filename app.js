(() => {
  'use strict';

  /* ------------------------------------------------------------------ 定数 */
  const STORAGE_KEY = 'shiwakeSwipeStatsV2';
  const SETTINGS_KEY = 'shiwakeSwipeSettingsV1';
  const LEGACY_KEY = 'shiwakeSwipeStatsV1';

  const MODES = {
    review: { label: '今日の復習' },
    score: { label: 'スコアアタック' },
    time: { label: 'タイムアタック' },
    weak: { label: '苦手出題' },
    daily: { label: 'デイリー10問' },
    unseen: { label: '未出題' },
  };
  const TRACK_LABELS = { grade3: '3級', commercial: '2級 商業', industrial: '2級 工業', all: '全範囲' };
  // 間隔反復（Leitner）: ボックスごとの「次に出題するまでの日数」
  const INTERVALS = [0, 1, 2, 4, 8, 16, 32];
  const DAY = 86400000;
  const UNLOCK_PRODUCT_ID = 'jp.allsunday1122.shiwakeswipe.unlock2kyu';
  const LOCKED_TRACKS = ['commercial', 'industrial', 'all'];
  const SWIPE_COMMIT_DISTANCE = 36;
  const SWIPE_FLICK_DISTANCE = 24;
  const SWIPE_FLICK_TIME = 280;

  const els = new Proxy({}, { get: (cache, id) => (cache[id] ||= document.getElementById(id)) });

  /* -------------------------------------------------------------- 状態管理 */
  let allQuestions = [];
  let selectedTrack = 'grade3';
  let settings = load(SETTINGS_KEY, { sound: true, haptics: true, track: 'grade3', remindersEnabled: true, examDate: null, unlocked: false });
  let stats = load(STORAGE_KEY, null) || migrate() || blankStats();
  let game = null;
  let audioContext = null;
  const nativePluginCache = {};

  function blankStats() {
    return { questions: {}, total: 0, correct: 0, bestCombo: 0, bestScores: {}, streak: 0, lastStudyDate: null };
  }
  function load(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? { ...(fallback || {}), ...JSON.parse(raw) } : fallback;
    } catch { return fallback; }
  }
  function migrate() {
    // v1 の学習記録を引き継ぐ（旧ユーザーの記録を消さない）
    const old = load(LEGACY_KEY, null);
    if (!old) return null;
    const next = { ...blankStats(), ...old };
    Object.values(next.questions || {}).forEach(r => { r.box ??= r.correct > 0 ? 1 : 0; r.due ??= 0; });
    return next;
  }
  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stats));
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch { /* プライベートモード等で保存できなくても学習は続けられる */ }
  }

  /* ---------------------------------------------------------------- 補助 */
  const todayKey = (d = new Date()) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  function updateStreak() {
    const today = todayKey();
    if (stats.lastStudyDate === today) return;
    const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
    stats.streak = stats.lastStudyDate === todayKey(yesterday) ? (stats.streak || 0) + 1 : 1;
    stats.lastStudyDate = today;
  }
  function shuffle(items, random = Math.random) {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }
  function seeded(seed) {
    let v = seed >>> 0;
    return () => {
      v += 0x6D2B79F5; let t = v;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const escapeHtml = v => String(v).replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
  const record = id => stats.questions[id];
  const pool = () => (selectedTrack === 'all' ? allQuestions : allQuestions.filter(q => q.track === selectedTrack));
  const dueCards = () => {
    const now = Date.now();
    return pool().filter(q => { const r = record(q.id); return r?.attempts && (r.due || 0) <= now; });
  };
  function weakness(q) {
    const r = record(q.id);
    if (!r?.attempts) return -1;
    return ((r.attempts - r.correct) / r.attempts) * 100 + Math.min(r.attempts, 10);
  }

  /* ------------------------------------------------------------ 出題キュー */
  function buildQueue(mode) {
    const cards = pool();
    if (mode === 'daily') {
      const seed = [...`${todayKey()}-${selectedTrack}`].reduce((s, ch) => (s * 31 + ch.charCodeAt(0)) >>> 0, 2166136261);
      return shuffle(cards, seeded(seed)).slice(0, 10);
    }
    if (mode === 'unseen') return shuffle(cards.filter(q => !record(q.id)?.attempts));
    if (mode === 'review') {
      return dueCards().sort((a, b) => (record(a.id).due || 0) - (record(b.id).due || 0)).slice(0, 20);
    }
    if (mode === 'weak') {
      const practiced = cards.filter(q => record(q.id)?.attempts).sort((a, b) => weakness(b) - weakness(a));
      const fresh = shuffle(cards.filter(q => !record(q.id)?.attempts));
      return [...practiced.slice(0, 7), ...fresh].slice(0, 10);
    }
    return shuffle(cards);
  }

  /* -------------------------------------------------------------- ゲーム */
  function startGame(mode) {
    if (!pool().length) return toast('この範囲の問題がありません。');
    const queue = buildQueue(mode);
    if (!queue.length) {
      if (mode === 'unseen') return toast('この範囲はすべて回答済みです。');
      if (mode === 'review') return toast('今日の復習はありません。お疲れさまでした。');
      return toast('出題できる問題がありません。');
    }
    stopTimer();
    game = {
      mode, queue, index: 0, score: 0, combo: 0, bestCombo: 0, correct: 0, answered: 0,
      lives: 3, endsAt: 0, locked: false, askedAt: 0, timerId: null, mistakes: [], requeued: new Set(),
      endless: mode === 'score' || mode === 'time',
    };
    showScreen('game');
    els.gameModeTitle.textContent = MODES[mode].label;
    if (mode === 'time') startTimer();
    showQuestion();
  }

  function current() {
    if (!game) return null;
    if (game.index >= game.queue.length) {
      if (!game.endless) return null;
      game.queue = shuffle(pool());
      game.index = 0;   // 旧版はここで index を戻しておらず、全問回ると突然終了していた
    }
    return game.queue[game.index] || null;
  }

  function showQuestion() {
    const q = current();
    if (!q) return finish();
    game.locked = false;
    game.askedAt = performance.now();
    els.feedbackPanel.className = 'feedback-panel is-hidden';
    els.feedbackCorrect.classList.add('is-hidden');
    els.questionCard.style.transform = '';
    els.questionCard.removeAttribute('data-direction');
    els.gradeBadge.textContent = TRACK_LABELS[q.track] || `${q.grade}級`;
    els.categoryBadge.textContent = q.category;
    els.compoundBadge.classList.toggle('is-hidden', q.lineCount <= 2);
    if (q.lineCount > 2) els.compoundBadge.textContent = `複合仕訳（全${q.lineCount}科目）`;
    els.transactionText.textContent = q.transaction;
    els.accountText.textContent = q.account;
    els.debitButton.disabled = false;
    els.creditButton.disabled = false;
    updateStatus();
  }

  function answer(side) {
    if (!game || game.locked) return;
    const q = current();
    if (!q) return;
    game.locked = true;
    els.debitButton.disabled = true;
    els.creditButton.disabled = true;

    const correct = side === q.correctSide;
    const elapsed = performance.now() - game.askedAt;
    const r = stats.questions[q.id] ||= { attempts: 0, correct: 0, box: 0, due: 0, lastAnswered: null };
    let points = 0;

    game.answered++; stats.total++; r.attempts++; r.lastAnswered = Date.now();
    updateStreak();

    if (correct) {
      game.correct++; game.combo++; stats.correct++; r.correct++;
      game.bestCombo = Math.max(game.bestCombo, game.combo);
      stats.bestCombo = Math.max(stats.bestCombo, game.combo);
      r.box = Math.min((r.box || 0) + 1, INTERVALS.length - 1);
      points = 100 + Math.max(0, 50 - Math.floor(elapsed / 100)) + Math.min(game.combo, 20) * 5;
      game.score += points;
    } else {
      game.combo = 0;
      r.box = 0;
      game.mistakes.push(q);
      if (game.mode === 'score') game.lives--;
      // 間違えたカードは同じセッション内でもう一度出す（1枚につき1回だけ＝終わらなくならない）
      if (game.queue.length > 3 && !game.requeued.has(q.id)) {
        game.requeued.add(q.id);
        game.queue.splice(Math.min(game.index + 4, game.queue.length), 0, q);
      }
    }
    r.due = Date.now() + INTERVALS[r.box] * DAY;

    save();
    renderFeedback(correct, points, q);
    playTone(correct);
    buzz(correct);
    updateStatus();
    updateHome();

    // 正解＝テンポよく自動で次へ。不正解＝手を止めて解説と仕訳を読む。
    if (correct && !finishNow()) {
      clearTimeout(answer.timer);
      answer.timer = setTimeout(() => { if (game && game.locked) advance(); }, 620);
    }
  }

  function renderFeedback(correct, points, q) {
    const quick = correct && !finishNow();
    els.feedbackPanel.className = `feedback-panel ${correct ? 'is-correct' : 'is-wrong'}${quick ? ' quick-feedback' : ''}`;
    els.feedbackTitle.textContent = correct ? '正解' : '不正解';
    els.feedbackPoints.textContent = correct ? `+${points}` : '+0';
    els.feedbackCorrect.textContent = `正解：${q.correctSide === 'debit' ? '借方 ←' : '貸方 →'}`;
    els.feedbackCorrect.classList.toggle('is-hidden', correct);
    els.feedbackElement.textContent = q.element ? `${q.account}：${q.element}` : '';
    els.feedbackText.textContent = q.explanation;
    els.journalEntry.textContent = q.journal;
    els.nextButton.textContent = finishNow() ? '結果を見る' : '次の問題へ';
    if (!quick) {
      try { els.feedbackPanel.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch {}
      els.nextButton.focus({ preventScroll: true });
    }
  }

  function finishNow() {
    if (!game) return true;
    if (game.mode === 'score') return game.lives <= 0;
    if (game.mode === 'time') return false;
    return game.index + 1 >= game.queue.length;
  }

  function advance() {
    if (!game) return;
    clearTimeout(answer.timer);
    if (finishNow()) return finish();
    game.index++;
    showQuestion();
  }

  function updateStatus() {
    if (!game) return;
    els.scoreValue.textContent = game.score.toLocaleString('ja-JP');
    els.comboValue.textContent = game.combo;
    let ratio;
    if (game.mode === 'time') {
      const left = Math.max(0, Math.ceil((game.endsAt - Date.now()) / 1000));
      els.limitLabel.textContent = '残り時間'; els.limitValue.textContent = left; els.limitUnit.textContent = '秒';
      ratio = left / 60;
    } else if (game.mode === 'score') {
      els.limitLabel.textContent = 'ライフ';
      els.limitValue.textContent = '♥'.repeat(Math.max(0, game.lives)) + '·'.repeat(Math.max(0, 3 - game.lives));
      els.limitUnit.textContent = '';
      ratio = game.lives / 3;
    } else {
      els.limitLabel.textContent = '問題';
      els.limitValue.textContent = `${Math.min(game.index + 1, game.queue.length)}/${game.queue.length}`;
      els.limitUnit.textContent = '';
      ratio = game.index / Math.max(1, game.queue.length);
    }
    els.progressBar.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
  }

  function startTimer() {
    game.endsAt = Date.now() + 60000;
    // 実時間で判定するため、他アプリに切り替えて戻ってもタイマーがずれない
    game.timerId = setInterval(() => {
      if (!game) return stopTimer();
      updateStatus();
      if (Date.now() >= game.endsAt) finish();
    }, 200);
  }
  function stopTimer() { if (game?.timerId) clearInterval(game.timerId); if (game) game.timerId = null; }

  function finish() {
    if (!game) return;
    stopTimer();
    clearTimeout(answer.timer);
    const g = game;
    const accuracy = g.answered ? Math.round((g.correct / g.answered) * 100) : 0;
    const key = `${g.mode}-${selectedTrack}`;
    const isBest = g.score > (stats.bestScores[key] || 0) && g.score > 0;
    if (isBest) stats.bestScores[key] = g.score;
    save();

    els.finalScore.textContent = g.score.toLocaleString('ja-JP');
    els.correctCount.textContent = g.correct;
    els.resultAccuracy.textContent = `${accuracy}%`;
    els.resultBestCombo.textContent = g.bestCombo;
    els.resultLabel.textContent = isBest ? 'NEW BEST' : 'RESULT';
    els.resultTitle.textContent = MODES[g.mode]?.label || '間違えた問題';
    els.resultTitle.dataset.mode = g.mode;
    els.resultMessage.textContent = !g.answered ? '1問も回答していません。'
      : accuracy >= 90 ? `正答率${accuracy}%。この調子で範囲を広げましょう。`
      : accuracy >= 70 ? '基礎は固まっています。間違えた論点を復習しましょう。'
      : '「5要素のどれが、増えたのか減ったのか」を口に出して確かめましょう。';

    const missed = [...new Map(g.mistakes.map(q => [q.id, q])).values()];
    els.reviewSection.classList.toggle('is-hidden', !missed.length);
    els.reviewList.innerHTML = missed.map(q => `
      <div class="review-row">
        <p class="review-transaction">${escapeHtml(q.transaction)}</p>
        <p class="review-answer"><b>${escapeHtml(q.account)}</b>（${escapeHtml(q.element || '')}）は <b class="${q.correctSide}">${q.correctSide === 'debit' ? '借方' : '貸方'}</b></p>
        <p class="review-journal">${escapeHtml(q.journal)}</p>
      </div>`).join('');
    els.mistakeButton.classList.toggle('is-hidden', missed.length < 2);
    els.mistakeButton.dataset.ids = missed.map(q => q.id).join(',');

    const soon = pool().filter(q => { const r = record(q.id); return r?.attempts && (r.due || 0) <= Date.now() + DAY; }).length;
    els.resultNext.textContent = soon ? `明日までに復習したいカード：${soon}枚` : '';

    game = null;
    showScreen('result');
  }

  function retryMistakes(ids) {
    const set = new Set(String(ids).split(',').filter(Boolean));
    const queue = allQuestions.filter(q => set.has(q.id));
    if (!queue.length) return;
    stopTimer();
    game = {
      mode: 'weak', queue: shuffle(queue), index: 0, score: 0, combo: 0, bestCombo: 0,
      correct: 0, answered: 0, lives: 3, endsAt: 0, locked: false, askedAt: 0,
      timerId: null, mistakes: [], requeued: new Set(), endless: false,
    };
    showScreen('game');
    els.gameModeTitle.textContent = '間違えた問題';
    showQuestion();
  }

  /* ------------------------------------------------------------ 画面制御 */
  function showScreen(name) {
    els.homeScreen.classList.toggle('is-hidden', name !== 'home');
    els.gameScreen.classList.toggle('is-hidden', name !== 'game');
    els.resultScreen.classList.toggle('is-hidden', name !== 'result');
    els.backButton.classList.toggle('is-hidden', name === 'home');
    window.scrollTo(0, 0);
  }
  function goHome() {
    stopTimer(); clearTimeout(answer.timer); game = null;
    showScreen('home'); updateHome(); renderWeak();
  }
  function updateHome() {
    els.totalAnswers.textContent = stats.total || 0;
    els.accuracyRate.textContent = stats.total ? `${Math.round(((stats.correct || 0) / stats.total) * 100)}%` : '—';
    els.bestCombo.textContent = stats.bestCombo || 0;
    els.streakDays.textContent = stats.streak || 0;
    const cards = pool();
    const learned = cards.filter(q => record(q.id)?.attempts).length;
    els.questionCountBadge.textContent = `${cards.length}枚中 ${learned}枚 学習済み`;
    const due = dueCards().length;
    els.dueCount.textContent = due;
    els.reviewCard.classList.toggle('is-recommended', due > 0);
    updateExamPanel();
    scheduleDailyReminder(due);
    updateLockUI();
  }

  /* ---------------------------------------------------------- 試験日リマインダー */
  // Web版（PWA）ではカウントダウン表示のみ。iOSアプリ（Capacitor）としてビルドした時だけ
  // ネイティブのローカル通知（LocalNotificationsプラグイン）を実際にスケジュールする。
  const REMINDER_HOUR = 20; // 毎日20時に通知
  const EXAM_NOTIF_BASE = 1000; // 試験カウントダウン通知のID範囲（1000〜1020を予約）
  const EXAM_NOTIF_SLOTS = 20;
  const DAILY_NOTIF_ID = 2000;
  const EXAM_MILESTONES = [60, 45, 30, 21, 14, 10, 7, 6, 5, 4, 3, 2, 1, 0];

  function isNative() {
    try { return !!window.Capacitor?.isNativePlatform?.(); } catch { return false; }
  }
  function nativePlugin(name) {
    if (!isNative()) return null;
    try {
      if (nativePluginCache[name]) return nativePluginCache[name];
      const capacitor = window.Capacitor;
      const existing = capacitor?.Plugins?.[name];
      if (existing) return (nativePluginCache[name] = existing);
      if (typeof capacitor?.isPluginAvailable === 'function' && !capacitor.isPluginAvailable(name)) return null;
      if (typeof capacitor?.registerPlugin === 'function') {
        return (nativePluginCache[name] = capacitor.registerPlugin(name));
      }
    } catch { /* 未登録・非対応のプラグインは利用しない */ }
    return null;
  }
  function localNotifications() {
    return nativePlugin('LocalNotifications');
  }
  async function ensureNotificationPermission() {
    const plugin = localNotifications();
    if (!plugin) return false;
    try {
      const current = await plugin.checkPermissions();
      if (current.display === 'granted') return true;
      const req = await plugin.requestPermissions();
      return req.display === 'granted';
    } catch { return false; }
  }
  function updateExamPanel() {
    if (!settings.examDate) {
      els.examCountdown.textContent = '試験日を設定してください';
      els.examNote.textContent = '';
      return;
    }
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const exam = new Date(`${settings.examDate}T00:00:00`);
    const daysLeft = Math.round((exam - today) / DAY);
    if (daysLeft < 0) {
      els.examCountdown.textContent = '試験日が過ぎています';
      els.examNote.textContent = '次の試験日を設定しましょう。';
    } else if (daysLeft === 0) {
      els.examCountdown.textContent = '本日が試験日です';
      els.examNote.textContent = '落ち着って、今までの積み重ねを出し切りましょう。';
    } else {
      els.examCountdown.textContent = `試験まであと${daysLeft}日`;
      els.examNote.textContent = settings.remindersEnabled && isNative()
        ? 'この日程でリマインダーを送ります。' : '';
    }
  }
  async function scheduleExamReminders() {
    const plugin = localNotifications();
    if (!plugin) return;
    const ids = Array.from({ length: EXAM_NOTIF_SLOTS }, (_, i) => ({ id: EXAM_NOTIF_BASE + i }));
    await plugin.cancel({ notifications: ids }).catch(() => {});
    if (!settings.examDate || !settings.remindersEnabled) return;
    if (!(await ensureNotificationPermission())) return;
    const exam = new Date(`${settings.examDate}T09:00:00`);
    const now = new Date();
    const notifications = EXAM_MILESTONES.map((daysBefore, i) => {
      const fireAt = new Date(exam.getTime() - daysBefore * DAY);
      fireAt.setHours(REMINDER_HOUR, 0, 0, 0);
      return { daysBefore, fireAt, id: EXAM_NOTIF_BASE + i };
    }).filter(n => n.fireAt.getTime() > now.getTime())
      .map(n => ({
        id: n.id,
        title: '仕訳スワイプ',
        body: n.daysBefore === 0
          ? '本日が試験日です。落ち着って実力を出し切りましょう。'
          : `試験まであと${n.daysBefore}日。今日も1問から。`,
        schedule: { at: n.fireAt },
      }));
    if (notifications.length) await plugin.schedule({ notifications }).catch(() => {});
  }
  async function scheduleDailyReminder(due) {
    const plugin = localNotifications();
    if (!plugin) return;
    await plugin.cancel({ notifications: [{ id: DAILY_NOTIF_ID }] }).catch(() => {});
    if (!settings.remindersEnabled) return;
    if (!(await ensureNotificationPermission())) return;
    const fireAt = new Date();
    fireAt.setHours(REMINDER_HOUR, 0, 0, 0);
    if (fireAt.getTime() <= Date.now()) fireAt.setDate(fireAt.getDate() + 1);
    const body = due > 0 ? `今日の復習が${due}枚待っています。` : '今日も1問だけ、手を動かしてみませんか。';
    await plugin.schedule({
      notifications: [{ id: DAILY_NOTIF_ID, title: '仕訳スワイプ', body, schedule: { at: fireAt } }],
    }).catch(() => {});
  }
  function setExamDate(dateStr) {
    settings.examDate = dateStr || null;
    save();
    updateExamPanel();
    scheduleExamReminders();
  }
  function setRemindersEnabled(enabled) {
    settings.remindersEnabled = enabled;
    save();
    els.reminderToggle.setAttribute('aria-pressed', String(enabled));
    els.reminderToggle.textContent = `リマインダー: ${enabled ? 'ON' : 'OFF'}`;
    updateExamPanel();
    scheduleExamReminders();
    scheduleDailyReminder(dueCards().length);
  }
  function renderWeak() {
    const map = new Map();
    pool().forEach(q => {
      const r = record(q.id);
      if (!r?.attempts) return;
      const v = map.get(q.category) || { attempts: 0, correct: 0 };
      v.attempts += r.attempts; v.correct += r.correct;
      map.set(q.category, v);
    });
    const rows = [...map.entries()]
      .map(([category, v]) => ({ category, ...v, rate: Math.round((v.correct / v.attempts) * 100) }))
      .sort((a, b) => a.rate - b.rate).slice(0, 6);
    els.weakCategoryList.innerHTML = rows.length
      ? rows.map(r => `<div class="weak-row"><strong>${escapeHtml(r.category)}</strong><span>${r.correct}/${r.attempts}問・${r.rate}%</span><div class="weak-bar"><i style="width:${r.rate}%"></i></div></div>`).join('')
      : '<p class="empty-message">回答すると論点別の正答率が表示されます。</p>';
  }
  function toast(message) {
    els.toast.textContent = message;
    els.toast.classList.remove('is-hidden');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => els.toast.classList.add('is-hidden'), 2400);
  }

  /* ------------------------------------------------------------- 音・触覚 */
  function playTone(correct) {
    if (!settings.sound) return;
    try {
      audioContext ||= new (window.AudioContext || window.webkitAudioContext)();
      if (audioContext.state === 'suspended') audioContext.resume();
      const now = audioContext.currentTime;
      (correct ? [660, 990] : [200]).forEach((freq, i) => {
        const o = audioContext.createOscillator();
        const g = audioContext.createGain();
        o.type = correct ? 'sine' : 'square';
        o.frequency.value = freq;
        g.gain.setValueAtTime(0.07, now + i * 0.07);
        g.gain.exponentialRampToValueAtTime(0.001, now + i * 0.07 + 0.16);
        o.connect(g).connect(audioContext.destination);
        o.start(now + i * 0.07);
        o.stop(now + i * 0.07 + 0.16);
      });
    } catch { settings.sound = false; }
  }
  function buzz(correct) {
    if (!settings.haptics) return;
    // iOSはnavigator.vibrate()に非対応のため、Capacitorのネイティブアプリとして動いている時は
    // Haptics プラグイン（Taptic Engine）を使う。Web版（PWA）では従来通りVibration APIにフォールバック。
    const haptics = nativePlugin('Haptics');
    if (haptics) {
      const feedback = correct
        ? haptics.impact({ style: 'LIGHT' })
        : haptics.notification({ type: 'ERROR' });
      Promise.resolve(feedback).catch(() => {});
      return;
    }
    try { navigator.vibrate?.(correct ? 12 : [0, 40, 60, 40]); } catch { /* 非対応端末では何もしない */ }
  }

  /* -------------------------------------------------------------- スワイプ */
  function bindSwipe() {
    const card = els.questionCard;
    let id = null, x0 = 0, y0 = 0, dx = 0, axis = null, startedAt = 0;

    const reset = () => {
      id = null; dx = 0; axis = null;
      card.classList.remove('is-dragging');
      card.style.transform = '';
      card.removeAttribute('data-direction');
    };
    card.addEventListener('pointerdown', e => {
      if (!game || game.locked) return;
      id = e.pointerId; x0 = e.clientX; y0 = e.clientY; dx = 0; axis = null; startedAt = performance.now();
      card.classList.add('is-dragging');
    });
    card.addEventListener('pointermove', e => {
      if (id !== e.pointerId || !game || game.locked) return;
      const mx = e.clientX - x0, my = e.clientY - y0;
      if (!axis) {
        if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
        // 横に動いたときだけカードを掴む＝縦スクロールを邪魔しない
        axis = Math.abs(mx) > Math.abs(my) ? 'x' : 'y';
        if (axis === 'x') card.setPointerCapture?.(e.pointerId);
      }
      if (axis !== 'x') return;
      e.preventDefault();
      dx = mx;
      card.style.transform = `translate3d(${dx}px,0,0) rotate(${Math.max(-12, Math.min(12, dx / 18))}deg)`;
      if (Math.abs(dx) >= SWIPE_FLICK_DISTANCE) card.dataset.direction = dx < 0 ? 'debit' : 'credit';
      else card.removeAttribute('data-direction');
    });
    const end = e => {
      if (id !== e.pointerId) return;
      const moved = dx, wasHorizontal = axis === 'x';
      const quickFlick = performance.now() - startedAt <= SWIPE_FLICK_TIME
        && Math.abs(moved) >= SWIPE_FLICK_DISTANCE;
      reset();
      if (!wasHorizontal) return;
      if (moved <= -SWIPE_COMMIT_DISTANCE || (quickFlick && moved < 0)) answer('debit');
      else if (moved >= SWIPE_COMMIT_DISTANCE || (quickFlick && moved > 0)) answer('credit');
    };
    card.addEventListener('pointerup', end);
    card.addEventListener('pointercancel', end);
  }

  /* --------------------------------------------------------------- 初期化 */
  function setTrack(track) {
    if (LOCKED_TRACKS.includes(track) && !settings.unlocked) {
      revealUnlockPanel();
      return;
    }
    selectedTrack = track;
    settings.track = track;
    document.querySelectorAll('.grade-button').forEach(b => b.classList.toggle('is-active', b.dataset.grade === track));
    save(); updateHome(); renderWeak();
  }

  /* ---------------------------------------------------------- 2級アンロック（買い切りIAP） */
  // Web版（PWA）にはApp内課金が存在しないため、2級はiOSアプリでのみ解放できる。
  // ここで無料公開してしまうと iOSでの購入が意味をなさなくなるため、Web版でも同じくロックする。
  function purchasesPlugin() {
    return nativePlugin('NativePurchases');
  }
  function updateLockUI() {
    document.querySelectorAll('.grade-button').forEach(b => {
      const locked = LOCKED_TRACKS.includes(b.dataset.grade) && !settings.unlocked;
      b.classList.toggle('is-locked', locked);
      b.textContent = (b.dataset.label || (b.dataset.label = b.textContent)) + (locked ? ' 🔒' : '');
    });
    els.unlockPanel.classList.toggle('is-hidden', settings.unlocked);
  }
  function revealUnlockPanel() {
    if (settings.unlocked) return;
    els.unlockPanel.classList.remove('is-hidden');
    try { els.unlockPanel.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* 古い環境等では無視 */ }
    if (!isNative()) {
      els.unlockNote.textContent = '2級（商業簿記・工業簿記）はiOSアプリでご利用いただけます。';
    }
  }
  async function refreshProductPrice() {
    const plugin = purchasesPlugin();
    if (!plugin || !isNative()) return;
    try {
      const res = await plugin.getProduct({
        productIdentifier: UNLOCK_PRODUCT_ID,
        productType: 'inapp',
      });
      if (res?.product?.priceString) els.unlockPrice.textContent = res.product.priceString;
    } catch { /* ストア接続前などは既定表示のままにする */ }
  }
  async function checkEntitlements() {
    const plugin = purchasesPlugin();
    if (!plugin || !isNative()) return;
    try {
      const res = await plugin.getPurchases({
        productType: 'inapp',
        onlyCurrentEntitlements: true,
      });
      const owned = res?.purchases?.some(t =>
        t.productIdentifier === UNLOCK_PRODUCT_ID && !t.revocationDate
      );
      if (owned && !settings.unlocked) { settings.unlocked = true; save(); }
      updateLockUI();
    } catch { /* 通信不可時は既存のローカル状態のまま */ }
  }
  async function purchaseUnlock() {
    const plugin = purchasesPlugin();
    if (!plugin || !isNative()) {
      toast('2級はiOSアプリでご購入いただけます。');
      return;
    }
    els.purchaseButton.disabled = true;
    els.unlockNote.textContent = '購入処理中…';
    try {
      const transaction = await plugin.purchaseProduct({
        productIdentifier: UNLOCK_PRODUCT_ID,
        productType: 'inapp',
      });
      if (transaction?.productIdentifier === UNLOCK_PRODUCT_ID) {
        settings.unlocked = true; save(); updateLockUI(); updateHome();
        els.unlockNote.textContent = '';
        toast('2級を解放しました。ありがとうございます！');
      } else {
        els.unlockNote.textContent = '購入を確認できませんでした。時間をおいて再度お試しください。';
      }
    } catch (error) {
      els.unlockNote.textContent = purchaseErrorMessage(error);
    } finally {
      els.purchaseButton.disabled = false;
    }
  }
  function purchaseErrorMessage(error) {
    const message = String(error?.message || error || '').trim();
    console.error('App内課金エラー:', message || error);
    if (/cancel|キャンセル/i.test(message)) return '';
    if (/cannot find product|product not found|invalid product/i.test(message)) {
      return 'App Storeで商品情報を取得できませんでした。商品設定を確認しています。';
    }
    if (/network|internet|connection|offline|通信|接続/i.test(message)) {
      return 'App Storeに接続できませんでした。通信環境をご確認ください。';
    }
    return message
      ? `購入できませんでした（${message.slice(0, 160)}）`
      : '購入できませんでした。時間をおいて再度お試しください。';
  }
  async function restoreUnlock() {
    const plugin = purchasesPlugin();
    if (!plugin || !isNative()) {
      toast('2級はiOSアプリでご購入いただけます。');
      return;
    }
    els.restoreButton.disabled = true;
    els.unlockNote.textContent = '復元中…';
    try {
      await plugin.restorePurchases();
      await checkEntitlements();
      els.unlockNote.textContent = settings.unlocked ? '' : '復元できる購入履歴が見つかりませんでした。';
      if (settings.unlocked) toast('購入を復元しました。');
    } catch {
      els.unlockNote.textContent = '復元に失敗しました。通信環境をご確認ください。';
    } finally {
      els.restoreButton.disabled = false;
    }
  }

  function bindEvents() {
    document.querySelectorAll('.grade-button').forEach(b => b.addEventListener('click', () => setTrack(b.dataset.grade)));
    document.querySelectorAll('.mode-card').forEach(b => b.addEventListener('click', () => startGame(b.dataset.mode)));
    els.debitButton.addEventListener('click', () => answer('debit'));
    els.creditButton.addEventListener('click', () => answer('credit'));
    els.nextButton.addEventListener('click', advance);
    els.backButton.addEventListener('click', goHome);
    els.homeButton.addEventListener('click', goHome);
    els.retryButton.addEventListener('click', () => startGame(els.resultTitle.dataset.mode || 'score'));
    els.mistakeButton.addEventListener('click', () => retryMistakes(els.mistakeButton.dataset.ids));
    els.soundButton.addEventListener('click', () => {
      settings.sound = !settings.sound;
      els.soundButton.setAttribute('aria-pressed', String(settings.sound));
      els.soundButton.textContent = settings.sound ? '♪' : '×';
      save();
    });
    els.resetStatsButton.addEventListener('click', () => {
      if (!confirm('回答履歴・復習予定・連続学習日数・自己ベストをすべて削除しますか？')) return;
      stats = blankStats(); save(); updateHome(); renderWeak(); toast('学習記録をリセットしました。');
    });
    els.examDateInput.addEventListener('change', () => setExamDate(els.examDateInput.value));
    els.reminderToggle.addEventListener('click', () => setRemindersEnabled(!settings.remindersEnabled));
    els.purchaseButton.addEventListener('click', purchaseUnlock);
    els.restoreButton.addEventListener('click', restoreUnlock);
    window.addEventListener('keydown', e => {
      if (els.gameScreen.classList.contains('is-hidden')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); answer('debit'); }
      if (e.key === 'ArrowRight') { e.preventDefault(); answer('credit'); }
      if ((e.key === 'Enter' || e.key === ' ') && !els.feedbackPanel.classList.contains('is-hidden')) { e.preventDefault(); advance(); }
    });
    document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimeout(answer.timer); });
  }

  function normalize(payload) {
    // 1取引 = 複数行（複合仕訳）に対応。行ごとに1枚のスワイプカードを作る。
    return (payload.transactions || []).flatMap((row, i) => {
      const track = row.s || (Number(row.g) === 3 ? 'grade3' : 'commercial');
      const lines = row.lines || [];
      const base = { track, grade: row.g, category: row.c, transaction: row.t, journal: row.j, lineCount: lines.length };
      return lines.map((line, li) => ({
        ...base,
        id: `${track}-${i}-${li}`,
        account: line.account,
        correctSide: line.side === 'd' ? 'debit' : 'credit',
        explanation: line.explain,
        element: line.element,
      }));
    });
  }

  async function initialize() {
    bindEvents();
    bindSwipe();
    setTrack(['grade3', 'commercial', 'industrial', 'all'].includes(settings.track) ? settings.track : 'grade3');
    els.soundButton.setAttribute('aria-pressed', String(settings.sound));
    els.soundButton.textContent = settings.sound ? '♪' : '×';
    els.examDateInput.value = settings.examDate || '';
    els.reminderToggle.setAttribute('aria-pressed', String(settings.remindersEnabled));
    els.reminderToggle.textContent = `リマインダー: ${settings.remindersEnabled ? 'ON' : 'OFF'}`;
    updateExamPanel();
    scheduleExamReminders(); // 起動のたびに再スケジュールし、通知が消えたままにならないようにする
    updateLockUI();
    checkEntitlements();
    refreshProductPrice();
    try {
      const res = await fetch('data/questions.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      allQuestions = normalize(await res.json());
      updateHome(); renderWeak();
    } catch (error) {
      console.error(error);
      els.questionCountBadge.textContent = '読込失敗';
      toast('問題データを読み込めませんでした。通信環境をご確認ください。');
    }
    if ('serviceWorker' in navigator && !window.Capacitor?.isNativePlatform?.()) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
  }

  initialize();
})();
