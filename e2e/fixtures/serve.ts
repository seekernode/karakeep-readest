// Static server for the synthetic article Karakeep crawls during `just e2e`.
const dir = `${import.meta.dir}/site`;

Bun.serve({
  hostname: "0.0.0.0",
  port: 80,
  async fetch(req) {
    const path = new URL(req.url).pathname.replace(/\/+$/, "") || "/index.html";
    const file = Bun.file(`${dir}${path.includes("..") ? "/missing" : path}`);
    return (await file.exists())
      ? new Response(file)
      : new Response("not found\n", { status: 404 });
  },
});
