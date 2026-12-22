const VERSION = "2.3.1";
const CDN = `https://cdn.jsdelivr.net/npm/@wllama/wllama@${VERSION}/esm/`;
const CTX = 1024;
const SOFT_MS = 13000;   // a partir de aquí termina en el próximo punto
const HARD_MS = 19000;   // aquí se detiene sí o sí

const chatml = {
  turn: (role, text) => `<|im_start|>${role}\n${text}<|im_end|>\n`,
  start: "", open: "<|im_start|>assistant\n"
};
const llama3 = {
  turn: (role, text) => `<|start_header_id|>${role}<|end_header_id|>\n\n${text}<|eot_id|>`,
  start: "<|begin_of_text|>", open: "<|start_header_id|>assistant<|end_header_id|>\n\n"
};

const MODELS = {
  aion: {
    name: "Soso-AI Aion", key: "model", format: chatml,
    desc: "Aion v1.0.0 · 0.5 mil millones de parámetros · unos 400 MB. El más rápido.",
    url: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen2.5-0.5b-instruct-q4_k_m.gguf"
  },
  aion2: {
    name: "Soso-AI Aion²", key: "model2", format: llama3,
    desc: "Aion² v1.0.0 · 1 mil millones de parámetros · unos 800 MB. Responde mejor, pero es más lento.",
    url: "https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF/resolve/main/Llama-3.2-1B-Instruct-Q4_K_M.gguf"
  }
};

const $ = id => document.getElementById(id);
const chat = $("chat"), input = $("input");
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
};

let modelId = MODELS[store.get("aion-model", "aion")] ? store.get("aion-model", "aion") : "aion";
let engine = null, ready = false, loading = false, generating = false;
let stopRequested = false, control = null, downloader = null, threads = 1, database = null;
let history = store.get("aion-chat-stable-v2", []).filter(m => m && typeof m.content === "string").slice(-40);
const logs = [];

function log(text) {
  logs.push(new Date().toLocaleTimeString() + " · " + text);
  if (logs.length > 60) logs.shift();
  $("diag").textContent = logs.join("\n");
  console.log("[AION]", text);
}
const msg = e => e?.message || String(e);

