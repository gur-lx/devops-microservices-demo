const express = require('express');
const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 3011;

const catalog = ['Keyboard', 'Mouse', 'Monitor', 'Webcam', 'Headset', 'Docking Station'];

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'search-service' }));
app.get('/search', (req, res) => {
  const q = (req.query.q || '').toString().toLowerCase();
  const results = q ? catalog.filter(item => item.toLowerCase().includes(q)) : catalog;
  res.json({ query: q, results });
});

// Listen only when run directly (node server.js); tests import the app instead.
if (require.main === module) {
  app.listen(PORT, () => console.log(`search-service listening on ${PORT}`));
}

module.exports = { app };
