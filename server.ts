import 'dotenv/config';
import express from 'express';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import {
  enforceApiGuard,
  handleExtractPdfRules,
  handleRemediateClaim,
} from './lib/api';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '25mb' }));

  // Same-origin gate + per-IP rate limit for the Gemini proxy endpoints
  // (shared implementation lives in lib/api.ts and is also used by the
  // Vercel serverless functions in api/).
  app.use('/api', (req, res, next) => {
    if (enforceApiGuard(req, res)) return;
    next();
  });

  // Endpoint 1: Extract NHIS Vetting Instructions from uploaded PDF / XML files
  app.post('/api/extract-pdf-rules', handleExtractPdfRules);

  // Endpoint 2: HIPAA De-Identified Clinical & Billing Remediation Guidance
  app.post('/api/remediate-claim', handleRemediateClaim);

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*all', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Bind to all interfaces by default so the app is reachable across the local
  // network (clinic/hospital LAN). Set HOST=127.0.0.1 in .env to restrict
  // access to this machine only.
  const bindHost = process.env.HOST || '0.0.0.0';
  app.listen(PORT, bindHost, () => {
    console.log(`Server running on http://localhost:${PORT} (bind: ${bindHost})`);
    // Print LAN URLs so other devices on the network know where to connect
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const net of nets[name] || []) {
        if (net.family === 'IPv4' && !net.internal) {
          console.log(`  LAN: http://${net.address}:${PORT}  (${name})`);
        }
      }
    }
  });
}

startServer();
