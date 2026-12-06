// Sonda de viabilidad del escritorio de unkernel en un Chromium de servidor
// sin GPU. Escribe resultados/informe.json tras cada paso, las capturas en
// resultados/capturas/ y los textos de diagnóstico en resultados/.
//
// Variables: VARIANTE (headless | xvfb), MODO (humo | completa), MEM, CPUS,
// ORIGEN (la página, por el frente de un solo origen), IP_LAN (prueba de
// origen no seguro), NITRO_PID, FRENTE_PID, FRENTE_LOG, PRESUPUESTO_MIN.
import { chromium } from "playwright";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const SALIDA = path.resolve(process.env.SALIDA || "resultados");
const CAPTURAS = path.join(SALIDA, "capturas");
fs.mkdirSync(CAPTURAS, { recursive: true });
const VARIANTE = process.env.VARIANTE || "headless";
const MODO = process.env.MODO || "completa";
const MEM = process.env.MEM || "2048";
const CPUS = process.env.CPUS || "2";
const ORIGEN = process.env.ORIGEN || "http://127.0.0.1:8080";
const IP_LAN = process.env.IP_LAN || "";
const FRENTE_LOG = process.env.FRENTE_LOG || "";
const PRESUPUESTO_MIN = Number(process.env.PRESUPUESTO_MIN || 95);
const PIDS_EXTRA = { nitro: Number(process.env.NITRO_PID) || 0, frente: Number(process.env.FRENTE_PID) || 0 };
const VISTA = { width: 1280, height: 800 };
const PROMPT = /(:~[#$]|⇒)\s*$/m;

const T0 = Date.now();
const minutos = () => (Date.now() - T0) / 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${String(Math.round((Date.now() - T0) / 1000)).padStart(5)} s]`, ...a);
const corto = (s, n = 1500) => String(s ?? "").slice(0, n);
const pct = (xs, p) => {
	if (!xs.length) return null;
	const o = [...xs].sort((a, b) => a - b);
	return o[Math.min(o.length - 1, Math.floor((p / 100) * o.length))];
};
const resumen = (xs) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), min: xs.length ? Math.min(...xs) : null, max: xs.length ? Math.max(...xs) : null });

// ---- informe --------------------------------------------------------------
const informe = {
	fecha: new Date().toISOString(),
	variante: VARIANTE,
	modo: MODO,
	pedido: { mem: MEM, cpus: CPUS, origen: ORIGEN },
	maquina: {
		nucleos: os.cpus().length,
		modelo: os.cpus()[0]?.model,
		memoriaMiB: Math.round(os.totalmem() / 1048576),
		nucleoLinux: os.release(),
		node: process.version,
		nota: "runner alojado de GitHub (ubuntu-latest, x86_64 compartido), no el nodo 3",
	},
	entorno: [],
	pasos: {},
	fases: {},
	errores: [],
};
const guardar = () => fs.writeFileSync(path.join(SALIDA, "informe.json"), JSON.stringify(informe, null, 2));
const escribir = (nombre, texto) => fs.writeFileSync(path.join(SALIDA, nombre), String(texto ?? ""));
guardar();

async function conTiempo(prom, ms, que) {
	let t;
	const limite = new Promise((_, j) => { t = setTimeout(() => j(new Error(`tiempo agotado (${Math.round(ms / 1000)} s): ${que}`)), ms); });
	try { return await Promise.race([prom, limite]); } finally { clearTimeout(t); }
}

async function paso(nombre, ms, fn) {
	const t = Date.now();
	log(`== ${nombre}`);
	try {
		const r = await conTiempo(fn(), ms, nombre);
		informe.pasos[nombre] = { ok: true, s: +((Date.now() - t) / 1000).toFixed(1), ...(r && typeof r === "object" && !Array.isArray(r) ? r : { valor: r ?? null }) };
		log(`   ok en ${informe.pasos[nombre].s} s`);
	} catch (e) {
		informe.pasos[nombre] = { ok: false, s: +((Date.now() - t) / 1000).toFixed(1), error: corto(e?.stack || e, 2500) };
		log(`   FALLO: ${corto(e?.message || e, 300)}`);
	}
	guardar();
	return informe.pasos[nombre];
}

// ---- muestreo de procesos (Chromium, Nitro, frente) -----------------------
const CLK = (() => { try { return Number(execFileSync("getconf", ["CLK_TCK"]).toString().trim()) || 100; } catch { return 100; } })();
function pidsNavegador() {
	const out = [];
	for (const d of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(d)) continue;
		try {
			const cmd = fs.readFileSync(`/proc/${d}/cmdline`, "utf8");
			if (cmd.includes("ms-playwright") && !cmd.startsWith(process.execPath)) out.push(Number(d));
		} catch {}
	}
	return out;
}
function leerProc(pid) {
	try {
		const st = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const f = st.slice(st.lastIndexOf(")") + 2).split(" ");
		const sm = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
		return {
			ticks: Number(f[11]) + Number(f[12]),
			rss: Number(/^Rss:\s+(\d+)/m.exec(sm)?.[1] || 0),
			pss: Number(/^Pss:\s+(\d+)/m.exec(sm)?.[1] || 0),
		};
	} catch { return null; }
}
const muestras = [];
let fase = "inicio";
const marcarFase = (f) => { fase = f; log(`   fase: ${f}`); };
function muestrear() {
	try {
		const pids = pidsNavegador();
		let rss = 0, pss = 0, ticks = 0;
		for (const p of pids) { const m = leerProc(p); if (m) { rss += m.rss; pss += m.pss; ticks += m.ticks; } }
		const otros = {};
		for (const [k, p] of Object.entries(PIDS_EXTRA)) if (p) { const m = leerProc(p); if (m) otros[k] = { rssMiB: +(m.rss / 1024).toFixed(1), ticks: m.ticks }; }
		const mi = fs.readFileSync("/proc/meminfo", "utf8");
		muestras.push({
			t: +((Date.now() - T0) / 1000).toFixed(1), fase, procesos: pids.length,
			rssMiB: +(rss / 1024).toFixed(1), pssMiB: +(pss / 1024).toFixed(1), ticks,
			disponibleMiB: Math.round(Number(/MemAvailable:\s+(\d+)/.exec(mi)?.[1] || 0) / 1024),
			carga1m: Number(fs.readFileSync("/proc/loadavg", "utf8").split(" ")[0]), otros,
		});
	} catch {}
}
const reloj = setInterval(muestrear, 2000);
function resumirFases() {
	const fases = {};
	for (let i = 1; i < muestras.length; i++) {
		const a = muestras[i - 1], b = muestras[i];
		if (a.fase !== b.fase || !b.procesos) continue;
		const f = (fases[b.fase] ??= { s: 0, cpuS: 0, rssMaxMiB: 0, pssMaxMiB: 0, rssSuma: 0, n: 0, procesosMax: 0, nitroRssMaxMiB: 0, frenteRssMaxMiB: 0 });
		const dt = b.t - a.t;
		const dticks = Math.max(0, b.ticks - a.ticks);
		f.s += dt; f.cpuS += dticks / CLK; f.n++; f.rssSuma += b.rssMiB;
		f.rssMaxMiB = Math.max(f.rssMaxMiB, b.rssMiB); f.pssMaxMiB = Math.max(f.pssMaxMiB, b.pssMiB);
		f.procesosMax = Math.max(f.procesosMax, b.procesos);
		f.nitroRssMaxMiB = Math.max(f.nitroRssMaxMiB, b.otros?.nitro?.rssMiB ?? 0);
		f.frenteRssMaxMiB = Math.max(f.frenteRssMaxMiB, b.otros?.frente?.rssMiB ?? 0);
	}
	for (const [k, f] of Object.entries(fases)) {
		fases[k] = {
			segundos: +f.s.toFixed(0), nucleosMedios: +(f.cpuS / (f.s || 1)).toFixed(2),
			rssMaxMiB: f.rssMaxMiB, rssMedioMiB: +(f.rssSuma / (f.n || 1)).toFixed(0), pssMaxMiB: f.pssMaxMiB,
			procesosMax: f.procesosMax, nitroRssMaxMiB: f.nitroRssMaxMiB, frenteRssMaxMiB: f.frenteRssMaxMiB,
		};
	}
	informe.fases = fases;
	informe.picos = {
		rssMaxMiB: Math.max(0, ...muestras.map((m) => m.rssMiB)),
		pssMaxMiB: Math.max(0, ...muestras.map((m) => m.pssMiB)),
		disponibleMinMiB: Math.min(...muestras.map((m) => m.disponibleMiB)),
	};
	escribir("muestras.json", JSON.stringify(muestras));
	guardar();
}

// ---- sondeo del entorno del navegador (sin arrancar unkernel) -------------
const HTML_ENTORNO = `<!doctype html><meta charset="utf-8"><title>entorno</title><script>
window.__entorno = (async () => {
	const r = { secure: isSecureContext, coi: crossOriginIsolated, sab: typeof SharedArrayBuffer, jspi: typeof WebAssembly.Suspending === "function",
		hilos: navigator.hardwareConcurrency, deviceMemory: navigator.deviceMemory ?? null, ua: navigator.userAgent };
	try {
		const gl = document.createElement("canvas").getContext("webgl2");
		r.webgl2 = !!gl;
		if (gl) {
			const e = gl.getExtension("WEBGL_debug_renderer_info");
			r.glVendor = e ? gl.getParameter(e.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
			r.glRenderer = e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
			r.glVersion = gl.getParameter(gl.VERSION);
		}
	} catch (e) { r.webgl2Error = String(e); }
	try {
		r.webgpuApi = !!navigator.gpu;
		if (navigator.gpu) {
			const a = await Promise.race([navigator.gpu.requestAdapter(), new Promise((res) => setTimeout(() => res("timeout"), 8000))]);
			r.webgpuAdaptador = a === "timeout" ? "timeout" : !!a;
			if (a && a !== "timeout") {
				const i = a.info || {};
				r.webgpuInfo = { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description, fallback: a.isFallbackAdapter ?? i.isFallbackAdapter ?? null };
			}
		}
	} catch (e) { r.webgpuError = String(e); }
	return r;
})();
</script>`;
let srvEntorno;
const servirEntorno = () => new Promise((res) => {
	srvEntorno = http.createServer((_q, r) => {
		r.writeHead(200, { "content-type": "text/html; charset=utf-8", "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" });
		r.end(HTML_ENTORNO);
	}).listen(8099, "127.0.0.1", res);
});

const BANDERAS = {
	"por-defecto": [],
	"swiftshader": ["--enable-unsafe-swiftshader"],
	"angle-swiftshader": ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
	"angle-swiftshader+webgpu": ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-vulkan=swiftshader", "--use-webgpu-adapter=swiftshader"],
	"disable-gpu+swiftshader": ["--disable-gpu", "--enable-unsafe-swiftshader"],
};
const MODOS = VARIANTE === "xvfb" ? ["headful"] : ["nuevo", "shell"];
function opcionesLanzar(modo, nombreBanderas, extra = []) {
	const args = ["--disable-dev-shm-usage", ...BANDERAS[nombreBanderas], ...extra];
	if (modo === "headful") return { headless: false, args: [...args, `--window-size=${VISTA.width + 40},${VISTA.height + 160}`] };
	if (modo === "nuevo") return { headless: true, channel: "chromium", args };
	return { headless: true, args };
}

// ---- el navegador principal ------------------------------------------------
let browser, ctx, page, cdp;
let elegido = null;
const consola = [];
const origenes = new Map();
const websockets = [];

async function abrir(modo, nombreBanderas, extra = []) {
	browser = await chromium.launch(opcionesLanzar(modo, nombreBanderas, extra));
	ctx = await browser.newContext({ viewport: VISTA, deviceScaleFactor: 1 });
	ctx.on("request", (r) => {
		try { const o = new URL(r.url()).origin; origenes.set(o, (origenes.get(o) || 0) + 1); } catch {}
	});
	page = await ctx.newPage();
	page.on("console", (m) => { if (consola.length < 20000) consola.push(`${((Date.now() - T0) / 1000).toFixed(1)} [${m.type()}] ${corto(m.text(), 600)}`); });
	page.on("pageerror", (e) => { informe.errores.push(corto(`pageerror: ${e.message}`, 600)); });
	page.on("websocket", (ws) => websockets.push(ws.url()));
	page.on("crash", () => informe.errores.push("la pestaña se cayó (crash)"));
	cdp = await ctx.newCDPSession(page);
	return browser.version();
}
async function cerrar() {
	try { await browser?.close(); } catch {}
	browser = ctx = page = cdp = null;
}

const ev = (fn, arg) => page.evaluate(fn, arg);
const captura = async (nombre) => {
	const p = path.join(CAPTURAS, nombre);
	await page.screenshot({ path: p, timeout: 30000 });
	log(`   captura ${nombre}`);
	return p;
};
const textoTerm = (n) => ev((n) => globalThis.KW?.windows?.text?.(n) ?? globalThis.KW?.screenText?.() ?? "", n);
const diag = () => ev(() => globalThis.KW?.ui?.diagText?.() ?? "");
const filaEntorno = (texto, etiqueta) => (texto.match(new RegExp(`^\\s*\\[\\w+\\] ${etiqueta}: .*$`, "m")) || [null])[0];

async function clicCDP(x, y) {
	const t = Date.now();
	await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
	await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
	await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
	return Date.now() - t;
}
const centro = (sel) => ev((s) => {
	const e = document.querySelector(s);
	if (!e) return null;
	const r = e.getBoundingClientRect();
	return r.width && r.height ? [r.x + r.width / 2, r.y + r.height / 2] : null;
}, sel);
function datosTecla(ch) {
	if (/^[a-z]$/i.test(ch)) return { key: ch, code: `Key${ch.toUpperCase()}`, vk: ch.toUpperCase().charCodeAt(0) };
	if (/^\d$/.test(ch)) return { key: ch, code: `Digit${ch}`, vk: ch.charCodeAt(0) };
	if (ch === " ") return { key: " ", code: "Space", vk: 32 };
	return { key: ch, code: "", vk: 0 };
}
async function teclaCDP(ch) {
	const d = datosTecla(ch);
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: d.key, code: d.code, text: ch, unmodifiedText: ch, windowsVirtualKeyCode: d.vk });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: d.key, code: d.code, windowsVirtualKeyCode: d.vk });
}
async function introCDP() {
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13 });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
}
async function ctrlCDP(letra) {
	const vk = letra.toUpperCase().charCodeAt(0);
	await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: letra, code: `Key${letra.toUpperCase()}`, modifiers: 2, windowsVirtualKeyCode: vk });
	await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: letra, code: `Key${letra.toUpperCase()}`, modifiers: 2, windowsVirtualKeyCode: vk });
}
const escribirCDP = (s) => cdp.send("Input.insertText", { text: s });

// Espera dentro de la página (sin ida y vuelta por cada sondeo): Date.now() de cuando se cumple, o -1.
const instalarEspera = () => ev(() => {
	window.__esperar = (fn, ms) => new Promise((res) => {
		const t0 = performance.now();
		const tick = () => {
			let ok = false;
			try { ok = fn(); } catch {}
			if (ok) return res(Date.now());
			if (performance.now() - t0 > ms) return res(-1);
			setTimeout(tick, 1);
		};
		tick();
	});
});

let terminal = 0;
let contador = 0;
/** Ejecuta una orden en la terminal `terminal` (KW.windows.send) y devuelve rc, cola de la salida y segundos. */
async function ejecutar(cmd, ms = 120000, lineas = 12) {
	const tag = `KW${++contador}`;
	const t = Date.now();
	const linea = `clear; echo ${tag}-BEGIN; ( ${cmd} ) > /tmp/${tag}.log 2>&1; rc=$?; tail -n ${lineas} /tmp/${tag}.log; echo ${tag}-END-$rc\r`;
	await ev(([n, s]) => KW.windows.send(n, s), [terminal, linea]);
	const re = `^${tag}-END-(\\d+)`;
	await page.waitForFunction(([n, re]) => new RegExp(re, "m").test(KW.windows.text(n)), [terminal, re], { timeout: ms, polling: 1000 });
	const s = await textoTerm(terminal);
	const ini = [...s.matchAll(new RegExp(`^${tag}-BEGIN\\s*$`, "gm"))].at(-1);
	const fin = s.search(new RegExp(re, "m"));
	const desde = ini ? ini.index + ini[0].length : -1;
	const out = (desde >= 0 && fin > desde ? s.slice(desde, fin) : s.slice(-2000)).trim();
	const rc = Number(new RegExp(re, "m").exec(s)?.[1] ?? -1);
	return { rc, segundos: +((Date.now() - t) / 1000).toFixed(1), salida: corto(out, 3000) };
}
const enviar = (s) => ev(([n, s]) => KW.windows.send(n, s), [terminal, s]);
const lineasFrente = () => { try { return fs.readFileSync(FRENTE_LOG, "utf8").split("\n"); } catch { return []; } };

// ---- arranque de la página ---------------------------------------------------
async function arrancar(mem, extra = "") {
	const url = `${ORIGEN}/?distro=debian&mem=${mem}&cpus=${CPUS}&desktop=unkernel${extra}`;
	marcarFase("arranque");
	const t = Date.now();
	await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
	await page.waitForFunction(() => { const d = document.getElementById("dock"); return !!d && d.getBoundingClientRect().height > 0; }, null, { timeout: 180000, polling: 250 });
	const msDock = Date.now() - t;
	await page.waitForFunction((re) => {
		const s = globalThis.KW?.windows?.text?.(0) ?? globalThis.KW?.screenText?.() ?? "";
		return new RegExp(re, "m").test(s) || (globalThis.KW?.errors ?? []).some((e) => e.fatal);
	}, PROMPT.source, { timeout: 420000, polling: 500 });
	const msPrompt = Date.now() - t;
	const estado = await ev(() => ({
		state: document.getElementById("app")?.dataset.state,
		fatales: (KW.errors ?? []).filter((e) => e.fatal).map((e) => `${e.kind}: ${e.message}`),
		errores: (KW.errors ?? []).length,
		worker: KW.config?.worker, cpus: KW.config?.cpus, kernelUrl: KW.config?.kernelUrl, kernelSmpUrl: KW.config?.kernelSmpUrl ?? null,
		distro: KW.config?.distro?.url ?? null, memActualMiB: KW.memActualMiB ?? null,
		secure: isSecureContext, coi: crossOriginIsolated, sab: typeof SharedArrayBuffer, jspi: typeof WebAssembly.Suspending === "function",
		visibilidad: document.visibilityState, tema: document.documentElement.dataset.desktop ?? null,
	}));
	if (estado.fatales.length) throw new Error(`arranque fallido: ${estado.fatales.join(" | ")}`);
	const texto = await textoTerm(0);
	return { url, msDock, msPrompt, bootedIn: texto.match(/Booted in .*$/m)?.[0] ?? null, ...estado };
}

// ---- programa ----------------------------------------------------------------
async function principal() {
	// 1. Entorno del navegador por cada modo y juego de banderas.
	await servirEntorno();
	await paso("entorno-banderas", 8 * 60000, async () => {
		for (const modo of MODOS) for (const nb of Object.keys(BANDERAS)) {
			const fila = { modo, banderas: nb, args: BANDERAS[nb] };
			try {
				const b = await conTiempo(chromium.launch(opcionesLanzar(modo, nb)), 60000, "lanzar");
				try {
					fila.version = b.version();
					const p = await b.newPage();
					await p.goto("http://127.0.0.1:8099/", { timeout: 30000 });
					Object.assign(fila, await conTiempo(p.evaluate(() => window.__entorno), 30000, "entorno"));
				} finally { await b.close().catch(() => {}); }
			} catch (e) { fila.error = corto(e?.message || e, 500); }
			informe.entorno.push(fila);
			log(`   ${modo}/${nb}: webgl2=${fila.webgl2} (${fila.glRenderer ?? "-"}) webgpu=${fila.webgpuAdaptador ?? fila.webgpuApi} jspi=${fila.jspi} coi=${fila.coi}${fila.error ? ` ERROR ${fila.error}` : ""}`);
			guardar();
		}
		const nota = (f) => (f.error ? -1 : (f.jspi ? 8 : 0) + (f.coi ? 8 : 0) + (f.webgl2 ? 4 : 0) + (f.webgpuAdaptador === true ? 2 : 0) + (f.modo === "nuevo" || f.modo === "headful" ? 1 : 0));
		const orden = [...informe.entorno].sort((a, b) => nota(b) - nota(a));
		elegido = { modo: orden[0].modo, banderas: orden[0].banderas, args: orden[0].args, webgl2: orden[0].webgl2, glRenderer: orden[0].glRenderer ?? null, webgpu: orden[0].webgpuAdaptador === true };
		informe.elegido = elegido;
		return { elegido };
	});
	srvEntorno.close();
	if (!elegido) throw new Error("no hay configuración de navegador utilizable");

	// 2. chrome://gpu de la configuración elegida.
	await paso("chrome-gpu", 90000, async () => {
		await abrir(elegido.modo, elegido.banderas);
		await page.goto("chrome://gpu", { timeout: 30000 });
		await sleep(4000);
		const texto = await ev(() => { const t = (n) => (n.shadowRoot ? t(n.shadowRoot) : "") + [...n.childNodes].map((c) => (c.nodeType === 3 ? c.textContent : c.nodeType === 1 || c.nodeType === 11 ? t(c) : "")).join(" "); return t(document.body).replace(/[ \t]+/g, " "); });
		escribir("chrome-gpu.txt", texto);
		await captura("00-chrome-gpu.png");
		const corte = (re) => (texto.match(re) || [null])[0];
		return { webgl2: corte(/WebGL2: \S+( \S+)?/), webgpu: corte(/WebGPU: \S+( \S+)?/), vulkan: corte(/Vulkan: \S+( \S+)?/), renderer: corte(/GL_RENDERER \S+.{0,120}/) };
	});
	await cerrar();

	// 3. Arranque de Debian: mem pedida y, si falla, 1024.
	let arranque = await paso("arranque", 9 * 60000, async () => {
		informe.navegador = await abrir(elegido.modo, elegido.banderas);
		return arrancar(MEM, "&routes=0");
	});
	if (!arranque.ok && MEM !== "1024") {
		await captura("01-arranque-fallido.png").catch(() => {});
		escribir("diag-arranque-fallido.txt", await diag().catch((e) => String(e)));
		await cerrar();
		arranque = await paso("arranque-1024", 9 * 60000, async () => {
			informe.navegador = await abrir(elegido.modo, elegido.banderas);
			return arrancar("1024", "&routes=0");
		});
	}
	escribir("diag-arranque.txt", await diag().catch((e) => String(e)));
	await captura("01-escritorio.png").catch(() => {});
	if (!arranque.ok) return;

	marcarFase("reposo");
	await sleep(20000);
	await instalarEspera();

	// 4. Abrir la Terminal desde el Dock con un clic CDP y teclear uname -a.
	await paso("dock-terminal-uname", 4 * 60000, async () => {
		marcarFase("interaccion");
		const fichas = await ev(() => [...document.querySelectorAll("#dock button[id]")].map((b) => {
			const r = b.getBoundingClientRect();
			return { id: b.id, etiqueta: b.dataset.label || b.getAttribute("aria-label") || "", x: r.x + r.width / 2, y: r.y + r.height / 2 };
		}));
		const antes = await ev(() => ({ terminales: KW.windows.list(), ventanas: KW.wm?.list?.().map((w) => ({ id: w.id, titulo: w.title, min: w.minimized })) }));
		const ficha = fichas.find((f) => /terminal/i.test(f.etiqueta) || /term/i.test(f.id));
		let msClic = null;
		if (ficha) msClic = await clicCDP(ficha.x, ficha.y);
		await sleep(1500);
		await captura("02-dock-terminal.png");
		const despues = await ev(() => ({ terminales: KW.windows.list(), ventanas: KW.wm?.list?.().map((w) => ({ id: w.id, titulo: w.title, min: w.minimized })) }));
		terminal = despues.terminales.find((t) => t.current)?.n ?? 0;
		// Solo CDP, como Hermes: si el clic minimizó la ventana, otro clic en la ficha la restaura; luego clic dentro de la terminal.
		let segundoClic = false;
		if (ficha && despues.ventanas?.some((w) => w.min)) { await clicCDP(ficha.x, ficha.y); segundoClic = true; await sleep(1200); }
		const restaurada = await ev(() => KW.wm?.list?.().map((w) => ({ id: w.id, min: w.minimized })));
		const dentro = await centro("#term");
		if (dentro) { await clicCDP(dentro[0], dentro[1]); await sleep(300); }
		let foco = await ev(() => document.activeElement?.tagName ?? null);
		let soloCDP = foco === "TEXTAREA";
		if (!soloCDP) { await ev((n) => KW.windows.select(n), terminal); await sleep(300); foco = await ev(() => document.activeElement?.tagName ?? null); }
		await escribirCDP("uname -a");
		await introCDP();
		await page.waitForFunction((n) => /^Linux \S+ \d+\.\d+\S* #.*aarch64/m.test(KW.windows.text(n)), terminal, { timeout: 60000, polling: 250 });
		const t = await textoTerm(terminal);
		await captura("03-terminal-uname.png");
		return { fichas: fichas.map((f) => `${f.id}:${f.etiqueta}`), ficha: ficha ? `${ficha.id}:${ficha.etiqueta}` : null, msClic, antes, despues, segundoClic, restaurada, terminal, foco, soloCDP, uname: t.match(/^Linux \S+ \d+\.\d+\S* #.*aarch64.*$/m)?.[0] ?? null, nota: "la ficha Terminal del Dock alterna: con la ventana enfocada la minimiza; KW.windows.select la restaura" };
	});

	// 5. Latencia de tecla (eco en la terminal) y de clic (Control Center) por CDP.
	await paso("latencia-tecla", 3 * 60000, async () => {
		const letras = "abcdefghijklmnopqrstuvwxy";
		const ms = [], ack = [];
		let escrito = "";
		for (const c of letras) {
			escrito += c;
			await ev(([n, want]) => {
				window.__w = window.__esperar(() => {
					const ls = KW.windows.text(n).split("\n").map((l) => l.replace(/ /g, " ").trimEnd()).filter(Boolean);
					return (ls.at(-1) || "").endsWith(want);
				}, 5000);
			}, [terminal, escrito]);
			const t0 = Date.now();
			await teclaCDP(c);
			ack.push(Date.now() - t0);
			const visto = await ev(() => window.__w);
			if (visto > 0) ms.push(visto - t0);
			await sleep(150);
		}
		await ctrlCDP("u");
		await sleep(300);
		await enviar("\x15");
		return { ecoMs: resumen(ms), ackCdpMs: resumen(ack), nota: "desde Input.dispatchKeyEvent hasta que el eco del invitado aparece en el texto de la terminal" };
	});
	await paso("latencia-clic", 3 * 60000, async () => {
		const abrirMs = [], cerrarMs = [], ack = [];
		const [x, y] = (await centro("#tb-status")) ?? [];
		if (x == null) throw new Error("no hay #tb-status");
		for (let i = 0; i < 20; i++) {
			await ev(() => { window.__w = window.__esperar(() => !!document.getElementById("tb-cc-system"), 5000); });
			let t0 = Date.now();
			ack.push(await clicCDP(x, y));
			let visto = await ev(() => window.__w);
			if (visto > 0) abrirMs.push(visto - t0);
			await sleep(250);
			if (i === 0) await captura("04-control-center.png");
			await ev(() => { window.__w = window.__esperar(() => !document.getElementById("tb-cc-system"), 5000); });
			t0 = Date.now();
			await clicCDP(x, y);
			visto = await ev(() => window.__w);
			if (visto > 0) cerrarMs.push(visto - t0);
			else { await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); }
			await sleep(250);
		}
		return { abrirMs: resumen(abrirMs), cerrarMs: resumen(cerrarMs), ackCdpMs: resumen(ack), nota: "desde Input.dispatchMouseEvent hasta el cambio del DOM (el pintado llega en el siguiente fotograma)" };
	});

	// 6. Screencast en reposo.
	async function screencast(segundos, etiqueta) {
		let n = 0, bytes = 0, primera = null;
		const tiempos = [];
		const h = async (f) => {
			n++; bytes += f.data.length * 0.75; tiempos.push(Date.now());
			if (!primera) primera = f.data;
			try { await cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }); } catch {}
		};
		cdp.on("Page.screencastFrame", h);
		await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: VISTA.width, maxHeight: VISTA.height, everyNthFrame: 1 });
		const t = Date.now();
		await sleep(segundos * 1000);
		await cdp.send("Page.stopScreencast");
		cdp.off("Page.screencastFrame", h);
		const s = (Date.now() - t) / 1000;
		if (primera) fs.writeFileSync(path.join(CAPTURAS, `screencast-${etiqueta}.jpg`), Buffer.from(primera, "base64"));
		const intervalos = tiempos.slice(1).map((v, i) => v - tiempos[i]);
		return { etiqueta, segundos: +s.toFixed(1), fotogramas: n, fps: +(n / s).toFixed(1), kbPorFotograma: n ? +(bytes / n / 1024).toFixed(1) : 0, kbitPorSegundo: +((bytes * 8) / 1024 / s).toFixed(0), intervaloMs: resumen(intervalos) };
	}
	informe.screencast = [];
	await paso("screencast-reposo", 60000, async () => {
		marcarFase("screencast-reposo");
		const r = await screencast(15, "reposo");
		informe.screencast.push(r);
		return r;
	});
	await paso("cpu-terminal-sin-screencast", 60000, async () => {
		marcarFase("terminal-sin-screencast");
		await enviar("clear; for i in $(seq 1 600); do date +%T.%N; sleep 0.03; done\r");
		await sleep(16000);
		await enviar("\x03");
		await sleep(1500);
		return { nota: "la misma carga que screencast-terminal, sin screencast: control de CPU (ver fases)" };
	});
	await paso("screencast-terminal", 90000, async () => {
		marcarFase("screencast-terminal");
		await enviar("clear; for i in $(seq 1 600); do date +%T.%N; sleep 0.03; done\r");
		await sleep(1000);
		const r = await screencast(15, "terminal");
		informe.screencast.push(r);
		await enviar("\x03");
		await sleep(500);
		return r;
	});
	escribir("diag-tras-interaccion.txt", await diag().catch((e) => String(e)));

	if (MODO !== "completa") return;

	// 7. Red: apt directo por nuestro Wisp (routes=0); si falla, con las rutas por defecto (mirror.unkernel.dev).
	marcarFase("apt");
	const wispAntes = lineasFrente().length;
	let apt = await paso("apt-update-routes0", 10 * 60000, async () => {
		const r = await ejecutar("sudo DEBIAN_FRONTEND=noninteractive apt-get update", 9 * 60000);
		if (r.rc !== 0) throw new Error(`apt-get update rc=${r.rc}: ${r.salida}`);
		const lineas = lineasFrente().slice(wispAntes);
		return { ...r, ruta: "routes=0: deb.debian.org por el Wisp propio", wispConexiones: lineas.filter((l) => /new connection/.test(l)).length, wispFlujos: lineas.filter((l) => /opening new/.test(l)).length, wispDestinos: [...new Set(lineas.map((l) => /stream to ([^\s:]+:\d+)/.exec(l)?.[1]).filter(Boolean))].slice(0, 20) };
	});
	if (!apt.ok) {
		await captura("05-apt-routes0-fallido.png").catch(() => {});
		apt = await paso("apt-update-rutas-defecto", 14 * 60000, async () => {
			await arrancar(informe.pasos["arranque"]?.ok ? MEM : "1024", "");
			terminal = 0;
			const r = await ejecutar("sudo DEBIAN_FRONTEND=noninteractive apt-get update", 9 * 60000);
			if (r.rc !== 0) throw new Error(`apt-get update rc=${r.rc}: ${r.salida}`);
			return { ...r, ruta: "rutas por defecto: deb.debian.org por mirror.unkernel.dev/deb (fetch con CORS)" };
		});
	}
	if (!apt.ok) return;

	// 8. foot y Mesa.
	await paso("apt-install-foot", 20 * 60000, async () => ejecutar("sudo DEBIAN_FRONTEND=noninteractive apt-get install -y foot fonts-dejavu-core curl ca-certificates", 19 * 60000));
	await paso("apt-install-mesa", 20 * 60000, async () => ejecutar("sudo DEBIAN_FRONTEND=noninteractive apt-get install -y mesa-utils libegl-mesa0 libgles2 kmscube", 19 * 60000));

	// 9. GL: eglinfo dentro del invitado y la fila Guest GL de System > Environment.
	await paso("guest-gl", 4 * 60000, async () => {
		marcarFase("gl");
		const egl = await ejecutar("ls -l /dev/dri; timeout 120 eglinfo -B -p gbm", 3 * 60000, 40);
		await sleep(2000);
		const d = await diag();
		escribir("diag-gl.txt", d);
		let ventana = null;
		try {
			const [x, y] = (await centro("#tb-status")) ?? [];
			await clicCDP(x, y);
			await page.waitForFunction(() => !!document.getElementById("tb-cc-system"), null, { timeout: 5000 });
			const c = await centro("#tb-cc-system");
			await clicCDP(c[0], c[1]);
			await page.waitForFunction(() => document.getElementById("system")?.classList.contains("open"), null, { timeout: 10000 });
			const env = await ev(() => {
				const e = [...document.querySelectorAll("#system button, #system a, #system [role=tab], #system li")].find((x) => x.textContent?.trim() === "Environment");
				if (!e) return null;
				const r = e.getBoundingClientRect();
				return [r.x + r.width / 2, r.y + r.height / 2];
			});
			if (env) await clicCDP(env[0], env[1]);
			await sleep(800);
			ventana = await ev(() => document.getElementById("checks")?.innerText ?? null);
			await captura("05-system-environment.png");
			await ev(() => { const li = [...document.querySelectorAll("#checks li")].find((e) => /Guest GL/.test(e.textContent ?? "")); li?.scrollIntoView({ block: "center" }); });
			await sleep(500);
			await captura("05b-system-guest-gl.png");
		} catch (e) { ventana = `no se pudo abrir: ${e.message}`; }
		await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
		await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
		await ev((n) => KW.windows.select(n), terminal);
		return {
			eglRenderer: egl.salida.match(/^.*renderer.*$/im)?.[0] ?? null,
			egl: egl.salida,
			filaGuestGL: filaEntorno(d, "Guest GL"),
			filaGuestVulkan: filaEntorno(d, "Guest Vulkan"),
			ventanaEnvironment: corto(ventana, 4000),
		};
	});

	// 10. Una app Wayland por wland: foot, y teclear en ella por CDP.
	await paso("wland-foot", 4 * 60000, async () => {
		marcarFase("wayland");
		await enviar("clear; (wland foot > /tmp/foot.log 2>&1 &)\r");
		const t = Date.now();
		await page.waitForFunction(() => (globalThis.KW?.wayland?.windows?.() ?? []).length > 0, null, { timeout: 180000, polling: 500 });
		const msVentana = Date.now() - t;
		await sleep(3000);
		await captura("06-foot.png");
		const lienzo = await ev(() => {
			const cs = [...document.querySelectorAll("canvas[data-wland]")].map((c) => ({ c, r: c.getBoundingClientRect() })).filter((x) => x.r.width > 50 && x.r.height > 50);
			cs.sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
			const r = cs[0]?.r;
			return r ? [r.x + r.width / 2, r.y + r.height / 2, Math.round(r.width), Math.round(r.height)] : null;
		});
		if (lienzo) {
			await clicCDP(lienzo[0], lienzo[1]);
			await sleep(400);
			for (const ch of "echo hola desde CDP") await teclaCDP(ch);
			await introCDP();
			await sleep(2500);
			await captura("07-foot-teclado-cdp.png");
		}
		return { msVentana, ventanas: await ev(() => KW.wayland.windows()), lienzo, log: (await ejecutar("cat /tmp/foot.log | tail -5", 30000)).salida };
	});

	// 11. Screencast con GL (kmscube) y con la ventana Wayland.
	await paso("screencast-gl-kmscube", 2 * 60000, async () => {
		marcarFase("screencast-gl");
		await ev((n) => KW.windows.select(n), terminal);
		await enviar("clear; kmscube\r");
		await sleep(6000);
		await captura("08-kmscube.png");
		const r = await screencast(15, "kmscube");
		informe.screencast.push(r);
		await enviar("\r");
		await sleep(1500);
		const d = await diag();
		escribir("diag-kmscube.txt", d);
		return { ...r, filaGuestGL: filaEntorno(d, "Guest GL") };
	});

	// 12. Seguridad de la red del invitado: internet sí; metadatos, la IP del runner y loopback por nombre, no.
	await paso("red-seguridad", 3 * 60000, async () => {
		const antes = lineasFrente().length;
		const r = await ejecutar([
			"echo -n 'https deb.debian.org: '; curl -sS -m 10 -o /dev/null -w '%{http_code}\\n' https://deb.debian.org/ 2>&1",
			"echo -n 'metadatos 169.254.169.254: '; curl -sS -m 8 -o /dev/null -w '%{http_code}\\n' http://169.254.169.254/ 2>&1",
			IP_LAN ? `echo -n 'IP del runner ${IP_LAN}:8080: '; curl -sS -m 8 -o /dev/null -w '%{http_code}\\n' http://${IP_LAN}:8080/ 2>&1` : "true",
			"echo -n 'loopback por nombre (localtest.me:8080): '; curl -sS -m 8 -o /dev/null -w '%{http_code}\\n' http://localtest.me:8080/ 2>&1",
		].join("; "), 2 * 60000, 20);
		const nuevas = lineasFrente().slice(antes);
		return { ...r, wispRechazos: nuevas.filter((l) => /refusing|failed/.test(l)).slice(0, 10) };
	});

	// 13. Vulkan por WebGPU: solo se anota lo que pase.
	await paso("vulkan", 8 * 60000, async () => {
		const i = await ejecutar("sudo DEBIAN_FRONTEND=noninteractive apt-get install -y vulkan-tools", 6 * 60000);
		const v = await ejecutar("timeout 90 vulkaninfo --summary", 2 * 60000, 40);
		const d = await diag();
		return { instalar: i.rc, rc: v.rc, salida: v.salida, filaGuestVulkan: filaEntorno(d, "Guest Vulkan"), webgpuEnLaConfiguracion: elegido.webgpu };
	});

	// 14. Firefox ESR bajo wland, si queda tiempo.
	if (minutos() < PRESUPUESTO_MIN - 35) {
		await paso("firefox-esr", 32 * 60000, async () => {
			marcarFase("firefox-instalar");
			await ev((n) => KW.windows.select(n), terminal);
			const i = await ejecutar("sudo DEBIAN_FRONTEND=noninteractive apt-get install -y firefox-esr libegl1", 25 * 60000);
			if (i.rc !== 0) throw new Error(`instalar firefox-esr rc=${i.rc}: ${i.salida}`);
			marcarFase("firefox");
			const antes = (await ev(() => KW.wayland.windows())).length;
			await enviar("clear; (wland firefox-esr https://example.com > /tmp/ff.log 2>&1 &)\r");
			const t = Date.now();
			await page.waitForFunction((a) => (KW.wayland.windows() ?? []).length > a, antes, { timeout: 240000, polling: 1000 });
			const msVentana = Date.now() - t;
			await sleep(60000);
			await captura("09-firefox.png");
			return { instalarSegundos: i.segundos, msVentana, ventanas: await ev(() => KW.wayland.windows()) };
		});
	} else informe.pasos["firefox-esr"] = { ok: false, omitido: `sin tiempo (${minutos().toFixed(0)} min)` };

	await captura("10-final.png").catch(() => {});
	escribir("diag-final.txt", await diag().catch((e) => String(e)));
}

