// Frente de un solo origen, como sería en el pod: todo lo HTTP va al servidor
// Nitro de la página de unkernel y las mejoras WebSocket de /wisp/ van al
// servidor Wisp (wisp-js), que bloquea IP privadas y de loopback (sus valores
// por defecto). La página se compila con KW_WISP=/wisp/, así que el invitado
// sale a internet por este mismo origen, sin el Wisp del proyecto.
//
//   FRENTE_PUERTO=8080 NITRO_PUERTO=3000 node frente.mjs
import http from "node:http";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";

const PUERTO = Number(process.env.FRENTE_PUERTO || 8080);
const NITRO = { host: "127.0.0.1", port: Number(process.env.NITRO_PUERTO || 3000) };

logging.set_level(logging.INFO);
// Explícito aunque sean los valores por defecto: sin red interna para el invitado.
wisp.options.allow_private_ips = false;
wisp.options.allow_loopback_ips = false;

const srv = http.createServer((req, res) => {
	const p = http.request({ ...NITRO, method: req.method, path: req.url, headers: req.headers }, (r) => {
		res.writeHead(r.statusCode ?? 502, r.headers);
		r.pipe(res);
	});
	p.on("error", (e) => {
		if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
		res.end(`frente: ${e.message}`);
	});
	req.pipe(p);
});

srv.on("upgrade", (req, socket, head) => {
	if ((req.url ?? "").startsWith("/wisp/")) wisp.routeRequest(req, socket, head);
	else socket.destroy();
});

srv.listen(PUERTO, "0.0.0.0", () => console.log(`frente en :${PUERTO} -> Nitro :${NITRO.port}, Wisp en /wisp/`));
