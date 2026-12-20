/**
 * 极简静态服务器（Node 内置，无第三方依赖）。
 * 托管 webapp/ 目录，并把 /api/*、/health 转发到本机 8787 视频服务。
 *   node webapp/serve.mjs            # 默认 8080
 *   PORT=8081 node webapp/serve.mjs  # 指定端口
 * 单端口访问：http://<本机IP>:8080（手机与电脑同一 Wi-Fi 即可）
 */
import http from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const API_TARGET = { hostname: "127.0.0.1", port: 8787 };

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

const server = http.createServer(async (req, res) => {
  try {
    let urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    // 单端口体验：/api/* 与 /health 转发给本机 8787 视频服务。
    // 这样手机、公网隧道只需访问 8080 一个端口，视频拆解也能真实跑通。
    if (urlPath === "/health" || urlPath.startsWith("/api/")) {
      const proxyReq = http.request(
        {
          ...API_TARGET,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, host: "127.0.0.1:8787" },
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
          proxyRes.pipe(res);
        },
      );
      proxyReq.on("error", () => {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, code: "E-VID-007", message: "视频分析暂时不可用，请稍后重试" }));
      });
      req.pipe(proxyReq);
      return;
    }
    if (urlPath === "/" || urlPath === "") urlPath = "/index.html";
    const safe = normalize(urlPath).replace(/^(\.\.[/\\])+/, "");
    const filePath = join(ROOT, safe);
    if (!filePath.startsWith(ROOT)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("403 Forbidden");
      return;
    }
    const data = await readFile(filePath);
    res.writeHead(200, {
      "Content-Type": MIME[extname(filePath).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404 Not Found: " + (req.url || ""));
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("[webapp] serving " + ROOT);
  console.log("[webapp] listening on http://0.0.0.0:" + PORT);
});