/* ---------- almacenamiento ---------- */
function db() {
  return database ||= new Promise((ok, no) => {
    const r = indexedDB.open("AionOfflineStableV2", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("files");
    r.onsuccess = () => ok(r.result);
    r.onerror = () => { database = null; no(r.error); };
  });
}
async function idb(mode, run) {
  const d = await db();
  return new Promise((ok, no) => {
    const t = d.transaction("files", mode);
    const r = run(t.objectStore("files"));
    t.oncomplete = () => ok(r.result);
    t.onabort = () => no(t.error);
  });
}
const dbGet = k => idb("readonly", s => s.get(k));
const dbPut = (k, v) => idb("readwrite", s => s.put(v, k));
const dbDel = k => idb("readwrite", s => s.delete(k));

/* ---------- interfaz ---------- */
function status(text, type = "") { $("status").textContent = text; $("dot").className = type; }
function progress(pct, text) {
  $("progressBox").classList.remove("hidden");
  $("progress").style.width = pct + "%";
  $("progressText").textContent = text;
}
function controls() {
  const busy = loading || generating;
  ["start", "importModel", "modelSelect", "newChat", "clearChat", "unload", "deleteModel"].forEach(i => $(i).disabled = busy);
  $("send").disabled = loading;
  $("send").textContent = generating ? "■" : "↑";
}
function scrollDown() { chat.scrollTop = chat.scrollHeight; }
function renderText(el, text) {
  el.replaceChildren();
  text.split("```").forEach((part, i) => {
    if (i % 2) { const p = document.createElement("pre"); p.textContent = part.replace(/^\w+\n/, ""); el.append(p); return; }
    part.split(/(\*\*[^*]+\*\*)/).forEach(x => {
      if (x.startsWith("**") && x.endsWith("**")) { const b = document.createElement("strong"); b.textContent = x.slice(2, -2); el.append(b); }
      else el.append(x);
    });
  });
}
function addMessage(role, text, who) {
  $("welcome").classList.add("hidden");
  $("suggestions").classList.add("hidden");
  const box = document.createElement("article"); box.className = "message " + role;
  const author = document.createElement("div"); author.className = "author";
  author.textContent = role === "user" ? "Tú" : who || "Soso-AI Aion";
  const body = document.createElement("div"); body.className = "content";
  renderText(body, text);
  box.append(author, body);
  if (role === "assistant") {
    const copy = document.createElement("button"); copy.className = "copy"; copy.textContent = "Copiar";
    copy.onclick = () => navigator.clipboard.writeText(body.innerText).then(() => copy.textContent = "Copiado ✓").catch(() => {});
    box.append(copy);
  }
  $("messages").append(box);
  scrollDown();
  return body;
}
async function showModel() {
  const m = MODELS[modelId];
  $("modelSelect").value = modelId;
  $("name").textContent = m.name;
  $("modelDesc").textContent = m.desc;
  const saved = await dbGet(m.key).catch(() => null);
  $("start").textContent = saved ? "Iniciar " + m.name : "Descargar e iniciar " + m.name;
}

/* ---------- carga ---------- */
async function download(url) {
  downloader = new AbortController();
  $("cancel").classList.remove("hidden");
  const res = await fetch(url, { signal: downloader.signal, credentials: "omit" });
  if (!res.ok) throw new Error("Descarga del modelo: HTTP " + res.status);
  const total = Number(res.headers.get("content-length")) || 0;
  let got = 0, last = 0;
  const counted = res.body.pipeThrough(new TransformStream({
    transform(chunk, out) {
      got += chunk.byteLength;
      if (Date.now() - last > 300) {
        last = Date.now();
        progress(total ? got / total * 90 : 30, `Descargando ${(got / 1048576).toFixed(0)}${total ? " / " + (total / 1048576).toFixed(0) : ""} MB`);
      }
      out.enqueue(chunk);
    }
  }));
  return new Response(counted).blob();
}
async function checkGGUF(file) {
  if (file.size < 1048576 || await file.slice(0, 4).text() !== "GGUF") throw new Error("El archivo no es un modelo GGUF completo.");
}
async function release() {
  ready = false;
  const old = engine; engine = null;
  if (old) await old.exit().catch(e => log("Liberación: " + msg(e)));
}
function threadCount() {
  if (!self.crossOriginIsolated || store.get("aion-single", false)) return 1;
  return Math.max(2, Math.min(4, Math.floor((navigator.hardwareConcurrency || 4) / 2)));
}
async function startAI() {
  if (ready || loading || generating) return;
  loading = true; controls();
  $("error").classList.add("hidden");
  const m = MODELS[modelId];
  try {
    status("Preparando…", "busy");
    navigator.storage?.persist?.().catch(() => {});
    let file = await dbGet(m.key).catch(() => null);
    if (file) await checkGGUF(file).catch(() => file = null);
    if (!file) {
      file = await download(m.url);
      await checkGGUF(file);
      await dbPut(m.key, file).catch(e => log("No se pudo guardar el modelo: " + msg(e)));
    }
    $("cancel").classList.add("hidden");
    progress(93, "Cargando en memoria…");
    const { Wllama } = await import(CDN + "index.js");
    for (const n of [...new Set([threadCount(), 1])]) {
      try {
        const paths = { "single-thread/wllama.wasm": CDN + "single-thread/wllama.wasm" };
        if (n > 1) paths["multi-thread/wllama.wasm"] = CDN + "multi-thread/wllama.wasm";
        engine = new Wllama(paths);
        await engine.loadModel([file], { n_ctx: CTX, n_threads: n, n_batch: CTX, n_ubatch: 256 });
        threads = n;
        break;
      } catch (e) {
        await release();
        if (n === 1) throw e;
        log("Varios núcleos falló, se usa uno: " + msg(e));
        store.set("aion-single", true);
      }
    }
    progress(97, "Calentando motor…");
    // Deja procesadas las instrucciones para que la primera respuesta sea rápida
    await engine.createCompletion(m.format.start + m.format.turn("system", system()), {
      nPredict: 1, useCache: useCache()
    });
    ready = true;
    $("installer").classList.add("hidden");
    $("progressBox").classList.add("hidden");
    status(`${m.name} listo · ${threads} núcleo${threads > 1 ? "s" : ""}`, "ready");
    log(`${m.name} listo · v6 · hilos ${threads}`);
  } catch (e) {
    await release();
    if (e.name === "AbortError") status("Descarga cancelada");
    else {
      status("Error al iniciar", "error");
      $("error").textContent = msg(e);
      $("error").classList.remove("hidden");
      log(msg(e));
    }
  } finally {
    loading = false; downloader = null;
    $("cancel").classList.add("hidden");
    controls();
  }
}

/* ---------- respuesta ---------- */
function system() {
  return "Eres " + MODELS[modelId].name + ", un asistente amable en español. Responde correcto, directo y con frases completas. Si no sabes algo, dilo. Puedes charlar y hacer preguntas.";
}
const useCache = () => !store.get("aion-nocache", false);

// Decide cuánto puede escribir según lo que se pide
function plan(text) {
  const t = text.toLowerCase().trim();
  if (/^(hola|buenas|buenos d[ií]as|buenas (tardes|noches)|gracias|ok|vale|chao|adi[oó]s|qu[eé] tal)\b/.test(t) && t.length < 30)
    return { max: 48, hint: "Responde en una frase." };
  if (/(c[oó]digo|programa|html|javascript|python|funci[oó]n)/.test(t))
    return { max: 320, hint: "Da un ejemplo muy corto y completo." };
  if (/(historia|cuento|explica|expl[ií]came|ens[eé][ñn]ame|detall|paso a paso|resuelve|ecuaci[oó]n|lista|ideas)/.test(t))
    return { max: 220, hint: "Responde completo en menos de 90 palabras." };
  return { max: 110, hint: "Responde en dos frases como máximo." };
}
function clean(text) {
  return String(text || "").split(/<\|(?:im_end|im_start|endoftext|eot_id|start_header_id|end_of_text)\|>/)[0].trimStart();
}
// Recorta hasta la última frase terminada
function wholeSentences(text) {
  if ((text.match(/```/g) || []).length % 2) return text + "\n```";
  const m = text.match(/^[\s\S]*(?:[.!?…](?=\s|$)|\n|```)/);
  return m && m[0].trim().length > 15 ? m[0].trim() : text.trim() + "…";
}
async function buildPrompt(sent, max) {
  const f = MODELS[modelId].format;
  const head = f.start + f.turn("system", system());
  const tail = f.turn("user", sent) + f.open;
  // Solo el último intercambio: menos texto = respuesta más rápida
  const [u, a] = history.slice(-2);
  let middle = "";
  if (u?.role === "user" && a?.role === "assistant")
    middle = f.turn("user", (u.sent || u.content).slice(0, 500)) + f.turn("assistant", a.content.slice(0, 500));
  for (const prompt of [head + middle + tail, head + tail])
    if ((await engine.tokenize(prompt, true)).length <= CTX - max - 8) return prompt;
  throw new Error("El mensaje es demasiado largo. Divídelo en partes.");
}
async function send() {
  if (generating) { stopRequested = true; control?.abortSignal?.(); status("Deteniendo…", "busy"); return; }
  const text = input.value.replace(/<\|[^|]*\|>/g, "").trim();
  if (!text || loading) return;
  if (!ready) {
    $("installer").classList.remove("hidden");
    $("installer").scrollIntoView({ behavior: "smooth" });
    status("Primero inicia el modelo");
    return;
  }
  const m = MODELS[modelId];
  generating = true; stopRequested = false; control = null; controls();
  input.value = ""; input.style.height = "auto";
  addMessage("user", text);
  const out = addMessage("assistant", "Pensando…", m.name);
  status("Respondiendo…", "busy");
  const started = performance.now();
  let acc = "", count = 0, cut = false, painted = 0;
  const { max, hint } = plan(text);
  const sent = `${text}\n(${hint})`;
  try {
    const prompt = await buildPrompt(sent, max);
    const result = await engine.createCompletion(prompt, {
      nPredict: max,
      useCache: useCache(),
      sampling: { temp: 0.5, top_k: 20, top_p: 0.85, penalty_repeat: 1.1 },
      onNewToken: (token, piece, current, ctl) => {
        control = ctl; acc = current; count++;
        const elapsed = performance.now() - started;
        const sentenceEnd = /[.!?…]\s*$/.test(acc) && !/\d\.$/.test(acc);
        if (stopRequested || elapsed > HARD_MS || (elapsed > SOFT_MS && sentenceEnd) || /<\|(im_end|eot_id|im_start)\|>/.test(acc)) {
          if (elapsed > SOFT_MS) cut = true;
          ctl.abortSignal();
        }
        if (performance.now() - painted > 150) { painted = performance.now(); out.textContent = clean(acc) || "Pensando…"; scrollDown(); }
      }
    });
    let answer = clean(result || acc).trim();
    if (!answer) throw new Error("No se generó texto. Intenta de nuevo.");
    if (cut || count >= max) answer = wholeSentences(answer);
    renderText(out, answer);
    history.push({ role: "user", content: text, sent }, { role: "assistant", content: answer, who: m.name });
    history = history.slice(-40);
    store.set("aion-chat-stable-v2", history);
    const secs = ((performance.now() - started) / 1000).toFixed(1);
    status(`${m.name} listo · ${secs} s`, "ready");
    log(`Respuesta: ${secs} s · ${count} tokens · hilos ${threads}`);
  } catch (e) {
    log(msg(e));
    out.textContent = "No pude responder: " + msg(e);
    status("Error", "error");
    if (/abort|memory|unreachable|runtime/i.test(msg(e))) {
      // El motor murió: se reinicia en modo seguro
      if (useCache()) store.set("aion-nocache", true);
      else store.set("aion-single", true);
      await release();
      $("installer").classList.remove("hidden");
      out.textContent += "\nToca Iniciar otra vez; se activó el modo seguro.";
    }
  } finally {
    generating = false; control = null; controls(); scrollDown();
  }
}

/* ---------- eventos ---------- */
$("start").onclick = startAI;
$("send").onclick = send;
$("cancel").onclick = () => downloader?.abort();
$("modelSelect").onchange = async e => {
  modelId = e.target.value; store.set("aion-model", modelId);
  await release();
  $("installer").classList.remove("hidden");
  $("progressBox").classList.add("hidden");
  status("Toca iniciar para cargar el modelo");
  showModel();
};
$("importModel").onclick = () => $("fileModel").click();
$("fileModel").onchange = async e => {
  const file = e.target.files?.[0]; e.target.value = "";
  if (!file) return;
  try { await checkGGUF(file); await dbPut(MODELS[modelId].key, file); await showModel(); status("Modelo importado"); }
  catch (err) { $("error").textContent = msg(err); $("error").classList.remove("hidden"); }
};
function clearChat() {
  if (loading || generating) return;
  history = []; store.set("aion-chat-stable-v2", history);
  $("messages").replaceChildren();
  $("welcome").classList.remove("hidden"); $("suggestions").classList.remove("hidden");
  $("settings").classList.add("hidden");
}
$("newChat").onclick = clearChat;
$("clearChat").onclick = clearChat;
$("unload").onclick = async () => {
  await release();
  $("installer").classList.remove("hidden"); $("settings").classList.add("hidden");
  status("Motor apagado");
};
$("deleteModel").onclick = async () => {
  if (!confirm("¿Eliminar " + MODELS[modelId].name + " del celular?")) return;
  await release(); await dbDel(MODELS[modelId].key);
  $("installer").classList.remove("hidden"); $("settings").classList.add("hidden");
  showModel(); status("Modelo eliminado");
};
$("settingsOpen").onclick = () => {
  $("info").textContent = `${MODELS[modelId].name} v1.0.0 · Núcleos en uso: ${ready ? threads : "apagado"} · La longitud de respuesta es automática.`;
  $("settings").classList.remove("hidden");
};
$("settingsClose").onclick = () => $("settings").classList.add("hidden");
$("diagnostic").onclick = () => $("diag").classList.toggle("hidden");
input.addEventListener("input", () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 140) + "px"; });
input.addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!generating) send(); }
});
document.querySelectorAll("[data-prompt]").forEach(b => b.onclick = () => { input.value = b.dataset.prompt; send(); });

history.forEach(m => addMessage(m.role, m.content, m.who));
showModel(); controls();
log("Aion v6 · aislado: " + !!self.crossOriginIsolated + " · núcleos del celular: " + navigator.hardwareConcurrency);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").then(async () => {
    await navigator.serviceWorker.ready;
    // Una recarga activa el uso de varios núcleos
    if (!self.crossOriginIsolated && !sessionStorage.getItem("aion-reloaded")) {
      sessionStorage.setItem("aion-reloaded", "1");
      location.reload();
    }
  }).catch(e => log("Service worker: " + msg(e)));
}
