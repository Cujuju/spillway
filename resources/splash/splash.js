// Boot splash renderer. Separate file so splash.html keeps `script-src 'self'`.
(function () {
  'use strict';

  var bridge = window.spillwaySplash;
  var progress = window.spillwaySplashProgress;
  var root = document.documentElement;
  var win = document.querySelector('.splash-window');
  var nameEl = document.getElementById('splash-name');
  var track = document.getElementById('splash-progress');
  var fill = document.querySelector('.splash-progress-fill');
  var status = document.getElementById('splash-status');
  var meta = document.getElementById('splash-meta');
  var total = document.getElementById('splash-total');
  if (!bridge || !progress || !win || !nameEl || !track || !fill || !status || !meta || !total) return;

  if (bridge.theme && typeof bridge.theme === 'object') {
    if (bridge.theme.scheme === 'light' || bridge.theme.scheme === 'dark') {
      root.dataset.scheme = bridge.theme.scheme;
    }
    var vars = bridge.theme.vars;
    if (vars && typeof vars === 'object') {
      Object.keys(vars).forEach(function (name) {
        var color = vars[name];
        if (name.indexOf('--') === 0 && typeof color === 'string' && CSS.supports('color', color)) {
          root.style.setProperty(name, color);
        }
      });
    }
  }

  function setAppName(name) {
    if (typeof name === 'string' && name) {
      nameEl.textContent = name;
      document.title = name + ' — Starting';
    }
  }
  setAppName(bridge.appName);

  var reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  var steps = null;
  var startAt = 0;
  var done = {};
  var frame = 0;

  function paint() {
    frame = 0;
    if (!steps) return;
    var s = progress.splashState(steps, done, Date.now() - startAt);
    var at = reducedMotion.matches ? s.base : s.at;
    fill.style.width = (Math.min(1, Math.max(0, at)) * 100).toFixed(2) + '%';
    track.setAttribute('aria-valuenow', String(Math.round(at * 100)));
    status.textContent = s.status;
    meta.textContent = s.meta;
    total.textContent = s.total;
    win.toggleAttribute('data-overdue', s.overdue);
    win.toggleAttribute('data-done', s.done);
    if (!s.done) frame = requestAnimationFrame(paint);
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(paint);
  }

  bridge.onInit(function (init) {
    if (!init || !Array.isArray(init.steps) || typeof init.startAt !== 'number') return;
    setAppName(init.appName);
    steps = init.steps.filter(function (step) {
      return step && typeof step.id === 'string' && typeof step.label === 'string';
    });
    startAt = init.startAt;
    // Negative delay keeps animation phase continuous when the app's splash replaces devSplash.
    root.style.setProperty('--splash-clock', startAt - Date.now() + 'ms');
    schedule();
  });

  bridge.onProgress(function (update) {
    if (!update || !update.done || typeof update.done !== 'object') return;
    done = update.done;
    schedule();
  });
})();
