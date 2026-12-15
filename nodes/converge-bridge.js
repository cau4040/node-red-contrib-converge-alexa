"use strict";
const path = require("path");
const QRCode = require("qrcode");
const fs = require("fs");
const netcheck = require("../lib/netcheck");

module.exports = function (RED) {
    const matter = require("@matter/main");
    const { ServerNode, Endpoint, VendorId, Environment, Logger } = matter;
    const { AggregatorEndpoint } = require("@matter/main/endpoints");

    // Armazenamento do Matter (pareamento, numeração dos dispositivos) dentro do userDir do Node-RED.
    const env = Environment.default;
    env.vars.set("storage.path", path.join(RED.settings.userDir || ".", "converge-alexa"));  // mesma pasta de pastaBase
    try { Logger.level = "notice"; } catch (e) { /* mantém o padrão */ }

    const bridges = new Map(); // id do nó -> instância

    const pastaBase = path.join(RED.settings.userDir || ".", "converge-alexa");

    /** Momento (epoch ms) em que o processo começou, pelo /proc do Linux; null se não der para saber. */
    function inicioDoProcesso(pid) {
        try {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
            const campos = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
            const ticks = Number(campos[19]); // starttime, em ticks desde o boot (100 por segundo)
            const uptime = Number(fs.readFileSync("/proc/uptime", "utf8").split(" ")[0]);
            if (isNaN(ticks) || isNaN(uptime)) return null;
            return Date.now() - (uptime - ticks / 100) * 1000;
        } catch (e) { return null; }
    }

    /**
     * A trava pertence a outro Node-RED realmente em execução? Só nesse caso ela é legítima.
     * - processo inexistente: não;
     * - processo que começou DEPOIS de a trava ser gravada: não pode ser o dono (PID reaproveitado,
     *   típico depois de um reboot, quando os serviços recebem quase os mesmos números);
     * - senão, só conta se o processo for mesmo um Node-RED.
     */
    function outroNodeRedVivo(pid, travaMs) {
        try { process.kill(pid, 0); }
        catch (e) { if (e.code === "ESRCH") return false; /* EPERM: existe, mas é de outro usuário */ }
        const inicio = inicioDoProcesso(pid);
        if (inicio !== null && travaMs && inicio > travaMs + 5000) return false;
        try {
            const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, 4);
            return args.some(a => /(^|[\\/])(node-red|red\.js)$/.test(a));
        } catch (e) { return false; }
    }

    /**
     * O matter.js trava a pasta de dados com matter.lock/matter.pid. Se o Node-RED é morto sem fechar
     * (queda de energia, reboot, kill), a trava fica. Depois de um reboot o PID gravado costuma pertencer
     * a outro processo qualquer, o matter.js acha que a pasta está em uso e a bridge não sobe.
     * A pasta fica dentro do userDir deste Node-RED, então uma trava de outro PID só é válida se esse PID
     * for outro Node-RED rodando; caso contrário é sobra e pode ser removida.
     */
    function limpaTravaAntiga(pasta) {
        const lock = path.join(pasta, "matter.lock"), pidf = path.join(pasta, "matter.pid");
        if (!fs.existsSync(lock)) return null;
        let pid = null;
        try { pid = parseInt(fs.readFileSync(pidf, "utf8").trim().split(/\s+/)[0], 10); } catch (e) { /* sem arquivo de PID */ }
        if (pid === process.pid) return null; // o próprio matter.js resolve esse caso
        let travaMs = null;
        try { travaMs = fs.statSync(fs.existsSync(pidf) ? pidf : lock).mtimeMs; } catch (e) { /* sem data */ }
        if (pid && outroNodeRedVivo(pid, travaMs)) return { emUso: true, pid };
        for (const f of [pidf, lock]) { try { fs.unlinkSync(f); } catch (e) { /* já removido */ } }
        return { removida: true, pid };
    }

    // ------------------------------------------------------------------------------------------------
    // Servidores Matter vivos, por id da bridge. Eles SOBREVIVEM aos deploys do Node-RED.
    // Fechar e recriar o servidor a cada deploy é lento quando um Echo demora a responder: a bridge nova
    // tentava subir com a antiga ainda segurando a porta ("bridge com erro") e o deploy ficava preso.
    // Agora o nó de configuração só "assume" o servidor que já existe; ele é fechado de verdade apenas
    // quando a bridge é excluída, desativada, muda de porta, ou o Node-RED termina.
    // ------------------------------------------------------------------------------------------------
    const servidores = new Map(); // idMatter -> registro

    const espera = (promessa, ms) => Promise.race([promessa, new Promise(r => setTimeout(r, ms))]);

    function registra(reg, texto) {
        reg.log.unshift({ t: new Date().toISOString(), texto });
        if (reg.log.length > 40) reg.log.pop();
    }
    function avisa(reg) {
        const dono = reg.dono;
        if (!dono) return;
        for (const u of dono.users) { try { u.atualizaStatus && u.atualizaStatus(); } catch (e) { /* ignora */ } }
    }
    function falha(reg, prefixo, e) {
        reg.erro = typeof e === "string" ? e : traduzErro(e);
        registra(reg, prefixo + reg.erro);
        if (reg.dono) reg.dono.error("[converge-alexa] " + reg.erro);
        avisa(reg);
    }

    /** Remove um dispositivo da bridge (em segundo plano se passar do limite). */
    function fechaItem(reg, id, item, excluido, limiteMs) {
        clearTimeout(item.timer);
        if (reg.endpoints.get(id) === item) reg.endpoints.delete(id);
        const fecha = (async () => {
            try { await item.pronto; } catch (e) { /* nunca chegou a entrar */ }
            try {
                if (excluido && typeof item.ep.delete === "function") await item.ep.delete();
                else await item.ep.close();
            } catch (e) { /* ignora: a bridge pode já estar fechando */ }
        })();
        reg.fechando.set(id, fecha);
        fecha.then(() => { if (reg.fechando.get(id) === fecha) reg.fechando.delete(id); });
        return espera(fecha, limiteMs);
    }

    /** Fecha o servidor de verdade (em segundo plano se passar do limite). */
    function encerra(reg, limiteMs) {
        if (!reg.fechamento) {
            reg.encerrando = true;
            clearTimeout(reg.timerFechar);
            clearTimeout(reg.timerStart);
            for (const item of reg.endpoints.values()) clearTimeout(item.timer);
            reg.endpoints.clear();
            reg.fechamento = (async () => {
                try { await reg.ready; } catch (e) { /* nunca chegou a existir */ }
                try { if (reg.server) await reg.server.close(); } catch (e) { /* ignora */ }
                reg.online = false;
                if (servidores.get(reg.id) === reg) servidores.delete(reg.id);
            })();
        }
        return espera(reg.fechamento, limiteMs);
    }

    async function cria(reg, anterior) {
        // Mesma bridge com outra porta (ou recriada após erro): espera a anterior sair para liberar porta e dados.
        if (anterior) await encerra(anterior, 30000);
        const trava = limpaTravaAntiga(path.join(pastaBase, reg.id));
        if (trava && trava.removida) {
            registra(reg, `Trava antiga removida (PID ${trava.pid || "desconhecido"}): o Node-RED anterior não fechou a bridge`);
            if (reg.dono) reg.dono.warn("[converge-alexa] trava de dados antiga removida; a bridge segue normalmente");
        }
        reg.server = await ServerNode.create({
            id: reg.id,
            network: { port: reg.port },
            productDescription: { name: reg.label, deviceType: AggregatorEndpoint.deviceType },
            basicInformation: {
                vendorName: "Converge Digital",
                vendorId: VendorId(0xfff1), // ID de teste do Matter (não certificado)
                productId: 0x8000,
                productName: "Converge Alexa Bridge",
                productLabel: "Alexa Bridge",
                nodeLabel: reg.label.slice(0, 32),
                serialNumber: reg.serial,
                uniqueId: reg.serial + "-U",
                hardwareVersion: 1,
                softwareVersion: 200,
                softwareVersionString: "0.3.1",
            },
        });
        reg.aggregator = new Endpoint(AggregatorEndpoint, { id: "aggregator" });
        await reg.server.add(reg.aggregator);

        try {
            reg.server.lifecycle.commissioned.on(() => { registra(reg, "Pareada com um controlador (Alexa)"); avisa(reg); });
            reg.server.lifecycle.decommissioned.on(() => { registra(reg, "Pareamento removido"); avisa(reg); });
            reg.server.lifecycle.online.on(() => { reg.online = true; registra(reg, "Bridge online na rede"); avisa(reg); });
            reg.server.lifecycle.offline.on(() => { reg.online = false; avisa(reg); });
        } catch (e) { /* eventos de ciclo de vida indisponíveis */ }
        try {
            reg.server.events.sessions.opened.on(() => registra(reg, "Sessão segura aberta por um controlador"));
        } catch (e) { /* opcional */ }

        // Espera os nós de dispositivo se registrarem antes de anunciar na rede.
        reg.timerStart = setTimeout(() => {
            if (reg.encerrando) return;
            // Duas bridges deste Node-RED na mesma porta: a segunda não inicia e diz o motivo com clareza.
            for (const outro of servidores.values()) {
                if (outro === reg) break; // só os criados antes deste
                if (outro.port === reg.port && !outro.encerrando) {
                    return falha(reg, "ERRO: ", `A porta UDP ${reg.port} já é usada pela bridge "${outro.label}" deste Node-RED. ` +
                        "Dê uma porta diferente a esta bridge ou apague a bridge que não é mais usada.");
                }
            }
            reg.server.start().catch(e => falha(reg, "ERRO ao iniciar: ", e));
        }, 2000);
    }

    function ConvergeBridge(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.port = parseInt(config.port, 10) || 5540;
        node.label = config.name || "Converge";
        node.closing = false;
        node.users = new Set();   // nós de dispositivo, para atualizar o status deles
        bridges.set(node.id, node);

        const idMatter = "bridge-" + node.id.replace(/[^a-zA-Z0-9]/g, "");
        let reg = servidores.get(idMatter);
        const reaproveita = !!reg && !reg.encerrando && !reg.erro && reg.port === node.port;
        if (reaproveita) {
            clearTimeout(reg.timerFechar);
            reg.timerFechar = null;
        } else {
            const anterior = reg;
            reg = {
                id: idMatter, port: node.port, label: node.label,
                serial: "CVG-" + node.id.replace(/[^a-zA-Z0-9]/g, "").slice(0, 12),
                server: null, aggregator: null, online: false, erro: null,
                log: anterior ? anterior.log : [], fechando: new Map(), endpoints: new Map(),
                dono: node, timerFechar: null, timerStart: null, encerrando: false, fechamento: null, ready: null,
            };
            servidores.set(idMatter, reg);
            reg.ready = cria(reg, anterior).catch(e => { falha(reg, "ERRO ao criar a bridge: ", e); throw e; });
            reg.ready.catch(() => { /* já tratado acima */ });
        }
        reg.dono = node;
        node.reg = reg;
        node.ready = reg.ready;
        for (const [nome, campo] of [["online", "online"], ["erro", "erro"], ["server", "server"], ["aggregator", "aggregator"], ["log_", "log"]]) {
            Object.defineProperty(node, nome, { get: () => reg[campo], enumerable: false, configurable: true });
        }
        node.registra = texto => registra(reg, texto);
        node.avisaUsuarios = () => avisa(reg);

        if (reaproveita) {
            registra(reg, "Deploy: bridge mantida no ar");
            if (reg.label !== node.label) {
                reg.label = node.label;
                reg.ready.then(() => reg.server.set({ basicInformation: { nodeLabel: node.label.slice(0, 32) } })).catch(() => {});
            }
        }

        node.commissioned = function () {
            try { return !!(reg.server && reg.server.lifecycle.isCommissioned); } catch (e) { return false; }
        };

        /**
         * Entrega o dispositivo Matter do nó. Num deploy, o dispositivo que já existe (mesmo id e mesma
         * configuração Matter) é reaproveitado: ele não sai da bridge, então a Alexa e os outros controladores
         * não o veem sumir e voltar. Só é recriado quando a configuração Matter muda (ex.: outro tipo).
         */
        node.adota = async function (id, assinatura, fabrica, nome) {
            await reg.ready;
            let item = reg.endpoints.get(id);
            if (item) {
                clearTimeout(item.timer);
                item.timer = null;
                if (item.assinatura === assinatura) {
                    await item.pronto;
                    if (nome && item.nome !== nome) {
                        item.nome = nome;
                        try { await item.ep.set({ bridgedDeviceBasicInformation: { nodeLabel: String(nome).slice(0, 32) } }); } catch (e) { /* rótulo é cosmético */ }
                    }
                    return { ep: item.ep, reaproveitado: true };
                }
                // Tipo Matter mudou: o dispositivo antigo sai de vez (com os dados dele) e entra um novo.
                await fechaItem(reg, id, item, true, 20000);
            }
            const ep = fabrica();
            item = { ep, assinatura, nome, timer: null, pronto: null };
            reg.endpoints.set(id, item);
            item.pronto = (async () => {
                const pendente = reg.fechando.get(id);
                if (pendente) await espera(pendente, 20000);
                await reg.aggregator.add(ep);
            })();
            try { await item.pronto; }
            catch (e) { if (reg.endpoints.get(id) === item) reg.endpoints.delete(id); throw e; }
            return { ep, reaproveitado: false };
        };

        /**
         * O nó fechou. Se foi excluído do fluxo, o dispositivo sai da bridge agora. Se foi só um deploy,
         * fica vivo aguardando a nova instância do nó; se ninguém o assumir em 5 s (nó desativado), sai.
         */
        node.libera = function (id, excluido) {
            const item = reg.endpoints.get(id);
            if (!item) return Promise.resolve();
            if (excluido) return fechaItem(reg, id, item, true, 4000);
            clearTimeout(item.timer);
            item.timer = setTimeout(() => { if (reg.endpoints.get(id) === item) fechaItem(reg, id, item, false, 20000); }, 5000);
            return Promise.resolve();
        };

        node.infoPareamento = function () {
            if (!reg.server) return {};
            try {
                const c = reg.server.state.commissioning.pairingCodes;
                return { manual: c.manualPairingCode, qr: c.qrPairingCode };
            } catch (e) { return {}; }
        };

        node.reset = async function () {
            await reg.ready;
            registra(reg, "Reset de pareamento solicitado");
            await reg.server.erase();
            registra(reg, "Pareamento apagado");
            if (!node.closing && !reg.server.lifecycle.isOnline) await reg.server.start();
        };

        node.on("close", function (removed, done) {
            node.closing = true;
            bridges.delete(node.id);
            if (reg.dono === node) reg.dono = null;
            if (removed) {
                // Bridge excluída ou desativada: fecha de verdade (em segundo plano se passar de 8 s).
                encerra(reg, 8000).then(() => done(), () => done());
                return;
            }
            // Deploy ou desligamento do Node-RED: não fecha. Num deploy, a nova instância assume o servidor
            // em instantes. Se ninguém assumir em 5 s, fecha em segundo plano.
            reg.timerFechar = setTimeout(() => { if (!reg.dono) encerra(reg, 30000); }, 5000);
            done();
        });
    }
    RED.nodes.registerType("converge-bridge", ConvergeBridge);

    function traduzErro(e) {
        const txt = (e && (e.cause && e.cause.message || e.message)) || String(e);
        let all = String(e && e.stack || "") + " " + txt;
        if (/locked by|StorageLock/i.test(all)) return "Os dados da bridge estão travados por outro processo (" + txt + "). Há outro Node-RED rodando com a mesma pasta?";
        if (/EAFNOSUPPORT/.test(all)) return "O sistema está sem suporte a IPv6. O Matter não funciona sem IPv6 (veja 'Testar rede').";
        if (/EADDRINUSE|address-in-use|already in use/.test(all)) return "Porta UDP já em uso por outro programa (outra bridge Matter?). Troque a porta desta bridge.";
        if (/EACCES/.test(all)) return "Sem permissão para abrir a porta de rede.";
        return txt;
    }

    // ---------- Rotas de administração (usadas pelo editor) ----------
    const perm = RED.auth.needsPermission("converge-bridge.read");
    const permW = RED.auth.needsPermission("converge-bridge.write");

    RED.httpAdmin.get("/converge-alexa/:id/status", perm, async function (req, res) {
        const b = bridges.get(req.params.id);
        if (!b) return res.json({ implantada: false });
        const cod = b.infoPareamento();
        let qrSvg = "";
        if (cod.qr && !b.commissioned()) {
            try { qrSvg = await QRCode.toString(cod.qr, { type: "svg", margin: 1, width: 180 }); } catch (e) { /* sem QR */ }
        }
        let fabrics = 0;
        try { fabrics = Object.keys(b.server.state.commissioning.fabrics || {}).length; } catch (e) { /* ignora */ }
        res.json({
            implantada: true,
            online: b.online,
            pareada: b.commissioned(),
            controladores: fabrics,
            erro: b.erro,
            porta: b.port,
            codigoManual: cod.manual || "",
            codigoQr: cod.qr || "",
            qrSvg,
            dispositivos: b.users.size,
            eventos: b.log_,
        });
    });

    RED.httpAdmin.get("/converge-alexa/:id/netcheck", perm, async function (req, res) {
        const b = bridges.get(req.params.id);
        const port = b ? b.port : parseInt(req.query.port, 10) || 5540;
        try { res.json(await netcheck.run({ port, bridgeOnline: !!(b && b.online) })); }
        catch (e) { res.status(500).json({ erro: String(e) }); }
    });

    RED.httpAdmin.post("/converge-alexa/:id/reset", permW, async function (req, res) {
        const b = bridges.get(req.params.id);
        if (!b) return res.status(404).json({ erro: "Bridge não implantada" });
        try { await b.reset(); res.json({ ok: true }); }
        catch (e) { res.status(500).json({ erro: traduzErro(e) }); }
    });
};
