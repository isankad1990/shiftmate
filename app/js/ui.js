/**
 * ShiftMate — the staff screens (docs/UI-SPEC.md, docs/design/*.dc.html).
 *
 * Home -> PIN -> My day -> (confirm) -> Home, plus the "clock out without a break" dialog.
 * All the thinking lives in state.js and pin.js; this file only reads IndexedDB, puts
 * values on screen and turns taps into events. A tap is saved locally before anything
 * else and the UI never waits for the network (CLAUDE.md rule 1).
 */
'use strict';
var SMUi = (function () {
  var PIN_IDLE_MS = 30 * 1000;        // PIN screen: 30 s with no input -> Home
  var DAY_IDLE_MS = 20 * 1000;        // My day: 20 s idle -> Home
  var CONFIRM_MS = 2 * 1000;          // "Break started 12:40 pm" -> Home
  var MANAGER_IDLE_MS = 60 * 1000;    // manager screens: 60 s idle -> Home

  var SCREENS = ['home', 'pin', 'day', 'nobreak', 'confirm', 'setup', 'manager',
                 'manager-signin', 'change-conn', 'locked'];

  var LOCK_PAIRING = '__pairing__';   // the pairing key has no employee of its own
  var LOCK_ICON = '<svg width="54" height="54" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="4" y="11" width="16" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path></svg>';

  var ICON = {
    in: '<svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 4h4v16h-4"></path><path d="M10 8l4 4-4 4"></path><path d="M14 12H3"></path></svg>',
    break_start: '<svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h13v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"></path><path d="M17 11h1.5a2.5 2.5 0 0 1 0 5H17"></path><path d="M8 3v3M12 3v3"></path></svg>',
    break_end: '<svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"></path><path d="M3 4v5h5"></path></svg>',
    out: '<svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4H5v16h4"></path><path d="M14 8l4 4-4 4"></path><path d="M18 12H9"></path></svg>',
  };

  // what is on screen right now
  var view = {
    screen: null,
    empId: null,
    mode: 'staff',        // 'staff' | 'manager' | 'pairing'
    lockKey: null,        // which lockout counter this keypad is using
    pinLength: 4,
    digits: '',
    busy: false,          // a tap is being recorded: ignore everything else
    locked: false,
    lastError: null,      // the server's own sentence, when it knows something the keypad cannot
  };

  // the last data read from IndexedDB
  var data = { shopName: '', employees: [], events: [], allEvents: [], serverOpenShifts: null,
               pending: 0, oldest: null, lastSyncAt: null, sync: {}, persisted: false,
               device: '', deviceKind: 'shop_tablet', conn: null, policy: null,
               trial: null, held: 0, locks: {}, offlineReady: false };

  var timers = { idle: null, confirm: null, lock: null };

  var $ = function (id) { return document.getElementById(id); };
  var text = function (id, value) { $(id).textContent = value; };

  // ------------------------------------------------------------------ screens
  function show(name) {
    SCREENS.forEach(function (s) { $('screen-' + s).hidden = (s !== name); });
    view.screen = name;
    clearTimeout(timers.idle);
    if (name === 'pin' || name === 'manager-signin') armIdle(PIN_IDLE_MS);
    if (name === 'day' || name === 'nobreak') armIdle(DAY_IDLE_MS);
    if (name === 'manager' || name === 'change-conn') armIdle(MANAGER_IDLE_MS);
  }

  function armIdle(ms) {
    clearTimeout(timers.idle);
    timers.idle = setTimeout(function () { if (!view.busy) goHome(); }, ms);
  }

  /** Any touch or key press on the PIN and My day screens postpones the idle timeout. */
  function pokeIdle() {
    if (view.screen === 'pin' || view.screen === 'manager-signin') armIdle(PIN_IDLE_MS);
    else if (view.screen === 'day' || view.screen === 'nobreak') armIdle(DAY_IDLE_MS);
    else if (view.screen === 'manager' || view.screen === 'change-conn') armIdle(MANAGER_IDLE_MS);
  }

  function goHome() {
    view.empId = null;
    view.mode = 'staff';
    view.lockKey = null;
    view.pinLength = 4;
    view.digits = '';
    view.busy = false;
    view.lastError = null;
    // leaving the manager area forgets the typed PIN and the admin's key: the next write asks again
    if (typeof SMAuth !== 'undefined') { SMAuth.close('left manager area'); SMAuth.clearAdminKey(); }
    clearTimeout(timers.lock);
    // a shop whose trial has run out gets the lock screen instead of Home: there are no staff
    // tiles to press, so no new taps can be recorded (docs/M6-PLAN.md §3.5)
    if (data.trial && data.trial.locked) {
      renderLocked();
      show('locked');
    } else {
      renderHome();
      show('home');
    }
    // the tablet has just gone quiet: a new version that is waiting may take over now
    if (typeof SMUpdate !== 'undefined') SMUpdate.onIdle();
  }

  // ------------------------------------------------------------------ data
  function reload() {
    return Promise.all([SMDb.getBootstrap(), SMDb.allEvents(), SMDb.getSync(),
                        SMDb.getLocks(), SMDb.getPersisted(), SMDb.getConn()])
      .then(function (r) {
        var boot = r[0] || {}, outbox = r[1], sync = r[2], locks = r[3];
        data.conn = r[5] || null;
        data.device = (r[5] && r[5].device) || '';
        data.deviceKind = (r[5] && r[5].deviceKind) || 'shop_tablet';
        // which pinHash rule the cached staff list was built with (docs/M6-PLAN.md §2.4a)
        data.policy = boot.policy || null;
        data.shopName = boot.shopName || '';
        data.employees = boot.employees || [];
        // allEvents keeps earlier days for the manager's "never clocked out" notice;
        // the staff screens only ever see today
        data.allEvents = SMState.merge(boot.today, outbox);
        // what the Sheet itself says about earlier days (null until a bootstrap reports it)
        data.serverOpenShifts = Array.isArray(boot.openShifts) ? boot.openShifts : null;
        data.events = SMState.todayOnly(data.allEvents, new Date());
        data.pending = outbox.length;
        data.held = outbox.filter(function (ev) { return ev.held; }).length;
        data.oldest = outbox.length ? outbox[0].tablet_time : null;
        // where the shop stands in its trial: the cached end date, this tablet's clock, and when
        // the Sheet last heard from us (which is what decides the 48-hour grace - §3.4a)
        data.bootTrial = boot.trial || null;
        data.trial = SMState.trialState(data.bootTrial, new Date(), sync.lastSyncAt);
        data.lastSyncAt = sync.lastSyncAt;
        data.sync = sync;
        data.persisted = r[4];
        data.locks = locks;
        // a controller means this page was served by the service worker, so the app
        // shell is cached and the tablet will open with no Wi-Fi
        data.offlineReady = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
        return data;
      });
  }

  function employee(empId) {
    var found = null;
    data.employees.forEach(function (e) { if (e.id === empId) found = e; });
    return found;
  }

  function eventsFor(empId) { return SMState.forEmployee(data.events, empId); }

  // ------------------------------------------------------------------ clocks
  function tickClocks() {
    var now = new Date();
    text('home-clock', SMState.fmtTime(now));
    text('home-date', SMState.fmtDate(now));
    text('day-clock', SMState.fmtTime(now));
    // the "catching up" banner depends on how long the oldest entry has waited,
    // so the passing of time alone can bring it on
    if (view.screen === 'home') renderConnection();
    // the trial can run out, or the grace window close, with nobody touching the tablet: re-read
    // it from the cache every second and change screen the moment it flips either way
    if (view.screen === 'home' || view.screen === 'locked') {
      var locked = !!(data.trial && data.trial.locked);
      data.trial = SMState.trialState((data.bootTrial || null), now, data.lastSyncAt);
      if (!!data.trial.locked !== locked) goHome();
      else if (view.screen === 'locked') renderLocked();
    }
  }

  // ------------------------------------------------------------------ Home
  function renderHome() {
    var now = new Date();
    text('home-shop', (data.shopName ? data.shopName + ' · ' : '') + 'Time clock');
    text('home-summary', SMState.summaryLine(SMState.summary(data.employees, data.events)));

    var grid = $('staff-grid');
    grid.textContent = '';
    data.employees.forEach(function (emp) {
      var st = SMState.statusOf(eventsFor(emp.id));
      var tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'staff-tile' + (st.state === 'on_break' ? ' is-break' : '');
      tile.setAttribute('data-emp', emp.id);

      var avatar = document.createElement('div');
      avatar.className = 'avatar' + (st.state === 'working' ? ' avatar-working'
        : st.state === 'on_break' ? ' avatar-break' : '');
      avatar.textContent = SMState.initials(emp.name);

      var body = document.createElement('div');
      body.className = 'staff-body';
      var name = document.createElement('div');
      name.className = 'staff-name';
      name.textContent = emp.name;
      var chip = document.createElement('div');
      chip.className = 'chip' + (st.state === 'working' ? ' chip-working'
        : st.state === 'on_break' ? ' chip-break' : '');
      chip.textContent = SMState.statusLine(st);
      body.appendChild(name);
      body.appendChild(chip);

      tile.appendChild(avatar);
      tile.appendChild(body);
      tile.addEventListener('click', function () { openPin(emp.id, 'staff'); });
      grid.appendChild(tile);
    });

    renderConnection(now);
  }

  // ------------------------------------------------------------------ trial ended
  /**
   * The lock screen (docs/M6-PLAN.md §3.5). Everything on it comes from the cached bootstrap, so
   * it works with no Wi-Fi - which is the whole point: a tablet must lock itself without being
   * told to, and unlock itself the moment a bootstrap says the licence is good again.
   */
  function renderLocked() {
    var t = data.trial || {};
    text('locked-shop', data.shopName || 'Time clock');
    text('locked-body', 'ShiftMate\u2019s trial for ' + (data.shopName || 'this shop') +
      (t.endDate ? ' finished on ' + SMState.trialEndLabel(t) : ' has finished') + '.');

    var contact = t.contact || {};
    var box = $('locked-contact');
    var lines = [contact.email, contact.phone].filter(function (x) { return !!x; });
    box.textContent = '';
    var lead = document.createElement('span');
    lead.textContent = lines.length
      ? 'Contact ShiftMate to keep using it:'
      : 'Contact ShiftMate to keep using it.';
    box.appendChild(lead);
    lines.forEach(function (line) {
      var el = document.createElement('span');
      el.textContent = line;
      box.appendChild(el);
    });

    // what is still on the tablet, in the words that matter to a shop: nothing is lost
    var waiting = data.pending;
    text('locked-waiting', waiting
      ? 'Times already recorded are safe. ' + waiting + ' ' + (waiting === 1 ? 'entry is' : 'entries are') +
        ' still to be sent, and will go as soon as ShiftMate confirms the licence.'
      : 'Times already recorded are safe and have all reached ShiftMate.');
  }

  /**
   * The offline banner and the footer line (docs/UI-SPEC.md §1).
   *
   * Offline: say so at once. Online: a waiting entry is normal for a second after every
   * tap, so the banner only appears once the oldest has been stuck past CATCH_UP_MS —
   * otherwise it would blink on and off all day. The footer always shows the count.
   */
  function renderConnection() {
    var offline = !navigator.onLine;
    var waiting = data.pending;
    var banner = $('home-banner');

    if (offline) {
      banner.hidden = false;
      // with nothing waiting there is no count worth saying: "0 entries will sync" reads like
      // something is wrong when in fact everything is already in the Sheet (M5b, emulator run)
      $('home-banner-text').innerHTML = '<strong>Wi-Fi is down.</strong> Keep using the tablet as normal — ' +
        (waiting === 0
          ? 'times are saved here and will sync when Wi-Fi is back.'
          : 'times are saved here and ' + waiting + ' ' + (waiting === 1 ? 'entry' : 'entries') +
            ' will sync when Wi-Fi is back.');
    } else if (waiting > 0 && SMState.waitingIsStale(data.oldest, new Date())) {
      banner.hidden = false;
      $('home-banner-text').innerHTML = '<strong>Catching up.</strong> ' + waiting + ' ' +
        (waiting === 1 ? 'entry is' : 'entries are') + ' saved here and will sync in a moment.';
    } else {
      banner.hidden = true;
    }

    var synced = data.lastSyncAt ? 'Last synced ' + SMState.fmtTime(new Date(data.lastSyncAt)) : 'Not synced yet';
    text('foot-sync', synced + ' · ' + waiting + ' waiting');
    $('foot-dot').className = 'dot' + (offline ? ' dot-offline' : waiting ? ' dot-waiting' : '');
  }

  // ------------------------------------------------------------------ PIN
  /**
   * One keypad, three jobs: a staff 4-digit PIN, a manager's own 6-digit PIN (4 while a PIN left
   * over from before M6 is still accepted), and the ShiftMate admin's 8-digit pairing key. All
   * three go through the same 3-strikes lockout, which is stored per lock key — the pairing key
   * has no employee, so it uses LOCK_PAIRING.
   *
   * The length comes from bootstrap, per employee (`pinLength`), so the keypad submits on the
   * right digit for whoever is standing there.
   */
  function openPin(empId, mode) {
    view.mode = mode || 'staff';
    view.digits = '';

    if (view.mode === 'pairing') {
      view.empId = null;
      view.lockKey = LOCK_PAIRING;
      view.pinLength = 8;
      $('pin-avatar').innerHTML = LOCK_ICON;
      text('pin-greeting', 'ShiftMate admin');
      text('pin-sub', 'Enter the 8-digit pairing key.');
      $('pin-help').innerHTML = 'The pairing key is in the ShiftMate Google Sheet, under ' +
        '<strong>ShiftMate &rsaquo; Show tablet connection details</strong>. It is not kept on ' +
        'this tablet, so it is asked for each time.' +
        '<br>3 wrong tries locks this for 1 minute.';
      text('pin-back-label', 'Go back');
    } else {
      var emp = employee(empId);
      if (!emp) return;
      view.empId = empId;
      view.lockKey = empId;
      view.pinLength = SMState.pinLengthOf(emp, data.policy);
      $('pin-avatar').textContent = SMState.initials(emp.name);
      text('pin-greeting', 'Kia ora, ' + SMState.firstName(emp.name));
      text('pin-sub', (view.mode === 'manager'
        ? 'Enter your ' + view.pinLength + '-digit PIN to open the manager screen.'
        : 'Enter your ' + view.pinLength + '-digit PIN to record your time.'));
      $('pin-help').innerHTML = 'Forgot your PIN? Ask your manager to reset it.' +
        '<br>3 wrong tries locks sign-in for 1 minute.';
      text('pin-back-label', view.mode === 'manager' ? 'Go back' : 'Not you? Go back');
    }

    buildDots();
    setError('');
    refreshLock();
    show('pin');
  }

  function buildDots() {
    var dots = $('pin-dots');
    dots.textContent = '';
    for (var i = 0; i < view.pinLength; i++) dots.appendChild(document.createElement('span'));
    renderDots();
  }

  function renderDots() {
    var spans = $('pin-dots').children;
    for (var i = 0; i < spans.length; i++) spans[i].className = i < view.digits.length ? 'on' : '';
    $('pin-dots').setAttribute('aria-label', view.digits.length + ' of ' + view.pinLength + ' digits entered');
    $('pin-submit').disabled = view.digits.length !== view.pinLength || view.locked;
  }

  /** Show the lock, and lift it by itself the second it runs out. */
  function refreshLock() {
    clearTimeout(timers.lock);
    var wasLocked = view.locked;
    view.locked = SMPin.lockedMsLeft(data.locks, view.lockKey, Date.now()) > 0;
    $('keypad').toggleAttribute('inert', view.locked);
    if (view.locked) {
      setError('Sign-in locked for 1 minute', !wasLocked);
      timers.lock = setTimeout(refreshLock, 1000);     // lift it the moment the minute is up
    } else if (wasLocked) {
      setError('');
    }
    renderDots();
  }

  function setError(message, shake) {
    text('pin-error', message);
    if (message && shake !== false) {
      var card = document.querySelector('.pin-id');
      card.classList.remove('shake');
      void card.offsetWidth;                           // restart the animation
      card.classList.add('shake');
    }
  }

  function pressKey(key) {
    pokeIdle();
    if (view.locked || view.busy) return;
    if (key === 'clear') { view.digits = ''; renderDots(); return; }
    if (key === 'back') { view.digits = view.digits.slice(0, -1); renderDots(); return; }
    if (view.digits.length >= view.pinLength) return;
    view.digits += key;
    renderDots();
    if (view.digits.length === view.pinLength) submitPin();   // auto-submit on the last digit
  }

  /**
   * Is what was typed right?
   *
   * A staff or manager PIN is checked here, against the cached pinHash, so the keypad still works
   * with no Wi-Fi — which is the whole point of the tablet. The pairing key is checked by the
   * SERVER (docs/M6-PLAN.md "Change A"): it is not stored here any more, so there is nothing to
   * compare it with. That makes the ShiftMate admin door online-only, which is no loss — everything
   * behind it needs the network anyway — while a manager's own PIN still opens the panel offline.
   */
  function checkDigits(digits) {
    if (view.mode === 'pairing') {
      return SMSync.adminSignIn(digits).then(function (result) {
        // a plainly wrong key keeps the keypad's own wording ("didn't match"); anything else —
        // no Wi-Fi, a frozen counter, a revoked tablet — is the server's sentence, which says
        // something the keypad cannot work out for itself
        view.lastError = (!result.ok && result.code !== 'BAD_KEY') ? result.error : null;
        return !!result.ok;
      });
    }
    var emp = employee(view.empId);
    if (!emp) return Promise.resolve(false);
    if (view.mode === 'manager' && !emp.manager) return Promise.resolve(false);
    return SMPin.verifyWith(SMPin.browserSha256Hex, data.policy, data.conn, emp, digits)
      .then(function (ok) {
        // hold the PIN for five minutes so the manager screens can authorise writes with it;
        // the server still checks it on every single request
        if (ok && view.mode === 'manager') SMAuth.openWindow(emp.id, digits, Date.now());
        return ok;
      });
  }

  function submitPin() {
    if (view.locked || view.busy || view.digits.length !== view.pinLength) return;
    var mode = view.mode, empId = view.empId, lockKey = view.lockKey, digits = view.digits;
    var wrongWords = mode === 'pairing' ? 'That pairing key didn’t match' : "That PIN didn't match";
    view.lastError = null;
    view.busy = true;
    $('keypad').toggleAttribute('inert', true);

    return checkDigits(digits).then(function (ok) {
      var attempt = SMPin.registerAttempt(data.locks, lockKey, Date.now(), ok);
      data.locks = attempt.locks;
      return SMDb.setLocks(attempt.locks).then(function () { return attempt; });
    }).catch(function () {
      return SMPin.registerAttempt(data.locks, lockKey, Date.now(), false);
    }).then(function (attempt) {
      view.busy = false;
      view.digits = '';
      if (attempt.ok) {
        setError('');
        if (mode === 'staff') openDay(empId);
        // the pairing key is the ShiftMate admin, not one of the shop's managers: the panel's
        // header says so, because the two are different people with different jobs
        else SMManager.openPanel({ admin: mode === 'pairing' });
        return;
      }
      $('keypad').toggleAttribute('inert', false);
      if (attempt.locked) refreshLock();
      else { setError(view.lastError || wrongWords); renderDots(); }
    });
  }

  // ------------------------------------------------------------------ My day
  function openDay(empId) {
    view.empId = empId;
    renderDay();
    show('day');
  }

  function renderDay() {
    var emp = employee(view.empId);
    if (!emp) return goHome();
    var now = new Date();
    var evs = eventsFor(view.empId);
    var st = SMState.statusOf(evs);
    var next = SMState.nextAction(evs);

    var dayAvatar = $('day-avatar');
    dayAvatar.textContent = SMState.initials(emp.name);
    dayAvatar.className = 'avatar' + (st.state === 'on_break' ? ' avatar-break'
      : st.state === 'finished' || st.state === 'not_in' ? '' : ' avatar-working');
    text('day-name', emp.name);
    text('day-date', SMState.fmtDate(now));

    var statusWords = { working: 'Working · since ' + SMState.fmtTime(st.inAt),
                        on_break: 'On break · since ' + SMState.fmtTime(st.since),
                        finished: 'Finished · out ' + SMState.fmtTime(st.since),
                        not_in: 'Not in yet' };
    var status = $('day-status');
    status.textContent = statusWords[st.state];
    status.className = 'day-status' + (st.state === 'on_break' ? ' is-break'
      : st.state === 'working' ? '' : ' is-idle');
    text('day-hours', SMState.fmtDuration(SMState.workedMinutes(evs, now)) + ' so far today');

    var main = SMState.mainButton(next.main);
    var btn = $('day-main-btn');
    btn.className = 'action-btn act-' + next.main;
    btn.disabled = false;
    $('day-main-icon').innerHTML = ICON[next.main] || '';
    text('day-main-label', main.label);
    text('day-main-hint', main.hint);

    var secondary = $('day-secondary-btn');
    secondary.hidden = next.secondary !== 'no_break';
    secondary.disabled = false;

    var steps = $('day-steps');
    steps.textContent = '';
    SMState.todaySteps(evs).forEach(function (s) {
      var row = document.createElement('div');
      row.className = 'step is-' + s.state;
      var n = document.createElement('div');
      n.className = 'step-n';
      n.setAttribute('aria-hidden', 'true');
      n.textContent = s.n;
      var label = document.createElement('div');
      label.className = 'step-label';
      label.textContent = s.label;
      var time = document.createElement('div');
      time.className = 'step-time';
      time.textContent = s.time;
      row.appendChild(n);
      row.appendChild(label);
      row.appendChild(time);
      steps.appendChild(row);
    });
  }

  // ------------------------------------------------------------------ taps
  /**
   * One tap: disable the button straight away so a second press cannot register, save the
   * event(s) to IndexedDB, then show the confirmation. The sync runs in the background.
   */
  function tap(action) {
    if (view.busy) return Promise.resolve();
    view.busy = true;
    $('day-main-btn').disabled = true;
    $('day-secondary-btn').disabled = true;
    clearTimeout(timers.idle);

    var now = new Date();
    var events = action === 'no_break'
      ? SMState.noBreakPair(view.empId, now, crypto.randomUUID(), crypto.randomUUID())
      : [SMState.makeEvent(view.empId, action, now, crypto.randomUUID())];

    return SMSync.record(events)
      .then(function () { return reload(); })
      .then(function () {
        showConfirm(action === 'no_break' ? 'out' : action, now);
      })
      .catch(function () {
        view.busy = false;
        renderDay();
      });
  }

  function showConfirm(action, when) {
    text('confirm-text', SMState.confirmText(action, when));
    show('confirm');
    clearTimeout(timers.confirm);
    timers.confirm = setTimeout(function () {
      view.busy = false;
      goHome();
    }, CONFIRM_MS);
  }

  // ------------------------------------------------------------------ no-break dialog
  function openNoBreak() {
    var emp = employee(view.empId);
    var evs = eventsFor(view.empId);
    var now = new Date();
    var st = SMState.statusOf(evs);
    $('nb-body').innerHTML = SMState.firstName(emp.name) + ', you haven’t recorded a break today. ' +
      'Your weekly report will show <strong>“No break”</strong> for today.';
    text('nb-summary', 'Today: In ' + SMState.fmtTime(st.inAt) + ' → Out ' + SMState.fmtTime(now) +
      ' · ' + SMState.fmtDuration(SMState.workedMinutes(evs, now)));
    show('nobreak');
  }

  // ------------------------------------------------------------------ wiring
  function buildKeypad() {
    var keys = [
      { k: '1' }, { k: '2' }, { k: '3' }, { k: '4' }, { k: '5' }, { k: '6' },
      { k: '7' }, { k: '8' }, { k: '9' },
      { k: 'clear', text: 'Clear', label: 'Clear PIN', soft: true },
      { k: '0' },
      { k: 'back', text: '⌫', label: 'Delete last digit', soft: true, glyph: true },
    ];
    var pad = $('keypad');
    pad.textContent = '';
    keys.forEach(function (key) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'key' + (key.soft ? ' key-soft' : '') + (key.glyph ? ' key-wide-glyph' : '');
      b.textContent = key.text || key.k;
      b.setAttribute('aria-label', key.label || ('Digit ' + key.k));
      b.setAttribute('data-key', key.k);
      b.addEventListener('click', function () { pressKey(key.k); });
      pad.appendChild(b);
    });
  }

  function wire() {
    buildKeypad();
    $('pin-back').addEventListener('click', function () {
      if (view.mode === 'staff') goHome();
      else SMManager.openSignIn();
    });
    $('pin-submit').addEventListener('click', submitPin);
    $('day-done').addEventListener('click', goHome);
    $('day-main-btn').addEventListener('click', function () {
      var next = SMState.nextAction(eventsFor(view.empId));
      tap(next.main);
    });
    $('day-secondary-btn').addEventListener('click', function () {
      if (view.busy) return;
      openNoBreak();
    });
    $('nb-back').addEventListener('click', function () { renderDay(); show('day'); });
    $('nb-yes').addEventListener('click', function () { tap('no_break'); });
    $('btn-manager').addEventListener('click', function () { SMManager.openSignIn(); });
    $('locked-manager').addEventListener('click', function () { SMManager.openSignIn(); });

    ['pointerdown', 'keydown'].forEach(function (type) {
      document.addEventListener(type, pokeIdle, true);
    });
    document.addEventListener('keydown', function (e) {
      if (view.screen !== 'pin') return;
      if (/^[0-9]$/.test(e.key)) pressKey(e.key);
      else if (e.key === 'Backspace') pressKey('back');
      else if (e.key === 'Escape') goHome();
    });

    window.addEventListener('online', renderConnection);
    window.addEventListener('offline', renderConnection);
  }

  /**
   * Re-draw whatever is on screen after a sync, a bootstrap or a tap. While a tap is being
   * recorded nothing is re-drawn: renderDay() would re-enable the button we just disabled.
   */
  function refresh() {
    return reload().then(function () {
      if (view.busy) renderConnection();
      // a bootstrap can arrive saying the trial has ended, or that it has been extended, while
      // Home or the lock screen is the thing on display: swap them over
      else if (view.screen === 'home' && data.trial && data.trial.locked) goHome();
      else if (view.screen === 'locked' && !(data.trial && data.trial.locked)) goHome();
      else if (view.screen === 'locked') renderLocked();
      else if (view.screen === 'home') renderHome();
      else if (view.screen === 'day') renderDay();
      else if (view.screen === 'manager') SMManager.renderPanel();
      else renderConnection();
    });
  }

  return {
    PIN_IDLE_MS: PIN_IDLE_MS, DAY_IDLE_MS: DAY_IDLE_MS, CONFIRM_MS: CONFIRM_MS,
    LOCK_PAIRING: LOCK_PAIRING, MANAGER_IDLE_MS: MANAGER_IDLE_MS,
    wire: wire, show: show, goHome: goHome, reload: reload, refresh: refresh,
    renderLocked: renderLocked,
    openPin: openPin, employee: employee, armIdle: armIdle,
    renderHome: renderHome, renderConnection: renderConnection, tickClocks: tickClocks,
    view: view, data: data,
  };
})();

if (typeof module !== 'undefined') module.exports = SMUi;
