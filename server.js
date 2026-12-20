// nfse-relay: envia a DPS assinada para a Sefin Nacional com o certificado A1 de cada emissor (mTLS).
// Existe porque a Sefin pede o certificado por renegociação TLS 1.2, que a Edge Function
// (Deno/rustls) não suporta, e o n8n Cloud só aceita um certificado fixo por credencial.
// Quem chama é a Edge Function emitir-nfse. Não guarda nada: certificado só na memória da requisição.
//
// POST /enviar  (header x-relay-token: <RELAY_TOKEN>)
//   { "url": "https://sefin...", "corpo": { ... }, "cert_pem": "...", "key_pem": "..." }
//   -> { "status": 201, "body": {...} }   ou   { "erro": "..." } (status 502)
// POST /danfse (header x-relay-token) corpo = XML da NFS-e -> PDF do DANFSe no modelo oficial (NT 008),
//   gerado pelo serviço da Receita (calculadora-rtc-gerador-danfse, MIT) que roda junto, na porta 8081.
// GET /  -> "ok"
import http from "node:http";
import { spawn } from "node:child_process";
import https from "node:https";
import crypto from "node:crypto";

const TOKEN = process.env.RELAY_TOKEN ?? "";
const PORT = Number(process.env.PORT ?? 8080);
const HOSTS = new Set([
  "sefin.nfse.gov.br",
  "sefin.producaorestrita.nfse.gov.br",
  "adn.nfse.gov.br",
  "adn.producaorestrita.nfse.gov.br",
  ...(process.env.RELAY_HOSTS_EXTRA ?? "").split(",").filter(Boolean), // só para teste local
]);
const MAX_CORPO = 2 * 1024 * 1024;
const DANFSE_BIN = process.env.DANFSE_BIN ?? "/app/danfse-service";
const DANFSE_PORTA = 8081;

// Sobe o gerador de DANFSe da Receita e reinicia se cair.
function subirDanfse() {
  const p = spawn(DANFSE_BIN, [], { env: { ...process.env, SERVER_PORT: String(DANFSE_PORTA), LOG_LEVEL: "warn", OTEL_SDK_DISABLED: "true" }, stdio: ["ignore", "inherit", "inherit"] });
  p.on("exit", (c) => { console.error("danfse saiu", c); setTimeout(subirDanfse, 1000); });
  p.on("error", (e) => console.error("danfse erro", String(e)));
}
subirDanfse();

function gerarDanfse(xml) {
  return new Promise((ok, falha) => {
    const req = http.request({ host: "127.0.0.1", port: DANFSE_PORTA, path: "/api/danfse", method: "POST",
      headers: { "content-type": "application/xml", "content-length": Buffer.byteLength(xml) }, timeout: 30_000 }, (r) => {
      const partes = [];
      r.on("data", (c) => partes.push(c));
      r.on("end", () => ok({ status: r.statusCode, corpo: Buffer.concat(partes) }));
    });
    req.on("timeout", () => req.destroy(new Error("tempo esgotado no gerador de DANFSe")));
    req.on("error", falha);
    req.end(xml);
  });
}

const tokenOk = (t) => {
  if (!TOKEN || typeof t !== "string") return false;
  const a = Buffer.from(t), b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const responder = (res, status, obj) => {
  const s = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
};

function lerCorpo(req) {
  return new Promise((ok, falha) => {
    let tam = 0;
    const partes = [];
    req.on("data", (c) => {
      tam += c.length;
      if (tam > MAX_CORPO) { falha(new Error("corpo grande demais")); req.destroy(); }
      else partes.push(c);
    });
    req.on("end", () => ok(Buffer.concat(partes).toString("utf8")));
    req.on("error", falha);
  });
}

function enviar({ url, corpo, cert_pem, key_pem, metodo }) {
  return new Promise((ok, falha) => {
    const u = new URL(url);
    const dados = corpo == null ? null : JSON.stringify(corpo);
    const req = https.request({
      method: metodo ?? "POST",
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      cert: cert_pem,
      key: key_pem,
      maxVersion: "TLSv1.2", // a Sefin pede o certificado por renegociação (só existe no TLS 1.2)
      // Sem ticket: senão a renegociação retoma a sessão e o certificado não é enviado.
      secureOptions: crypto.constants.SSL_OP_NO_TICKET,
      agent: false,
      headers: {
        accept: "application/json",
        ...(dados ? { "content-type": "application/json", "content-length": Buffer.byteLength(dados) } : {}),
      },
      timeout: 50_000,
    }, (r) => {
      const partes = [];
      r.on("data", (c) => partes.push(c));
      r.on("end", () => {
        const txt = Buffer.concat(partes).toString("utf8");
        let body = txt;
        try { body = JSON.parse(txt); } catch { /* fica texto */ }
        ok({ status: r.statusCode, body });
      });
    });
    req.on("timeout", () => req.destroy(new Error("tempo esgotado falando com a Sefin")));
    req.on("error", falha);
    if (dados) req.write(dados);
    req.end();
  });
}

http.createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/") return responder(res, 200, { ok: true });
    if (req.method !== "POST" || (req.url !== "/enviar" && req.url !== "/danfse")) return responder(res, 404, { erro: "não encontrado" });
    if (!tokenOk(req.headers["x-relay-token"])) return responder(res, 401, { erro: "não autorizado" });
    if (req.url === "/danfse") {
      let xml;
      try { xml = await lerCorpo(req); } catch { return responder(res, 413, { erro: "XML grande demais" }); }
      if (!xml.includes("<NFSe")) return responder(res, 400, { erro: "XML da NFS-e não informado" });
      let tentativa = 0;
      for (;;) {
        try {
          const r = await gerarDanfse(xml);
          if (r.status !== 200) return responder(res, 422, { erro: r.corpo.toString("utf8").slice(0, 300) });
          res.writeHead(200, { "content-type": "application/pdf", "content-length": r.corpo.length });
          return res.end(r.corpo);
        } catch (e) {
          // logo após o início o gerador pode ainda não estar ouvindo
          if (++tentativa >= 5) return responder(res, 502, { erro: String(e?.message ?? e).slice(0, 300) });
          await new Promise((ok) => setTimeout(ok, 400));
        }
      }
    }
    let b;
    try { b = JSON.parse(await lerCorpo(req)); } catch { return responder(res, 400, { erro: "JSON inválido" }); }
    let host;
    try { host = new URL(b.url).hostname; } catch { return responder(res, 400, { erro: "url inválida" }); }
    if (!HOSTS.has(host) || !String(b.url).startsWith("https://")) return responder(res, 400, { erro: "destino não permitido" });
    if (!b.cert_pem || !b.key_pem) return responder(res, 400, { erro: "falta o certificado" });
    try {
      responder(res, 200, await enviar(b));
    } catch (e) {
      responder(res, 502, { erro: String(e?.message ?? e).slice(0, 300) });
    }
  } catch (e) {
    responder(res, 500, { erro: "erro interno" });
  }
}).listen(PORT, () => console.log(`nfse-relay na porta ${PORT}`));
