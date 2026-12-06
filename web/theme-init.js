(function () {
  try {
    var m = localStorage.getItem('rcm_theme');
    if (m === 'light' || m === 'dark') {
      document.documentElement.setAttribute('data-theme', m);
    }
  } catch (e) {}
})();
