import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

// GitHub 프로필 리드미 폭(846px)에서 라이트와 다크를 나란히 보여 준다.
const root = new URL("../", import.meta.url);
const port = Number(process.env.PORT ?? 4321);

createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  try {
    if (/^\/profile\/cards\/[\w-]+\.svg$/.test(pathname)) {
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
      return res.end(await readFile(new URL(`.${pathname}`, root)));
    }
    if (pathname !== "/") throw new Error("not found");
    const readme = await readFile(new URL("README.md", root), "utf8");
    const side = mode => {
      const html = readme.replace(/<source[^>]*>/g, "").replace(/-dark\.svg/g, `-${mode}.svg`);
      return `<section class="${mode}"><article>${html}</article></section>`;
    };
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html lang="ko"><meta charset="utf-8"><title>프로필 카드 미리보기</title><style>
body{margin:0;display:flex;flex-wrap:wrap;font:16px/1.5 -apple-system,sans-serif}section{flex:1 0 894px;padding:24px 0}
article{width:846px;margin:auto}p{margin:0 0 16px}img{max-width:100%;vertical-align:middle}.light{background:#fff}.dark{background:#0d1117}
</style>${side("dark")}${side("light")}</html>`);
  } catch {
    res.writeHead(404).end("not found");
  }
}).listen(port, "127.0.0.1", () => console.log(`http://localhost:${port}`));
