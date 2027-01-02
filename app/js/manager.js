/**
 * ShiftMate — setup and the manager screens (docs/UI-SPEC.md §5).
 *
 * Three things live here:
 *   - first-time setup, and "Change connection" later: the link and pairing key are
 *     checked against the real web app before anything is saved;
 *   - manager sign-in: a manager's own PIN, or the ShiftMate admin's 8-digit pairing key;
 *   - the manager panel: what this tablet is doing, and the four buttons.
 *
 * Deliberately no link to the Google Sheet: tapping one would open Chrome and break out
 * of Android app pinning. The Sheet is named in plain words instead.
 */
'use strict';
var SMManager = (function () {
  var $ = function (id) { return document.getElementById(id); };
  var text = function (id, value) { $(id).textContent = value; };

  var busy = false;                 // a button is working: do not start another
  var changing = false;             // the setup screen was opened from "Change connection"
  // how the panel was opened: the pairing key (the ShiftMate admin) or a manager's own PIN. It
  // decides the header, because "Manager / Sunrise Café" is wrong when it is Isanka standing there.
  var asAdmin = false;

  // ------------------------------------------------------------------ setup
  function openSetup(opts) {
    var options = opts || {};
    changing = !!options.changing;
    $('setup-cancel').hidden = !changing;
    text('setup-title', changing ? 'Change the connection' : 'Connect this tablet');
    text('setup-save', changing ? 'Save and test' : 'Save and test');
    showResult('setup-result', null);

    $('setup-url').value = options.conn ? options.conn.url : '';
    // Always empty: the pairing key is not kept on this tablet, so it is typed again every time
    // (docs/M6-PLAN.md "Change A"). Pre-filling it would mean we had stored it.
    $('setup-key').value = '';
    $('setup-device').value = (options.conn && options.conn.device) || 'Shop tablet';
    setKeyVisible(false);
    markBad('setup-url', false);
    markBad('setup-key', false);

    SMUi.show('setup');
  }

  function setKeyVisible(visible) {
    $('setup-key').type = visible ? 'text' : 'password';
    $('setup-key-show').setAttribute('aria-pressed', visible ? 'true' : 'false');
    text('setup-key-show', visible ? 'Hide' : 'Show');
  }

  function markBad(id, bad) { $(id).classList.toggle('is-bad', !!bad); }

  function showResult(id, state, message) {
    var box = $(id);
    if (!state) { box.hidden = true; box.textContent = ''; return; }
    box.hidden = false;
    box.className = 'result result-' + state;
    box.textContent = message;
  }

  /**
   * Connect this tablet as the shop's one shop tablet.
   *
   * The pairing key is typed here, sent once, and never written to IndexedDB: what is saved is the
   * device token the server issues in exchange (docs/M6-PLAN.md "Change A"). The field is cleared
   * as soon as the reply is in, so the key does not even sit in the DOM afterwards.
   *
   * Nothing is saved unless the server really issued a token and then answered with a staff list,
   * which is the same promise as before — a link that answers but holds no staff is not a working
   * connection.
   */
  function saveAndTest() {
    if (busy) return Promise.resolve();
    var conn = {
      url: $('setup-url').value.trim(),
      device: $('setup-device').value.trim() || 'Shop tablet',
    };
    var key = $('setup-key').value.trim();
    markBad('setup-url', false);
    markBad('setup-key', false);
    showResult('setup-result', 'busy', 'Checking the link and the key…');
    busy = true;
    $('setup-save').disabled = true;

    return SMSync.connect(conn, key).then(function (result) {
      $('setup-key').value = '';                        // the key has done its one job
      if (!result.ok) {
        markBad('setup-url', result.field === 'url');
        markBad('setup-key', result.field === 'key' || /pairing key/i.test(result.error || ''));
        showResult('setup-result', 'bad', connectError(result));
        return null;
      }
      var staff = (result.data.employees || []).length;
      showResult('setup-result', 'ok', 'Connected to ' + (result.data.shopName || 'the Sheet') +
        ' · ' + staff + ' ' + (staff === 1 ? 'person' : 'people') + ' on the staff list.');
      SMSync.start();
      SMSync.heartbeat();
      return SMUi.reload().then(function () {
        setTimeout(function () { if (SMUi.view.screen === 'setup') SMUi.goHome(); }, 1500);
      });
    }).catch(function (err) {
      showResult('setup-result', 'bad', SMSync.friendlyError(err));
    }).then(function () {
      busy = false;
      $('setup-save').disabled = false;
    });
  }

  /**
   * A refusal, in words the person holding the tablet can act on. "This shop already has a shop
   * tablet" is the one that needs more than a sentence: it names the tablet holding the slot and
   * what it still has waiting, because that is what decides whether replacing it loses anything.
   */
  function connectError(result) {
    if (result.existing) {
      var e = result.existing;
      var waiting = Number(e.pending) || 0;
      return 'This shop already has a shop tablet — "' + (e.name || 'Shop tablet') + '"' +
        (e.lastSeenAt ? ', last heard from ' + SMState.fmtAgo(e.lastSeenAt, new Date()) : '') + '. ' +
        (waiting
          ? 'It still has ' + waiting + ' ' + (waiting === 1 ? 'entry' : 'entries') + ' waiting to send. '
          : '') +
        'ShiftMate must replace it before this tablet can take over.';
    }
    return result.error;
  }

  // ------------------------------------------------------------------ manager sign-in
  function openSignIn() {
    var grid = $('manager-grid');
    grid.textContent = '';
    var managers = SMUi.data.employees.filter(function (e) { return !!e.manager; });

    managers.forEach(function (emp) {
      var tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'staff-tile';
      tile.setAttribute('data-emp', emp.id);

      var avatar = document.createElement('div');
      avatar.className = 'avatar';
      avatar.textContent = SMState.initials(emp.name);

      var body = document.createElement('div');
      body.className = 'staff-body';
      var name = document.createElement('div');
      name.className = 'staff-name';
      name.textContent = emp.name;
      var chip = document.createElement('div');
      chip.className = 'chip';
      chip.textContent = 'Manager';
      body.appendChild(name);
      body.appendChild(chip);

      tile.appendChild(avatar);
      tile.appendChild(body);
      tile.addEventListener('click', function () { SMUi.openPin(emp.id, 'manager'); });
      grid.appendChild(tile);
    });

    text('signin-shop', SMUi.data.shopName || 'ShiftMate');
    $('manager-none').hidden = managers.length > 0;
    SMUi.show('manager-signin');
  }

  // ------------------------------------------------------------------ panel
  function openPanel(opts) {
    asAdmin = !!(opts && opts.admin);
    renderPanel();
    showResult('manager-result', null);
    SMUi.show('manager');
  }

  function row(list, label, value, tone) {
    var dt = document.createElement('dt');
    dt.textContent = label;
    var dd = document.createElement('dd');
    dd.textContent = value;
    if (tone) dd.className = 'is-' + tone;
    list.appendChild(dt);
    list.appendChild(dd);
  }

  /**
   * One fact in the Details grid: a small label/value pair, two to a line. The pair is wrapped in a
   * div so the grid lays out pairs rather than alternating cells, which is what lets the label sit
   * left and the value right inside one column.
   */
  function detail(list, label, value, tone) {
    var wrap = document.createElement('div');
    var dt = document.createElement('dt');
    dt.textContent = label;
    var dd = document.createElement('dd');
    dd.textContent = value;
    dd.title = value;                       // the value is ellipsised if it is long
    if (tone) dd.className = 'is-' + tone;
    wrap.appendChild(dt);
    wrap.appendChild(dd);
    list.appendChild(wrap);
  }

  function renderPanel() {
    var data = SMUi.data;
    var now = new Date();
    var sync = data.sync || {};
    var offline = !navigator.onLine;

    // the ShiftMate admin is not the shop's manager and does not work for the shop
    text('manager-role', asAdmin ? 'Admin' : 'Manager');
    text('manager-shop', asAdmin ? 'ShiftMate' : (data.shopName || 'ShiftMate'));

    // The few things a manager actually watches, in full-size rows. Everything technical goes into
    // the Details grid below, which is how the card fits a short screen with room for more rows.
    var list = $('manager-status');
    list.textContent = '';
    row(list, 'Connection',
      offline ? 'No Wi-Fi' : sync.lastError ? 'Problem' : 'Connected',
      offline ? 'bad' : sync.lastError ? 'warn' : 'good');
    row(list, 'Last sync', sync.lastSyncAt
      ? SMState.fmtTime(new Date(sync.lastSyncAt)) + ' · ' + SMState.fmtAgo(sync.lastSyncAt, now)
      : 'Not synced yet', sync.lastSyncAt ? null : 'warn');
    row(list, 'Waiting to send', String(data.pending), data.pending ? 'warn' : 'good');
    if (data.held) {
      row(list, 'Held for the licence', String(data.held), 'warn');
    }
    row(list, 'Oldest waiting', data.oldest
      ? SMState.fmtTime(new Date(data.oldest)) + ' · ' + SMState.fmtAgo(data.oldest, now)
      : '—');
    // managers see the date and the days left, not just a countdown (docs/M6-PLAN.md §14.2);
    // staff never see any of this
    var trial = data.trial || {};
    if (trial.endDate) {
      row(list, 'Trial',
        SMState.trialDaysLabel(trial) + ' · ends ' + SMState.trialEndLabel(trial),
        trial.locked ? 'bad' : trial.lastWeek ? 'warn' : null);
    }

    var details = $('manager-details');
    details.textContent = '';
    detail(details, 'Staff list', sync.lastBootstrapAt
      ? SMState.fmtAgo(sync.lastBootstrapAt, now) : 'Not yet');
    detail(details, 'Storage protected', data.persisted ? 'Yes' : 'No', data.persisted ? 'good' : 'warn');
    detail(details, 'Works offline', data.offlineReady ? 'Yes' : 'Not yet',
      data.offlineReady ? 'good' : 'warn');
    detail(details, 'Device name', (data.device || '') || '—');
    detail(details, 'This device is', data.deviceKind === 'manager' ? 'Manager device' : 'Shop tablet');
    // a tablet upgraded from 1.0.x until it has traded its saved key for a token (§2.7)
    detail(details, 'Registered as', data.conn && data.conn.token
      ? (data.conn.deviceId || '?')
      : 'not yet', data.conn && data.conn.token ? 'good' : 'warn');
    detail(details, 'App version', APP_VERSION);

    // a wrong tablet clock writes wrong times and nothing else would catch it
    var drift = $('manager-drift');
    if (SMState.driftIsBad(sync.driftMs)) {
      var mins = Math.round(Math.abs(sync.driftMs) / 60000);
      drift.hidden = false;
      drift.innerHTML = '<strong>This tablet’s clock is wrong.</strong> It is about ' + mins +
        ' minute' + (mins === 1 ? '' : 's') + ' ' + (sync.driftMs > 0 ? 'ahead of' : 'behind') +
        ' the Sheet, so times recorded here will be wrong. Fix the date and time in Android settings.';
    } else {
      drift.hidden = true;
    }

    renderTrialNotice(trial);

    // shifts from an earlier day that were never clocked out: what the Sheet reports
    // (the last fortnight, complete) plus anything this tablet can still see is open
    var openShifts = SMState.mergeOpenShifts(data.serverOpenShifts, data.allEvents, now);
    var notice = $('manager-open-shifts');
    if (openShifts.length) {
      notice.hidden = false;
      var items = openShifts.map(function (s) {
        var emp = SMUi.employee(s.emp_id);
        return '<li>' + escapeHtml((emp && emp.name) || s.emp_id) + ' — ' +
          escapeHtml(SMState.fmtDayKey(s.date)) + '</li>';
      }).join('');
      // Without openShifts from the Sheet this list is only what THIS tablet still holds,
      // so it says where it came from rather than reading as the whole picture. Once the
      // Sheet reports open shifts the list IS complete and the sentence comes out
      // (docs/DECISIONS.md).
      var source = data.serverOpenShifts ? '' : ' From this tablet’s records.';
      notice.innerHTML = '<strong>Someone never clocked out.</strong>' + source +
        ' Fix it in the ShiftMate Google Sheet, on the Time log tab.<ul>' + items + '</ul>';
    } else {
      notice.hidden = true;
    }

    var error = $('manager-error');
    if (sync.lastError && !offline) {
      error.hidden = false;
      error.innerHTML = '<strong>Last sync problem</strong>' + escapeHtml(sync.lastError);
    } else {
      error.hidden = true;
    }
  }

  /**
   * What the manager is told about the trial: nothing until the last week, then a reminder, and
   * during the 48-hour grace the one message that needs acting on - this tablet is still recording
   * but cannot reach ShiftMate, and there is a deadline on that (docs/M6-PLAN.md §3.4a).
   */
  function renderTrialNotice(trial) {
    var box = $('manager-trial');
    if (!trial || !trial.endDate) { box.hidden = true; return; }
    var contact = trial.contact || {};
    var who = [contact.email, contact.phone].filter(function (x) { return !!x; }).join(' · ');
    var ends = SMState.trialEndLabel(trial);

    if (trial.inGrace) {
      var hours = Math.max(1, Math.round(trial.msOfGraceLeft / 36e5));
      box.hidden = false;
      box.className = 'notice notice-warn';
      box.innerHTML = '<strong>ShiftMate\u2019s trial has ended and this tablet cannot reach ShiftMate.</strong>' +
        ' It will keep recording times for about ' + hours + ' more ' + (hours === 1 ? 'hour' : 'hours') +
        ', then stop. Times recorded now are saved here and will be sent once ShiftMate confirms the licence.' +
        (who ? ' Contact ShiftMate: ' + escapeHtml(who) + '.' : '');
      return;
    }
    if (trial.locked) {
      box.hidden = false;
      box.className = 'notice notice-bad';
      box.innerHTML = '<strong>ShiftMate\u2019s trial ended on ' + escapeHtml(ends) + '.</strong>' +
        ' Staff cannot clock in or out until it is renewed. Anything already recorded is safe.' +
        (who ? ' Contact ShiftMate: ' + escapeHtml(who) + '.' : '');
      return;
    }
    if (trial.lastWeek) {
      box.hidden = false;
      box.className = 'notice notice-warn';
      box.innerHTML = '<strong>ShiftMate\u2019s trial ends on ' + escapeHtml(ends) + '.</strong>' +
        ' Contact ShiftMate to keep using it.' + (who ? ' ' + escapeHtml(who) + '.' : '');
      return;
    }
    box.hidden = true;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  // ------------------------------------------------------------------ panel buttons
  function withBusy(button, label, work) {
    if (busy) return Promise.resolve();
    busy = true;
    button.disabled = true;
    showResult('manager-result', 'busy', label);
    return Promise.resolve()
      .then(work)
      .catch(function (err) { showResult('manager-result', 'bad', SMSync.friendlyError(err)); })
      .then(function () {
        busy = false;
        button.disabled = false;
        return SMUi.reload().then(renderPanel);
      });
  }

  function syncNow() {
    return withBusy($('manager-sync'), 'Sending…', function () {
      return SMSync.syncNow('manager', { force: true }).then(function (result) {
        if (result && result.ok) {
          showResult('manager-result', 'ok', result.accepted
            ? 'Sent. The Sheet has ' + result.accepted + ' ' +
              (result.accepted === 1 ? 'entry' : 'entries') + ' from this tablet.'
            : 'Sent. Nothing was waiting.');
        } else {
          showResult('manager-result', 'bad', (result && result.error) || 'Could not reach the Sheet.');
        }
      });
    });
  }

  function refreshStaff() {
    return withBusy($('manager-refresh'), 'Reading the staff list…', function () {
      return SMSync.refreshBootstrap().then(function (result) {
        if (result && result.ok) {
          showResult('manager-result', 'ok', 'Staff list updated · ' + result.employees + ' ' +
            (result.employees === 1 ? 'person' : 'people') + '.');
        } else {
          showResult('manager-result', 'bad', (result && result.error) || 'Could not read the staff list.');
        }
      });
    });
  }

  /** Chrome is likelier to grant persistent storage once notifications are allowed. */
  function allowNotifications() {
    return withBusy($('manager-notify'), 'Asking…', function () {
      if (typeof Notification === 'undefined' || !Notification.requestPermission) {
        showResult('manager-result', 'bad', 'This tablet does not offer notifications.');
        return undefined;
      }
      return Promise.resolve(Notification.requestPermission()).then(function (permission) {
        return SMDb.requestPersist().then(function (persisted) {
          if (permission === 'granted') {
            showResult('manager-result', 'ok', 'Notifications allowed. Storage protected: ' +
              (persisted ? 'yes' : 'not yet') + '. No notifications are ever sent.');
          } else {
            showResult('manager-result', 'bad', 'Notifications were not allowed (' + permission + ').');
          }
        });
      });
    });
  }

  /**
   * Change connection: try to clear the outbox first, and if anything is still waiting,
   * say plainly where it will end up. Nothing waiting is ever deleted.
   */
  function changeConnection() {
    return withBusy($('manager-change'), 'Checking what is still waiting…', function () {
      return SMSync.syncNow('before-change').then(function () {
        return SMDb.pendingInfo();
      }).then(function (pending) {
        showResult('manager-result', null);
        if (!pending.pending) return openSetupFromPanel();
        $('cc-body').innerHTML = '<strong>' + pending.pending + ' ' +
          (pending.pending === 1 ? 'entry has' : 'entries have') +
          ' not reached the current Sheet.</strong> If you change now they will be sent to the NEW Sheet.';
        SMUi.show('change-conn');
        return undefined;
      });
    });
  }

  function openSetupFromPanel() {
    return SMDb.getConn().then(function (conn) { openSetup({ changing: true, conn: conn }); });
  }

  // ------------------------------------------------------------------ wiring
  function wire() {
    $('setup-save').addEventListener('click', saveAndTest);
    $('setup-cancel').addEventListener('click', function () { openPanel(); });
    $('setup-key-show').addEventListener('click', function () {
      setKeyVisible($('setup-key-show').getAttribute('aria-pressed') !== 'true');
    });

    $('signin-close').addEventListener('click', SMUi.goHome);
    $('use-pairing-key').addEventListener('click', function () { SMUi.openPin(null, 'pairing'); });

    $('manager-close').addEventListener('click', SMUi.goHome);
    $('manager-sync').addEventListener('click', syncNow);
    $('manager-refresh').addEventListener('click', refreshStaff);
    $('manager-notify').addEventListener('click', allowNotifications);
    $('manager-change').addEventListener('click', changeConnection);

    $('cc-back').addEventListener('click', openPanel);
    $('cc-go').addEventListener('click', function () { openSetupFromPanel(); });
  }

  return {
    wire: wire, openSetup: openSetup, openSignIn: openSignIn, openPanel: openPanel,
    renderPanel: renderPanel, saveAndTest: saveAndTest,
  };
})();

if (typeof module !== 'undefined') module.exports = SMManager;
