// Pure splash progress calculation from finished steps and elapsed time.
// Classic script so splash.html keeps `script-src 'self'`; unit tests load it in node:vm.
(function (root) {
  'use strict';

  // Share of the active step's expected span the bar may glide; only completion fills the rest.
  var GLIDE_SHARE = 0.9;
  // Steps shorter than this flash by too fast to show per-step timing or mark overdue.
  var META_MIN_MS = 2000;
  // Below this threshold, seconds display one decimal place.
  var DECIMAL_SECONDS_BELOW_MS = 10000;

  function secs(ms) {
    return (ms / 1000).toFixed(ms < DECIMAL_SECONDS_BELOW_MS ? 1 : 0) + ' s';
  }

  function isTimed(steps) {
    var previous = 0;
    for (var i = 0; i < steps.length; i++) {
      var end = steps[i].lastEndMs;
      if (typeof end !== 'number' || !isFinite(end) || end < previous) return false;
      previous = end;
    }
    return steps.length > 0 && previous > 0;
  }

  function splashState(steps, done, elapsedMs) {
    var timed = isTimed(steps);
    var total = timed ? steps[steps.length - 1].lastEndMs : steps.length;
    var totalLine = 'Total ' + secs(Math.max(0, elapsedMs)) + (timed ? ' · last launch ' + secs(total) : '');
    function endOf(i) {
      return (timed ? steps[i].lastEndMs : i + 1) / total;
    }

    // Active step is the first unfinished one; later steps that completed early wait their turn.
    var i = 0;
    var previousEnd = 0;
    while (i < steps.length && typeof done[steps[i].id] === 'number') {
      previousEnd = Math.max(previousEnd, done[steps[i].id]);
      i++;
    }
    if (i === steps.length) {
      return { base: 1, at: 1, status: 'Ready', meta: '', total: totalLine, overdue: false, done: true };
    }

    var base = i === 0 ? 0 : endOf(i - 1);
    var inStep = Math.max(0, elapsedMs - previousEnd);
    var status = steps[i].label;
    if (!timed) {
      return { base: base, at: base, status: status, meta: secs(inStep), total: totalLine, overdue: false, done: false };
    }

    var expected = steps[i].lastEndMs - (i === 0 ? 0 : steps[i - 1].lastEndMs);
    var overdue = inStep > expected && inStep >= META_MIN_MS;
    var at = expected > 0 ? base + GLIDE_SHARE * (endOf(i) - base) * Math.min(1, inStep / expected) : base;
    var meta = overdue
      ? secs(inStep) + ' · slower than last launch (' + secs(expected) + ')'
      : expected >= META_MIN_MS ? secs(inStep) + ' · last launch ' + secs(expected) : '';
    return { base: base, at: at, status: status, meta: meta, total: totalLine, overdue: overdue, done: false };
  }

  root.spillwaySplashProgress = { splashState: splashState };
})(typeof window !== 'undefined' ? window : globalThis);
