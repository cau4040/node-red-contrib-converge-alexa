"use strict";
const { guarda, recupera, ouve, desliga, aplicaMapa, validaMapa, envia, reverso, detalhe, infoBridged, idSeguro, leJson, status, local, ehLocal } = require("../lib/comum");

const { donos, comComandos } = require("../lib/comandos");

module.exports = function (RED) {
    const { Endpoint } = require("@matter/main");
    const { BridgedDeviceBasicInformationServer, ThermostatServer } = require("@matter/main/behaviors");
    const { RoomAirConditionerDevice, ThermostatDevice } = require("@matter/main/devices");

    const MODO_OFF = 0, MODO_FRIO = 3;

    function ConvergeAr(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const bridge = RED.nodes.getNode(config.bridge);
        node.nome = config.name || "Ar";
        node.min = Number(config.min) || 17;
        node.max = Number(config.max) || 30;
        node.limite = config.limite === "" || config.limite === undefined ? 25 : Number(config.limite);
        node.usaQuente = config.usaQuente !== false && config.usaQuente !== "false";
        node.tempLiga = config.tempLiga !== false && config.tempLiga !== "false";
        node.tipo = config.tipo === "termostato" ? "termostato" : "ac";
        node.mapa = leJson(node, config.mapa, "Mapa");
        validaMapa(node, false); // uma string por comando
        node.passa = config.passa === true || config.passa === "true"; // entrada também gera saída
        node.janela = 300; // ms para juntar "ligar" + "temperatura" num único comando

        // Estado lógico do aparelho
        const ctx = node.context();
        const salvo = recupera(node, ctx, "estado") || {};
        node.estado = {
            power: salvo.power === "ON" ? "ON" : "OFF",
            temp: clamp(Number(salvo.temp) || 23),
        };
        node.endpoint = null;
        const ambienteSalvo = recupera(node, ctx, "ambiente");
        if (typeof ambienteSalvo === "number") node.tempAmbiente = ambienteSalvo;

        function clamp(t) { return Math.min(node.max, Math.max(node.min, Math.round(t))); }
        function modoDe(t) { return node.usaQuente && t > node.limite ? "quente" : "frio"; }
        function estadoCompleto() { return { power: node.estado.power, temp: node.estado.temp, mode: modoDe(node.estado.temp) }; }

        node.atualizaStatus = () => status(node, bridge, `${node.estado.power} ${node.estado.temp}°`);

        if (!bridge) { node.atualizaStatus(); return; }
        bridge.users.add(node);

        // ---- Saída: junta eventos próximos (Alexa manda "ligar" e "temperatura" separados) ----
        let pend = null, timer = null;
        function agenda(tipo, valor) {
            pend = pend || {};
            pend[tipo] = valor;
            clearTimeout(timer);
            timer = setTimeout(emite, node.janela);
        }
        function emite() {
            const p = pend; pend = null;
            if (!p) return;
            let payload;
            if (p.temp !== undefined) {
                node.estado.temp = p.temp;
                if (p.power !== undefined) node.estado.power = p.power;
                else if (node.tempLiga && node.estado.power === "OFF") { node.estado.power = "ON"; sincronizaMatter(); }
                payload = node.estado.power === "OFF" && p.power === "OFF" ? "OFF" : p.temp;
            } else {
                node.estado.power = p.power;
                payload = p.power;
            }
            publica(payload, "Comando");
        }
        /** Monta e envia a mensagem de saída (comando da Alexa ou entrada repassada). */
        function publica(payload, origem) {
            guarda(node, ctx, "estado", node.estado);
            const est = estadoCompleto();
            const msg = { topic: node.nome, payload, mode: est.mode, state: est };
            aplicaMapa(node, msg, [String(payload)], { v: est.temp });
            bridge.registra(`${origem}: ${node.nome} -> ${payload}`);
            node.atualizaStatus();
            envia(node, msg);
        }

        // ---- Matter ----
        async function sincronizaMatter() {
            if (!node.endpoint) return;
            const ligado = node.estado.power === "ON";
            const mudanca = {
                thermostat: {
                    occupiedCoolingSetpoint: node.estado.temp * 100,
                    systemMode: ligado ? MODO_FRIO : MODO_OFF,
                },
            };
            // Temperatura ambiente: a do sensor, se houver; senão espelha a temperatura pedida.
            // localTemperature é gravada diretamente: o matter.js nem sempre a deriva da leitura externa,
            // e sem ela os aplicativos mostram "--" ou "NaN".
            const ambiente = Math.round((node.tempAmbiente === undefined ? node.estado.temp : node.tempAmbiente) * 100);
            mudanca.thermostat.externalMeasuredIndoorTemperature = ambiente;
            mudanca.thermostat.localTemperature = ambiente;
            if (node.tipo === "ac") mudanca.onOff = { onOff: ligado };
            try { await local(node, () => node.endpoint.set(mudanca)); }
            catch (e) { node.warn("Falha ao atualizar o estado Matter: " + e.message); }
        }

        (async () => {
            const Base = node.tipo === "ac" ? comComandos(RoomAirConditionerDevice, false) : ThermostatDevice;
            const Tipo = Base.with(BridgedDeviceBasicInformationServer, ThermostatServer.with("Cooling"));
            const ligado = node.estado.power === "ON";
            const inicial = {
                id: idSeguro(node.id),
                bridgedDeviceBasicInformation: infoBridged(node.nome, node.id),
                thermostat: {
                    systemMode: ligado ? MODO_FRIO : MODO_OFF,
                    controlSequenceOfOperation: 0, // somente refrigeração (o modo quente é resolvido no nó)
                    absMinCoolSetpointLimit: node.min * 100,
                    absMaxCoolSetpointLimit: node.max * 100,
                    minCoolSetpointLimit: node.min * 100,
                    maxCoolSetpointLimit: node.max * 100,
                    occupiedCoolingSetpoint: node.estado.temp * 100,
                    externalMeasuredIndoorTemperature: node.estado.temp * 100,
                },
            };
            if (node.tipo === "ac") inicial.onOff = { onOff: ligado };
            const { ep } = await bridge.adota(inicial.id, "ar-" + node.tipo, () => new Endpoint(Tipo, inicial), node.nome);
            if (node.fechado) { bridge.libera(ep.id, false); return; }
            // A faixa de temperatura pode ter sido alterada no editor: atualiza sem recriar o dispositivo.
            try {
                await local(node, () => ep.set({ thermostat: {
                    absMinCoolSetpointLimit: node.min * 100, absMaxCoolSetpointLimit: node.max * 100,
                    minCoolSetpointLimit: node.min * 100, maxCoolSetpointLimit: node.max * 100,
                } }));
            } catch (e) { node.warn("Não foi possível atualizar a faixa de temperatura: " + detalhe(e)); }
            node.endpoint = ep;
            // O estado persistido pelo Matter pode diferir do contexto do nó: o contexto manda.
            await sincronizaMatter();

            ouve(node, ep.events.thermostat.occupiedCoolingSetpoint$Changed, v => {
                if (ehLocal(node)) return;
                agenda("temp", clamp(v / 100));
            });
            ouve(node, ep.events.thermostat.systemMode$Changed, v => {
                if (ehLocal(node)) return;
                agenda("power", v === MODO_OFF ? "OFF" : "ON");
                if (node.tipo === "ac") local(node, () => ep.set({ onOff: { onOff: v !== MODO_OFF } })).catch(() => {});
            });
            if (node.tipo === "ac") {
                // "ligar"/"desligar" repetidos (estado já igual) também geram saída
                donos.set(ep.id, (tipo, valor) => { if (tipo === "power") agenda("power", valor); });
                ouve(node, ep.events.onOff.onOff$Changed, v => {
                    if (ehLocal(node)) return;
                    agenda("power", v ? "ON" : "OFF");
                    local(node, () => ep.set({ thermostat: { systemMode: v ? MODO_FRIO : MODO_OFF } })).catch(() => {});
                });
            }
            node.atualizaStatus();
        })().catch(e => {
            if (bridge.erro) { node.error("A bridge não iniciou: " + bridge.erro); node.status({ fill: "red", shape: "dot", text: "bridge com erro" }); return; }
            node.error("Não foi possível criar o dispositivo Matter: " + detalhe(e));
            node.status({ fill: "red", shape: "dot", text: "erro ao criar" });
        });

        // ---- Entrada: atualiza o estado na Alexa. Com "entrada passa para a saída", também gera saída. ----
        node.on("input", function (msg, send, done) {
            let p = reverso(node, msg.payload);
            if (msg.topic === "temperature" || msg.topic === "ambiente") {
                const t = Number(p);
                if (!isNaN(t) && node.endpoint) {
                    node.tempAmbiente = t;
                    guarda(node, ctx, "ambiente", t);
                    local(node, () => node.endpoint.set({ thermostat: { externalMeasuredIndoorTemperature: Math.round(t * 100), localTemperature: Math.round(t * 100) } }))
                        .catch(e => node.warn("Temperatura ambiente inválida: " + e.message));
                }
                return done && done();
            }
            let veioTemp = false, veioPower = false;
            if (p && typeof p === "object") {
                if (p.power !== undefined) { node.estado.power = /^(on|true|1|ligado)$/i.test(String(p.power)) ? "ON" : "OFF"; veioPower = true; }
                if (p.temp !== undefined && !isNaN(Number(p.temp))) { node.estado.temp = clamp(Number(p.temp)); veioTemp = true; }
                if (!veioTemp && !veioPower) return done && done();
            } else if (typeof p === "number" || (typeof p === "string" && p.trim() !== "" && !isNaN(Number(p)))) {
                node.estado.temp = clamp(Number(p)); veioTemp = true;
            } else if (typeof p === "string" || typeof p === "boolean") {
                node.estado.power = /^(on|true|1|ligado)$/i.test(String(p)) ? "ON" : "OFF"; veioPower = true;
            } else {
                return done && done();
            }
            if (node.passa) {
                // Mesma regra dos comandos de voz: pedir temperatura com o ar desligado liga o ar.
                if (veioTemp && !veioPower && node.tempLiga) node.estado.power = "ON";
                const payload = veioTemp && node.estado.power === "ON" ? node.estado.temp : node.estado.power;
                sincronizaMatter().then(() => { publica(payload, "Entrada"); done && done(); });
                return;
            }
            guarda(node, ctx, "estado", node.estado);
            node.atualizaStatus();
            sincronizaMatter().then(() => done && done());
        });

        node.on("close", function (removed, done) {
            node.fechado = true;
            clearTimeout(timer);
            if (node.endpoint) donos.delete(node.endpoint.id);
            bridge.users.delete(node);
            desliga(node);
            if (node.endpoint) bridge.libera(node.endpoint.id, removed).then(() => done(), () => done());
            else done();
        });
    }
    RED.nodes.registerType("converge-ar", ConvergeAr);
};
