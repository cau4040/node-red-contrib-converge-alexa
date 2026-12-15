"use strict";
const { guarda, recupera, ouve, desliga, aplicaMapa, validaMapa, envia, reverso, leJson, detalhe, infoBridged, idSeguro, status, local, ehLocal } = require("../lib/comum");

const { donos, comComandos, juntador } = require("../lib/comandos");

module.exports = function (RED) {
    const { Endpoint } = require("@matter/main");
    const { BridgedDeviceBasicInformationServer } = require("@matter/main/behaviors");
    const { OnOffPlugInUnitDevice, DimmableLightDevice } = require("@matter/main/devices");

    const Tomada = comComandos(OnOffPlugInUnitDevice, false).with(BridgedDeviceBasicInformationServer);
    const Dimmer = comComandos(DimmableLightDevice, true).with(BridgedDeviceBasicInformationServer);

    function ConvergeTv(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const bridge = RED.nodes.getNode(config.bridge);
        node.nome = config.name || "TV";
        node.nomeVolume = (config.nomeVolume || "").trim();
        node.apps = Array.isArray(config.apps) ? config.apps.filter(a => a && a.nome) : [];
        node.endpoints = [];
        node.mapa = leJson(node, config.mapa, "Mapa");
        validaMapa(node, false); // uma string por comando
        node.passa = config.passa === true || config.passa === "true"; // entrada também gera saída

        const ctx = node.context();
        node.estado = Object.assign({ power: "OFF", volume: 20 }, recupera(node, ctx, "estado") || {});

        node.atualizaStatus = () => status(node, bridge, `${node.estado.power} vol ${node.estado.volume}%`);
        if (!bridge) { node.atualizaStatus(); return; }
        bridge.users.add(node);

        function saida(topic, payload, extra) {
            const msg = Object.assign({ topic, payload, device: node.nome, state: Object.assign({}, node.estado) }, extra || {});
            let chaves = [];
            if (topic === "power") chaves = [payload];
            else if (topic === "volume") chaves = ["VOL" + payload, "VOL"];
            else if (topic === "mute") chaves = [payload === "ON" ? "MUTE" : "UNMUTE"];
            const v = node.estado.volume;
            aplicaMapa(node, msg, chaves, { v, inv: 100 - v, v255: Math.round(v * 2.55) });
            guarda(node, ctx, "estado", node.estado);
            bridge.registra(`Comando: ${node.nome} ${topic} -> ${payload}`);
            node.atualizaStatus();
            envia(node, msg);
        }

        const pctDeNivel = n => Math.max(0, Math.min(100, Math.round((n / 254) * 100)));
        const nivelDePct = p => Math.max(1, Math.min(254, Math.round((p / 100) * 254)));

        async function cria(Tipo, sufixo, nome, inicial) {
            const id = idSeguro(node.id) + sufixo;
            const { ep } = await bridge.adota(id, "tv-" + sufixo.slice(0, 2), () => new Endpoint(Tipo, Object.assign({
                id,
                bridgedDeviceBasicInformation: infoBridged(nome, node.id + sufixo),
            }, inicial || {})), nome);
            node.endpoints.push(ep);
            return ep;
        }

        (async () => {
            // 1) Liga/desliga: "Alexa, ligar TV sala"
            node.epPower = await cria(Tomada, "pw", node.nome, { onOff: { onOff: node.estado.power === "ON" } });
            await local(node.epPower, () => node.epPower.set({ onOff: { onOff: node.estado.power === "ON" } }));
            // Comando (mesmo repetido) e mudança de estado chegam quase juntos: o juntador emite uma vez só.
            const junta = node.junta = juntador(300, (chave, valor) => {
                if (chave === "power") { node.estado.power = valor; saida("power", valor); }
                else if (chave === "volume") { node.estado.volume = valor; saida("volume", valor); }
                else if (chave === "mute") saida("mute", valor);
                else if (chave.startsWith("app")) saida("app", valor.nome, { code: valor.valor }); // payload = nome falado, code = valor da tabela
            });
            donos.set(node.epPower.id, (tipo, valor) => { if (tipo === "power") junta("power", valor); });
            ouve(node, node.epPower.events.onOff.onOff$Changed, v => {
                if (ehLocal(node.epPower)) return;
                junta("power", v ? "ON" : "OFF");
            });

            // 2) Volume como dimmer: "Alexa, volume sala em 40%"
            if (node.nomeVolume) {
                node.epVol = await cria(Dimmer, "vl", node.nomeVolume, {
                    onOff: { onOff: true },
                    levelControl: { currentLevel: nivelDePct(node.estado.volume), minLevel: 1, maxLevel: 254 },
                });
                await local(node.epVol, () => node.epVol.set({ onOff: { onOff: true }, levelControl: { currentLevel: nivelDePct(node.estado.volume) } }));
                donos.set(node.epVol.id, (tipo, valor) => {
                    if (tipo === "level") { if (valor !== null && valor !== undefined) junta("volume", pctDeNivel(valor)); }
                    else junta("mute", valor === "ON" ? "OFF" : "ON"); // "desligar volume" = mudo
                });
                ouve(node, node.epVol.events.levelControl.currentLevel$Changed, v => {
                    if (ehLocal(node.epVol) || v === null) return;
                    junta("volume", pctDeNivel(v));
                });
                // "desligar volume" = mudo; "ligar volume" = tira o mudo
                ouve(node, node.epVol.events.onOff.onOff$Changed, v => {
                    if (ehLocal(node.epVol)) return;
                    junta("mute", v ? "OFF" : "ON");
                });
            }

            // 3) Um dispositivo momentâneo por app: "Alexa, ligar Netflix sala" (ou rotina com a frase exata)
            for (let i = 0; i < node.apps.length; i++) {
                const app = node.apps[i];
                const valor = app.valor === undefined || app.valor === "" ? app.nome : app.valor;
                const ep = await cria(Tomada, "ap" + i, app.nome, { onOff: { onOff: false } });
                await local(ep, () => ep.set({ onOff: { onOff: false } }));
                donos.set(ep.id, (tipo, v) => { if (tipo === "power" && v === "ON") junta("app" + i, { nome: app.nome, valor }); });
                ouve(node, ep.events.onOff.onOff$Changed, v => {
                    if (ehLocal(ep) || !v) return;
                    junta("app" + i, { nome: app.nome, valor });
                    // volta para desligado, para o próximo "ligar" sempre gerar comando
                    setTimeout(() => {
                        if (node.fechado) return;
                        local(ep, () => ep.set({ onOff: { onOff: false } })).catch(() => {});
                    }, 1000);
                });
            }
            if (node.fechado) { for (const ep of node.endpoints) bridge.libera(ep.id, false); return; }
            node.atualizaStatus();
        })().catch(e => {
            if (bridge.erro) { node.error("A bridge não iniciou: " + bridge.erro); node.status({ fill: "red", shape: "dot", text: "bridge com erro" }); return; }
            node.error("Não foi possível criar os dispositivos Matter: " + detalhe(e));
            node.status({ fill: "red", shape: "dot", text: "erro ao criar" });
        });

        // Entrada: feedback. topic "power" (ON/OFF) ou "volume" (0-100); ou payload {power, volume}.
        node.on("input", function (msg, send, done) {
            const p = reverso(node, msg.payload);
            const tarefas = [];
            const ligado = v => /^(on|true|1|ligado)$/i.test(String(v));
            let power, volume;
            if (p && typeof p === "object") { power = p.power; volume = p.volume; }
            else if (msg.topic === "volume") volume = p;
            else if (msg.topic === "mute" || msg.topic === "app") { /* tratados só quando a entrada é repassada */ }
            else if (msg.topic === "power" || typeof p === "string" || typeof p === "boolean") power = p;
            if (power !== undefined && node.epPower) {
                node.estado.power = ligado(power) ? "ON" : "OFF";
                tarefas.push(local(node.epPower, () => node.epPower.set({ onOff: { onOff: node.estado.power === "ON" } })));
            }
            if (volume !== undefined && !isNaN(Number(volume))) {
                node.estado.volume = Math.max(0, Math.min(100, Math.round(Number(volume))));
                if (node.epVol) tarefas.push(local(node.epVol, () => node.epVol.set({ levelControl: { currentLevel: nivelDePct(node.estado.volume) } })));
            }
            guarda(node, ctx, "estado", node.estado);
            node.atualizaStatus();
            Promise.all(tarefas).catch(e => node.warn("Falha no feedback: " + e.message)).then(() => {
                if (node.passa) {
                    // Entrada repassada: sai como se fosse um comando.
                    if (power !== undefined) saida("power", node.estado.power);
                    if (volume !== undefined && !isNaN(Number(volume))) saida("volume", node.estado.volume);
                    if (msg.topic === "mute") saida("mute", ligado(p) ? "ON" : "OFF");
                    if (msg.topic === "app") {
                        const app = node.apps.find(a => a.nome === p || a.valor === p);
                        if (app) saida("app", app.nome, { code: app.valor === undefined || app.valor === "" ? app.nome : app.valor });
                    }
                }
                done && done();
            });
        });

        node.on("close", function (removed, done) {
            node.fechado = true;
            if (node.junta) node.junta.cancela();
            for (const ep of node.endpoints) donos.delete(ep.id);
            bridge.users.delete(node);
            desliga(node);
            Promise.all(node.endpoints.map(ep => bridge.libera(ep.id, removed))).then(() => done(), () => done());
        });
    }
    RED.nodes.registerType("converge-tv", ConvergeTv);
};
