require('dotenv').config();

const express      = require('express');
const cors         = require('cors');
const helmet       = require('helmet');
const morgan       = require('morgan');
const rateLimit    = require('express-rate-limit');

const connectDB      = require('./db');
const errorHandler   = require('./middleware/errorHandler');
const fcm            = require('./services/fcm');
const { startOperationsWorker } = require('./services/operationsWorker');

// ── Routes ────────────────────────────────────────────────────────────────────
const authRoutes          = require('./routes/auth');
const passwordResetRoutes = require('./routes/passwordReset');
const userRoutes          = require('./routes/users');
const shiftRoutes         = require('./routes/shifts');
const checkCallRoutes     = require('./routes/checkCalls');
const patrolRoutes        = require('./routes/patrols');
const rosterRoutes        = require('./routes/rosters');
const alertRoutes         = require('./routes/alerts');
const reportRoutes        = require('./routes/reports');
const sosRoutes           = require('./routes/sos');
const manualLogRoutes     = require('./routes/manualLog');
const auditLogRoutes      = require('./routes/auditLog');
const mediaRoutes         = require('./routes/media');

// ── Init ──────────────────────────────────────────────────────────────────────
const app  = express();
const PORT = process.env.PORT || 5000;

if (process.env.NODE_ENV === 'production') {
  for (const name of ['JWT_SECRET', 'JWT_REFRESH_SECRET']) {
    if (!process.env[name] || process.env[name].length < 32 || process.env[name].startsWith('REPLACE_')) {
      throw new Error(`${name} must be a unique secret of at least 32 characters in production.`);
    }
  }
}

// ── Global middleware ─────────────────────────────────────────────────────────
// Trust Render's proxy so rate limiting and IP detection work correctly
app.set('trust proxy', 1);
app.use(helmet());
const allowedOrigins = (process.env.CORS_ORIGINS || '*').split(',').map(value => value.trim());
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin is not allowed by CORS'));
  },
  credentials: true,
}));
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// ── Rate limiting ─────────────────────────────────────────────────────────────
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 minutes
  max:      1000,
  standardHeaders: true,
  legacyHeaders:   false,
  message: { error: 'Too many requests, please slow down' },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max:      20,
  message: { error: 'Too many login attempts' },
});

app.use('/api', globalLimiter);
app.use('/api/media', mediaRoutes);
app.use('/api/auth/login',        authLimiter);
app.use('/api/auth/register-org', authLimiter);

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  const mongoose = require('mongoose');
  const ready = mongoose.connection.readyState === 1;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ok' : 'unavailable',
    database: ready ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString(),
    version: '1.0.2-locked',
  });
});

// ── API routes ────────────────────────────────────────────────────────────────
app.use('/api/auth',         authRoutes);
app.use('/api/auth',         passwordResetRoutes);
app.use('/api',              userRoutes);
app.use('/api/shifts',       shiftRoutes);
app.use('/api/check-calls',  checkCallRoutes);
app.use('/api/patrols',      patrolRoutes);
app.use('/api/rosters',      rosterRoutes);
app.use('/api/alerts',       alertRoutes);
app.use('/api/reports',      reportRoutes);
app.use('/api/sos',          sosRoutes);
app.use('/api/manual-log',   manualLogRoutes);
app.use('/api/audit-logs',   auditLogRoutes);

// ── Static Web Portal (Admin / Manager) ──────────────────────────────────────
const path = require('path');
const fs = require('fs');
const adminDistPath = path.resolve(__dirname, '../../admin-portal/dist');
if (fs.existsSync(adminDistPath)) {
  app.use(express.static(adminDistPath));
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/health') return next();
    res.sendFile(path.join(adminDistPath, 'index.html'));
  });
}

// ── 404 ───────────────────────────────────────────────────────────────────────
app.use((req, res) =>
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` })
);

// ── Global error handler (must be last) ──────────────────────────────────────
app.use(errorHandler);

// ── Start only after MongoDB is ready ─────────────────────────────────────────
async function start() {
  await connectDB();
  fcm.init();
  startOperationsWorker();

  // ── Keep-alive: ping /health every 4 minutes to prevent Render free-tier sleep ──
  const http = require('http');
  const https = require('https');
  const SELF_URL = process.env.RENDER_EXTERNAL_URL || 'https://observant-api-zl49.onrender.com';
  setInterval(() => {
    const lib = SELF_URL.startsWith('https') ? https : http;
    lib.get(`${SELF_URL}/health`, res => {
      console.log(`[Keep-alive] ping → ${res.statusCode}`);
    }).on('error', err => {
      console.warn('[Keep-alive] ping failed:', err.message);
    });
  }, 4 * 60 * 1000); // every 5 minutes (Render sleeps after 15 min inactivity)
  const server = app.listen(PORT, () =>
    console.log(`[Server] Observant API running on port ${PORT} [${process.env.NODE_ENV || 'development'}]`)
  );
  const shutdown = signal => {
    console.log(`[Server] ${signal} received; closing connections.`);
    server.close(async () => {
      await require('mongoose').disconnect();
      process.exit(0);
    });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  start().catch(error => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = app;
