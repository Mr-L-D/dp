import { createApp } from './server.ts';

const port = Number.parseInt(process.env.PORT ?? '80', 10);
const { server, manager } = createApp({
  ...(process.env.AUTO_START_DELAY_MS === undefined
    ? {}
    : { autoStartDelayMs: Number.parseInt(process.env.AUTO_START_DELAY_MS, 10) }),
  ...(process.env.LONG_POLL_MS === undefined
    ? {}
    : { longPollMs: Number.parseInt(process.env.LONG_POLL_MS, 10) }),
});

server.listen(port, '0.0.0.0', () => {
  console.log(`[dp] listening on :${port}`);
});

function shutdown(signal: string): void {
  console.log(`[dp] ${signal} received, shutting down`);
  manager.dispose();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
