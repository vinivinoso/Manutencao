const http = require("http");
const fs = require("fs");
const crypto = require("crypto");
const { Pool } = require("pg");
const webpush = require("web-push");

const { DATABASE_URL, PORT = 3000 } = process.env;
const ANTECEDENCIA_DIAS = 1; // avisa 1 dia antes, no dia, e diariamente depois de vencida
const HORA_AVISO = 8;        // horário de Brasília do aviso diário

const pool = new Pool({ connectionString: DATABASE_URL });
const arq = n => fs.readFileSync(__dirname + "/public/" + n);
const pagina = arq("index.html");
const ESTATICOS = {
  "/manifest.webmanifest": ["application/manifest+json", arq("manifest.webmanifest")],
  "/sw.js": ["text/javascript", arq("sw.js")],
  "/icon-192.png": ["image/png", arq("icon-192.png")],
  "/icon-512.png": ["image/png", arq("icon-512.png")],
  "/apple-touch-icon.png": ["image/png", arq("apple-touch-icon.png")],
};
const SEMENTE = {
  VersaSTUDIO: ["BF-16", "BD-8", "BN2-30", "BY-20"],
  DGXPRESS: ["UG-641", "UG-642", "ER-641", "ER-642"],
  VersaOBJECT: ["MO-180", "MO-240", "COI-640", "EU2-1000MF"],
  TRUEVIS: ["VG3-540", "SG3-540", "VG4-640", "AP-640", "LG-300"],
  "NO BRAND": ["TY-300"],
  DIMENSE: ["DA-640"],
};
const PUSH_OK = /^(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;

let pronto;
const preparar = () => pronto ||= (async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS registros (id text PRIMARY KEY, dados jsonb NOT NULL, criado timestamptz DEFAULT now());
    CREATE TABLE IF NOT EXISTS fotos (id text PRIMARY KEY, imagem bytea NOT NULL);
    CREATE TABLE IF NOT EXISTS linhas (nome text PRIMARY KEY, ordem serial);
    CREATE TABLE IF NOT EXISTS maquinas (nome text PRIMARY KEY, linha text NOT NULL REFERENCES linhas(nome), ordem serial);
    CREATE TABLE IF NOT EXISTS assinaturas (endpoint text PRIMARY KEY, sub jsonb NOT NULL);
    CREATE TABLE IF NOT EXISTS envios (dia date PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS config (chave text PRIMARY KEY, valor text NOT NULL);
  `);
  if (!(await pool.query("SELECT 1 FROM linhas LIMIT 1")).rowCount)
    for (const [l, ms] of Object.entries(SEMENTE)) {
      await pool.query("INSERT INTO linhas (nome) VALUES ($1) ON CONFLICT DO NOTHING", [l]);
      for (const m of ms) await pool.query("INSERT INTO maquinas (nome, linha) VALUES ($1, $2) ON CONFLICT DO NOTHING", [m, l]);
    }
  let r = await pool.query("SELECT valor FROM config WHERE chave = 'vapid'");
  if (!r.rowCount) {
    await pool.query("INSERT INTO config VALUES ('vapid', $1) ON CONFLICT DO NOTHING", [JSON.stringify(webpush.generateVAPIDKeys())]);
    r = await pool.query("SELECT valor FROM config WHERE chave = 'vapid'");
  }
  const k = JSON.parse(r.rows[0].valor);
  webpush.setVapidDetails("mailto:admin@example.com", k.publicKey, k.privateKey);
  return k.publicKey;
})().catch(e => { pronto = null; throw e; });

async function corpo(req, max) {
  const partes = []; let n = 0;
  for await (const p of req) { n += p.length; if (n > max) throw new Error("grande"); partes.push(p); }
  return Buffer.concat(partes);
}

const hojeSP = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
const horaSP = () => Number(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", hourCycle: "h23" }));
const br = s => s.split("-").reverse().join("/");

const plural = n => `${n} dia${n === 1 ? "" : "s"}`;
async function vencimentos() {
  const r = await pool.query(`
    SELECT DISTINCT ON (dados->>'maq', dados->>'tipo')
      dados->>'maq' AS maq, dados->>'tipo' AS tipo, dados->>'prox' AS prox, dados->>'data' AS data
    FROM registros
    WHERE dados->>'maq' IN (SELECT nome FROM maquinas)
    ORDER BY dados->>'maq', dados->>'tipo', dados->>'data' DESC, criado DESC`);
  const h = Date.parse(hojeSP());
  return r.rows
    .filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.prox || ""))
    .map(x => {
      const dias = Math.round((Date.parse(x.prox) - h) / 864e5);
      const sem = /^\d{4}-\d{2}-\d{2}$/.test(x.data || "") ? Math.round((h - Date.parse(x.data)) / 864e5) : -dias;
      const msg = dias === 1 ? `Atenção! ${x.tipo} de ${x.maq} vence amanhã`
        : dias === 0 ? `Atenção! ${x.tipo} de ${x.maq} vence hoje`
        : `${x.maq} está há ${plural(Math.max(sem, -dias))} sem ${x.tipo.toLowerCase()} (venceu há ${plural(-dias)})`;
      return { maq: x.maq, tipo: x.tipo, dias, sem, msg };
    })
    .filter(x => x.dias <= ANTECEDENCIA_DIAS)
    .sort((a, b) => a.dias - b.dias);
}

async function enviarPush(msg, endpoint) {
  const r = endpoint
    ? await pool.query("SELECT endpoint, sub FROM assinaturas WHERE endpoint = $1", [endpoint])
    : await pool.query("SELECT endpoint, sub FROM assinaturas");
  await Promise.all(r.rows.map(a =>
    webpush.sendNotification(a.sub, JSON.stringify(msg)).catch(e => {
      if (e.statusCode === 404 || e.statusCode === 410) return pool.query("DELETE FROM assinaturas WHERE endpoint = $1", [a.endpoint]);
      console.error("push", e.statusCode);
    })));
}

async function avisoDiario() {
  await preparar();
  if (horaSP() < HORA_AVISO) return;
  const v = await vencimentos();
  if (!v.length) return;
  const novo = await pool.query("INSERT INTO envios (dia) VALUES ($1) ON CONFLICT DO NOTHING RETURNING 1", [hojeSP()]);
  if (!novo.rowCount) return;
  const linhas = v.slice(0, 4).map(x => x.msg);
  if (v.length > 4) linhas.push(`+ ${v.length - 4} outras`);
  await enviarPush({ titulo: v.length === 1 ? "Atenção!" : `Atenção! ${v.length} manutenções`, texto: linhas.join("\n"), tag: "diario" });
}
setInterval(() => avisoDiario().catch(e => console.error(e.message)), 15 * 60 * 1000);
setTimeout(() => avisoDiario().catch(e => console.error(e.message)), 20000);

http.createServer(async (req, res) => {
  const enviar = (status, dado = "", tipo = "application/json") => {
    res.writeHead(status, { "Content-Type": tipo, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
    res.end(dado);
  };
  try {
    const url = req.url.split("?")[0], get = req.method === "GET", post = req.method === "POST";
    if (get && url === "/") return enviar(200, pagina, "text/html; charset=utf-8");
    if (get && ESTATICOS[url]) return enviar(200, ESTATICOS[url][1], ESTATICOS[url][0]);
    if (!get && req.headers["x-app"] !== "1") return enviar(403);
    const chave = await preparar();
    const json = async () => JSON.parse(await corpo(req, 20000));
    const nome = v => typeof v === "string" && v.trim() && v.trim().length <= 60 ? v.trim() : null;

    if (get && url === "/api/config") {
      const r = await pool.query("SELECT l.nome AS linha, m.nome AS maq FROM linhas l LEFT JOIN maquinas m ON m.linha = l.nome ORDER BY l.ordem, m.ordem");
      const c = {};
      for (const x of r.rows) { (c[x.linha] ||= []); if (x.maq) c[x.linha].push(x.maq); }
      return enviar(200, JSON.stringify(c));
    }
    if (post && url === "/api/linhas") {
      const n = nome((await json()).nome);
      if (!n) return enviar(400);
      await pool.query("INSERT INTO linhas (nome) VALUES ($1) ON CONFLICT DO NOTHING", [n]);
      return enviar(200, "{}");
    }
    if (post && url === "/api/maquinas") {
      const d = await json(), n = nome(d.nome), l = nome(d.linha);
      if (!n || !l) return enviar(400);
      const r = await pool.query("INSERT INTO maquinas (nome, linha) SELECT $1, nome FROM linhas WHERE nome = $2 ON CONFLICT DO NOTHING", [n, l]);
      return enviar(r.rowCount || (await pool.query("SELECT 1 FROM maquinas WHERE nome = $1", [n])).rowCount ? 200 : 400, "{}");
    }
    if (get && url === "/api/proximas") return enviar(200, JSON.stringify(await vencimentos()));

    if (get && url === "/api/push/chave") return enviar(200, JSON.stringify({ chave }));
    if (post && url === "/api/push/inscrever") {
      const s = await json();
      let ok = false;
      try { const u = new URL(s.endpoint); ok = u.protocol === "https:" && PUSH_OK.test(u.hostname) && !!s.keys?.p256dh && !!s.keys?.auth; } catch {}
      if (!ok) return enviar(400);
      await pool.query("INSERT INTO assinaturas (endpoint, sub) VALUES ($1, $2) ON CONFLICT (endpoint) DO UPDATE SET sub = $2", [s.endpoint, s]);
      await enviarPush({ titulo: "Avisos ativados", texto: "Você vai receber lembretes das próximas limpezas e manutenções.", tag: "teste" }, s.endpoint);
      return enviar(200, "{}");
    }
    if (post && url === "/api/push/desinscrever") {
      await pool.query("DELETE FROM assinaturas WHERE endpoint = $1", [String((await json()).endpoint)]);
      return enviar(200, "{}");
    }

    if (req.method === "DELETE" && url.startsWith("/api/maquinas/")) {
      const n = nome(decodeURIComponent(url.slice(14)));
      if (!n) return enviar(400);
      await pool.query("DELETE FROM maquinas WHERE nome = $1", [n]);
      return enviar(200, "{}");
    }
    const id = url.split("/")[3];
    if (url.startsWith("/api/registros/") && /^[A-Za-z0-9_-]{1,64}$/.test(id || "")) {
      if (req.method === "PUT") {
        const dados = await json();
        const dataOk = d => d === undefined || d === "" || /^\d{4}-\d{2}-\d{2}$/.test(d);
        if (!dataOk(dados.prox) || !dataOk(dados.data)) return enviar(400);
        if (dados.prox && Date.parse(dados.prox) < Date.parse(hojeSP()) - 864e5) return enviar(400);
        await pool.query("INSERT INTO registros (id, dados) VALUES ($1, $2)", [id, dados]);
        return enviar(200, "{}");
      }
      if (req.method === "DELETE") {
        const r = await pool.query("DELETE FROM registros WHERE id = $1 RETURNING dados->>'img' AS img, dados->>'img2' AS img2", [id]);
        const fs_ = [r.rows[0]?.img, r.rows[0]?.img2].filter(Boolean);
        if (fs_.length) await pool.query("DELETE FROM fotos WHERE id = ANY($1)", [fs_]);
        return enviar(200, "{}");
      }
    }
    if (get && url === "/api/registros")
      return enviar(200, JSON.stringify((await pool.query("SELECT id, dados FROM registros ORDER BY criado DESC")).rows));
    if (post && url === "/api/fotos") {
      const img = await corpo(req, 5e6);
      if (img[0] !== 0xff || img[1] !== 0xd8) return enviar(400);
      const novo = crypto.randomUUID();
      await pool.query("INSERT INTO fotos VALUES ($1, $2)", [novo, img]);
      return enviar(200, JSON.stringify({ id: novo }));
    }
    if (get && url.startsWith("/_blob/")) {
      const r = await pool.query("SELECT imagem FROM fotos WHERE id = $1", [url.split("/")[2]]);
      return r.rows[0] ? enviar(200, r.rows[0].imagem, "image/jpeg") : enviar(404);
    }
    enviar(404);
  } catch (e) {
    console.error(e.message);
    if (!res.headersSent) enviar(500);
  }
}).listen(PORT, "0.0.0.0");
