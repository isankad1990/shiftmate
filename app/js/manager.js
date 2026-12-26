/**
 * ShiftMate — setup and the manager screens (docs/UI-SPEC.md §5).
 *
 * Three things live here:
 *   - first-time setup, and "Change connection" later: the link and pairing key are
 *     checked against the real web app before anything is saved;
 *   - manager sign-in: a manager's own PIN, or the owner's 8-digit pairing key;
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

  // ------------------------------------------------------------------ setup
  function openSetup(opts) {
    var options = opts || {};
    changing = !!options.changing;
    $('setup-cancel').hidden = !changing;
    text('setup-title', changing ? 'Change the connection' : 'Connect this tablet');
    text('setup-save', changing ? 'Save and test' : 'Save and test');
    showResult('setup-result', null);

    $('setup-url').value = options.conn ? options.conn.url : '';
    $('setup-key').value = options.conn ? options.conn.key : '';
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

  /** Save and test: both checks must pass, and only then is anything written. */
  function saveAndTest() {
    if (busy) return Promise.resolve();
    var conn = {
      url: $('setup-url').value.trim(),
      key: $('setup-key').value.trim(),
      device: $('setup-device').value.trim() || 'Shop tablet',
    };
    markBad('setup-url', false);
    markBad('setup-key', false);
    showResult('setup-result', 'busy', 'Checking the link and the key…');
    busy = true;
    $('setup-save').disabled = true;

    return SMSync.testConnection(conn).then(function (tested) {
      if (!tested.ok) {
        markBad('setup-url', !SMState.looksLikeWebAppUrl(conn.url));
        markBad('setup-key', !SMState.looksLikePairingKey(conn.key) || /pairing key/i.test(tested.error));
        showResult('setup-result', 'bad', tested.error);
        return null;
      }
      return SMSync.saveConnection(conn, tested).then(function () {
        var staff = (tested.data.employees || []).length;
        showResult('setup-result', 'ok', 'Connected to ' + (tested.data.shopName || 'the Sheet') +
          ' · ' + staff + ' ' + (staff === 1 ? 'person' : 'people') + ' on the staff list.');
        SMSync.start();
        SMSync.heartbeat();
        return SMUi.reload().then(function () {
          setTimeout(function () { if (SMUi.view.screen === 'setup') SMUi.goHome(); }, 1500);
        });
      });
    }).catch(function (err) {
      showResult('setup-result', 'bad', SMSync.friendlyError(err));
    }).then(function () {
      busy = false;
      $('setup-save').disabled = false;
    });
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

    $('manager-none').hidden = managers.length > 0;
    SMUi.show('manager-signin');
  }

  // ------------------------------------------------------------------ panel
  function openPanel() {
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

  function renderPanel() {
    var data = SMUi.data;
    var now = new Date();
    var sync = data.sync || {};
    var offline = !navigator.onLine;

    text('manager-shop', data.shopName || 'ShiftMate');

    var list = $('manager-status');
    list.textContent = '';
    row(list, 'Connection',
      offline ? 'No Wi-Fi' : sync.lastError ? 'Problem' : 'Connected',
      offline ? 'bad' : sync.lastError ? 'warn' : 'good');
    row(list, 'Last sync', sync.lastSyncAt
      ? SMState.fmtTime(new Date(sync.lastSyncAt)) + ' · ' + SMState.fmtAgo(sync.lastSyncAt, now)
      : 'Not synced yet', sync.lastSyncAt ? null : 'warn');
    row(list, 'Waiting to send', String(data.pending), data.pending ? 'warn' : 'good');
    row(list, 'Oldest waiting', data.oldest
      ? SMState.fmtTime(new Date(data.oldest)) + ' · ' + SMState.fmtAgo(data.oldest, now)
      : '—');
    row(list, 'Storage protected', data.persisted ? 'Yes' : 'No', data.persisted ? 'good' : 'warn');
    row(list, 'Works without Wi-Fi', data.offlineReady ? 'Yes' : 'Not yet',
      data.offlineReady ? 'good' : 'warn');
    row(list, 'Staff list updated', sync.lastBootstrapAt
      ? SMState.fmtAgo(sync.lastBootstrapAt, now) : 'Not yet');
    row(list, 'Device name', (data.device || '') || '—');
    row(list, 'App version', APP_VERSION);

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
