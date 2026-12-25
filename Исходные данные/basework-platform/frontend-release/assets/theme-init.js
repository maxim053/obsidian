try {
  const value = localStorage.getItem('basework.theme.v1');
  const theme = value === 'light' || value === 'dark' ? value : value === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : 'dark';
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#1b1d20' : '#f3f4f3';
} catch { document.documentElement.dataset.theme = 'dark'; }
