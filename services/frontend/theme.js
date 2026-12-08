// Applies the saved light/dark theme before the page paints (loaded in <head>).
try {
  if (localStorage.getItem('dashboard-theme') === 'light') document.documentElement.dataset.theme = 'light';
} catch {
  // Storage unavailable: keep the default dark theme.
}
