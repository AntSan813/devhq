/**
 * A stand-in service for tests: `bun tests/port-server.ts <port>` serves
 * http://127.0.0.1:<port>/ and answers with what it was started with, so a
 * test can see which workspace's process holds a port and what env it got.
 * `/status/<code>` answers with that status, for a health check that fails.
 */
const port = Number(process.argv[2]);
Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch: (req) => {
    const status = /^\/status\/(\d{3})$/.exec(new URL(req.url).pathname);
    if (status) return new Response(`status ${status[1]}\n`, { status: Number(status[1]) });
    return Response.json({
      port,
      pid: process.pid,
      workspace: process.env.DEVHQ_WORKSPACE ?? null,
      PORT: process.env.PORT ?? null,
      greeting: process.env.GREETING ?? null,
    });
  },
});
console.log(`port-server listening on ${port}`);
