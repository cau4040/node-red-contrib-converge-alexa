"use strict";
const { guarda, recupera, ouve, desliga, aplicaMapa, validaMapa, envia, reverso, leJson, detalhe, infoBridged, idSeguro, status, local, ehLocal } = require("../lib/comum");

module.exports = function (RED) {
    const { Endpoint } = require("@matter/main");
    const { BridgedDeviceBasicInformationServer, WindowCoveringServer } = require("@matter/main/behaviors");
    const { WindowCoveringDevice } = require("@matter/main/devices");

    // Liga o comportamento Matter (uma classe) ao nó do Node-RED dono de cada dispositivo.
    const donos = new Map(); // id do endpoint -> nó

    const LiftServer = WindowCoveringServer.with("Lift", "PositionAwareLift");
    class CortinaServer extends LiftServer {
        // direction: 0 = abrir, 1 = fechar; targetPercent100ths: 0 = aberta, 10000 = fechada
        async handleMovement(type, reversed, direction, targetPercent100ths) {
            const dono = donos.get(this.endpoint.id);
            if (dono) setImmediate(() => dono.comandoMatter(direction, targetPercent100ths));
        }
        async handleStopMovement() {
            const dono = donos.get(this.endpoint.id);
            if (dono) setImmediate(() => dono.paraMatter());
        }
    }

    function ConvergeCortina(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const bridge = RED.nodes.getNode(config.bridge);
        node.nome = config.name || "Cortina";
        node.modo = config.modo === "tempo" ? "tempo" : "direto";
        node.tempoAbrir = Math.max(1, Number(config.tempoAbrir) || 20);   // segundos, curso completo
        node.tempoFechar = Math.max(1, Number(config.tempoFechar) || node.tempoAbrir);
        node.pausaMs = config.pausaMs === undefined || config.pausaMs === "" ? 1000 : Math.max(0, Number(config.pausaMs) || 0);
        node.inverter = config.inverter === true || config.inverter === "true";
        node.mapa = leJson(node, config.mapa, "Mapa");
        validaMapa(node, false); // uma string por comando
        node.passa = config.passa === true || config.passa === "true"; // entrada também gera saída
        let ultimaDirecao = "OPEN";
        node.endpoint = null;

        // Posição lógica em "% aberta": 100 = totalmente aberta, 0 = fechada.
        const ctx = node.context();
        let pos = Number(recupera(node, ctx, "pos"));
        if (isNaN(pos)) pos = 0;
        let mov = null; // movimento temporizado em curso

        // Matter: 0 = aberta, 10000 = fechada. "inverter" troca o sentido (peculiaridade da Alexa).
        const paraAberta = m100 => { const a = 100 - m100 / 100; return node.inverter ? 100 - a : a; };
        const paraMatter = aberta => { const a = node.inverter ? 100 - aberta : aberta; return Math.round((100 - a) * 100); };

        node.atualizaStatus = () => status(node, bridge, `${Math.round(pos)}% aberta${mov ? " (movendo)" : ""}`);

        if (!bridge) { node.atualizaStatus(); return; }
        bridge.users.add(node);

        function saida(payload, extra) {
            const msg = Object.assign({ topic: node.nome, payload, position: Math.round(pos) }, extra || {});
            let chaves;
            if (typeof payload === "number") chaves = [String(payload), "%"];
            else if (payload === "STOP") chaves = [ultimaDirecao === "OPEN" ? "STOP_OPEN" : "STOP_CLOSE", "STOP"];
            else { chaves = [payload]; ultimaDirecao = payload; }
            const v = typeof payload === "number" ? payload : (msg.target !== undefined ? msg.target : Math.round(pos));
            aplicaMapa(node, msg, chaves, { v, inv: 100 - v, v255: Math.round(v * 2.55) });
            bridge.registra(`Comando: ${node.nome} -> ${payload}`);
            envia(node, msg);
        }

        async function publicaPosicao(alvo) {
            if (!node.endpoint) return;
            const atual = paraMatter(pos);
            const destino = alvo === undefined ? atual : paraMatter(alvo);
            try {
                await local(node, () => node.endpoint.set({
                    windowCovering: {
                        currentPositionLiftPercent100ths: atual,
                        targetPositionLiftPercent100ths: destino,
                    },
                }));
            } catch (e) { node.warn("Falha ao atualizar a posição Matter: " + e.message); }
        }

        let pausa = null; // inversão aguardando a pausa de segurança
        function cancelaMovimento() {
            if (pausa) { clearTimeout(pausa.timer); pausa = null; }
            if (!mov) return;
            clearInterval(mov.tick);
            clearTimeout(mov.fim);
            mov = null;
        }

        function posicaoEstimada() {
            if (!mov) return pos;
            const f = Math.min(1, (Date.now() - mov.inicio) / mov.duracao);
            return mov.de + (mov.para - mov.de) * f;
        }

        function iniciaTemporizado(alvo, comando) {
            // A Alexa costuma mandar o mesmo pedido duas vezes (ex.: "fechar" + "posição 0%").
            // Se já está indo para esse alvo, não reinicia nem repete a saída.
            if (mov && Math.abs(mov.para - alvo) < 1) return;
            if (pausa && pausa.alvo === alvo) return;
            const estavaAbrindo = mov ? mov.para > mov.de : null;
            pos = posicaoEstimada();
            cancelaMovimento();
            // Inversão com o motor em movimento: para o sentido atual, espera a pausa e só então aciona o outro.
            if (estavaAbrindo !== null && Math.abs(alvo - pos) >= 1 && estavaAbrindo !== (alvo > pos)) {
                guarda(node, ctx, "pos", pos);
                saida("STOP", { target: Math.round(alvo) });
                pausa = { alvo, timer: setTimeout(() => { pausa = null; iniciaTemporizado(alvo, comando); }, node.pausaMs) };
                publicaPosicao(alvo);
                node.atualizaStatus();
                return;
            }
            let delta = alvo - pos;
            if (Math.abs(delta) < 1) {
                // Já "está" no destino. Para abrir/fechar totalmente, refaz o curso inteiro: sem feedback,
                // a cortina pode ter sido movida por outro controle e a posição estimada estar errada.
                if (alvo === 100 || alvo === 0) { pos = alvo === 100 ? 0 : 100; delta = alvo - pos; }
                else { pos = alvo; guarda(node, ctx, "pos", pos); publicaPosicao(); node.atualizaStatus(); return; }
            }
            const abrindo = delta > 0;
            const curso = (abrindo ? node.tempoAbrir : node.tempoFechar) * 1000;
            const duracao = Math.abs(delta) / 100 * curso;
            mov = { de: pos, para: alvo, inicio: Date.now(), duracao };
            saida(abrindo ? "OPEN" : "CLOSE", { target: Math.round(alvo), duration: Math.round(duracao) });
            publicaPosicao(alvo);
            mov.tick = setInterval(() => { pos = posicaoEstimada(); publicaPosicao(alvo); node.atualizaStatus(); }, 1000);
            mov.fim = setTimeout(() => {
                cancelaMovimento();
                pos = alvo;
                guarda(node, ctx, "pos", pos);
                saida("STOP", { target: Math.round(alvo) });
                publicaPosicao();
                node.atualizaStatus();
            }, duracao);
            node.atualizaStatus();
        }

        // Chamado pelo comportamento Matter quando a Alexa manda abrir/fechar/posição.
        node.comandoMatter = function (direction, target100ths) {
            // O matter.js informa a posição alvo sempre que ela existe; a direção só decide quando não há alvo.
            let alvo;
            if (target100ths !== undefined && target100ths !== null) alvo = paraAberta(target100ths);
            else if (direction === 0) alvo = node.inverter ? 0 : 100;
            else alvo = node.inverter ? 100 : 0;
            node.executa(alvo);
        };

        /** Leva a cortina até "alvo" (% aberta), como um comando: usado pela Alexa e pela entrada repassada. */
        node.executa = function (alvo) {
            alvo = Math.min(100, Math.max(0, Math.round(alvo)));
            const comando = alvo === 100 ? "OPEN" : alvo === 0 ? "CLOSE" : alvo;

            if (node.modo === "tempo") return iniciaTemporizado(alvo, comando);

            // Modo direto: repassa o comando; a posição real pode vir depois pela entrada.
            const agora = Date.now();
            if (node._ultimo && node._ultimo.comando === comando && agora - node._ultimo.quando < 2000) return; // pedido repetido pela Alexa
            node._ultimo = { comando, quando: agora };
            pos = alvo;
            guarda(node, ctx, "pos", pos);
            saida(comando);
            publicaPosicao();
            node.atualizaStatus();
        };

        node.paraMatter = function () {
            if (node.modo === "tempo") {
                pos = posicaoEstimada();
                cancelaMovimento();
                guarda(node, ctx, "pos", pos);
            }
            saida("STOP");
            publicaPosicao();
            node.atualizaStatus();
        };

        (async () => {
            const Tipo = WindowCoveringDevice.with(BridgedDeviceBasicInformationServer, CortinaServer);
            const id = idSeguro(node.id);
            donos.set(id, node);
            const { ep } = await bridge.adota(id, "cortina", () => new Endpoint(Tipo, {
                id,
                bridgedDeviceBasicInformation: infoBridged(node.nome, node.id),
                windowCovering: {
                    type: 4,           // cortina (drapery)
                    endProductType: 16, // cortina central
                    currentPositionLiftPercent100ths: paraMatter(pos),
                    targetPositionLiftPercent100ths: paraMatter(pos),
                },
            }), node.nome);
            if (node.fechado) { bridge.libera(ep.id, false); return; }
            node.endpoint = ep;
            await publicaPosicao();
            node.atualizaStatus();
        })().catch(e => {
            if (bridge.erro) { node.error("A bridge não iniciou: " + bridge.erro); node.status({ fill: "red", shape: "dot", text: "bridge com erro" }); return; }
            node.error("Não foi possível criar o dispositivo Matter: " + detalhe(e));
            node.status({ fill: "red", shape: "dot", text: "erro ao criar" });
        });

        // Entrada: feedback da posição real (0-100 % aberta) ou "OPEN"/"CLOSE"/"STOP" vindos de outro controle.
        // Com "entrada passa para a saída", a entrada é executada como um comando (inclusive o curso temporizado).
        node.on("input", function (msg, send, done) {
            const p = reverso(node, msg.payload);
            if (node.passa) {
                if (typeof p === "number" || (typeof p === "string" && p.trim() !== "" && !isNaN(Number(p)))) node.executa(Number(p));
                else if (/^(open|aberta|abrir)$/i.test(String(p))) node.executa(100);
                else if (/^(close|closed|fechada|fechar)$/i.test(String(p))) node.executa(0);
                else if (/^(stop|stop_open|stop_close|parar)$/i.test(String(p))) node.paraMatter();
                return done && done();
            }
            if (typeof p === "number" || (typeof p === "string" && p.trim() !== "" && !isNaN(Number(p)))) {
                cancelaMovimento();
                pos = Math.min(100, Math.max(0, Number(p)));
            } else if (/^(open|aberta|abrir)$/i.test(String(p))) { cancelaMovimento(); pos = 100; }
            else if (/^(close|closed|fechada|fechar)$/i.test(String(p))) { cancelaMovimento(); pos = 0; }
            else if (/^(stop|stop_open|stop_close|parar)$/i.test(String(p))) { pos = posicaoEstimada(); cancelaMovimento(); }
            else return done && done();
            guarda(node, ctx, "pos", pos);
            node.atualizaStatus();
            publicaPosicao().then(() => done && done());
        });

        node.on("close", function (removed, done) {
            node.fechado = true;
            if (mov) { pos = posicaoEstimada(); guarda(node, ctx, "pos", pos); }
            cancelaMovimento();
            bridge.users.delete(node);
            donos.delete(idSeguro(node.id));
            if (node.endpoint) bridge.libera(node.endpoint.id, removed).then(() => done(), () => done());
            else done();
        });
    }
    RED.nodes.registerType("converge-cortina", ConvergeCortina);
};
