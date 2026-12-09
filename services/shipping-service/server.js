const express = require('express');
const { startIfMain, addMetrics } = require('./service-kit');
const app = express();
app.disable('x-powered-by');
addMetrics(app, 'shipping-service');
const PORT = process.env.PORT || 3010;

app.use(express.json());

const shipments = [
  { id: 1, orderId: 1, carrier: 'FedEx', status: 'in-transit' },
  { id: 2, orderId: 2, carrier: 'UPS', status: 'delivered' },
];

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'shipping-service' }));
app.get('/shipments', (req, res) => res.json(shipments));
app.get('/shipments/:id', (req, res) => {
  const shipment = shipments.find(s => s.id === Number(req.params.id));
  if (!shipment) return res.status(404).json({ error: 'not found' });
  res.json(shipment);
});

startIfMain(module, app, { service: 'shipping-service', port: PORT });

module.exports = { app };