// Origen no seguro (la IP del runner por http): qué se pierde y si la bandera lo arregla.
async function origenInseguro() {
	if (!IP_LAN || !elegido) return;
	const o = `http://${IP_LAN}:8080`;
	for (const [nombre, extra] of [["sin-bandera", []], ["con-unsafely-treat-insecure-origin-as-secure", [`--unsafely-treat-insecure-origin-as-secure=${o}`]]]) {
		await paso(`origen-inseguro-${nombre}`, 4 * 60000, async () => {
			marcarFase(`origen-inseguro-${nombre}`);
			await abrir(elegido.modo, elegido.banderas, extra);
			try {
				await page.goto(`${o}/?distro=debian&mem=1024&cpus=${CPUS}&desktop=unkernel`, { waitUntil: "domcontentloaded", timeout: 60000 });
				let prompt = false;
				try {
					await page.waitForFunction((re) => new RegExp(re, "m").test(globalThis.KW?.windows?.text?.(0) ?? globalThis.KW?.screenText?.() ?? "") || (globalThis.KW?.errors ?? []).some((e) => e.fatal), PROMPT.source, { timeout: 150000, polling: 1000 });
					prompt = PROMPT.test(await textoTerm(0));
				} catch {}
				const r = await ev(() => ({ secure: isSecureContext, coi: crossOriginIsolated, sab: typeof SharedArrayBuffer, worker: KW.config?.worker, cpus: KW.config?.cpus, smpWhy: KW.config?.smpWhy ?? null, fatales: (KW.errors ?? []).filter((e) => e.fatal).map((e) => corto(e.message, 300)) }));
				await captura(`11-origen-inseguro-${nombre}.png`);
				return { origen: o, prompt, ...r };
			} finally { await cerrar(); }
		});
	}
}

try {
	await principal();
} catch (e) {
	informe.errores.push(corto(e?.stack || e, 2500));
	log(`ERROR: ${e?.message || e}`);
} finally {
	try { if (page) { escribir("consola.txt", consola.join("\n")); } } catch {}
	await cerrar();
	try { await origenInseguro(); } catch (e) { informe.errores.push(corto(e?.stack || e, 1500)); }
	clearInterval(reloj);
	informe.origenesPedidos = Object.fromEntries(origenes);
	informe.websockets = [...new Set(websockets)];
	informe.minutosTotales = +minutos().toFixed(1);
	escribir("consola.txt", consola.join("\n"));
	resumirFases();
	guardar();
	log(`fin en ${informe.minutosTotales} min; informe en ${path.join(SALIDA, "informe.json")}`);
}
process.exit(0);
