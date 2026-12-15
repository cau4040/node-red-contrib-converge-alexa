"use strict";
const { guarda, recupera, ouve, desliga, aplicaMapa, validaMapa, envia, leIntervalo, reverso, ligado, leJson, detalhe, infoBridged, idSeguro, status, local, ehLocal } = require("../lib/comum");

const { donos, comComandos } = require("../lib/comandos");

module.exports = function (RED) {
    const { Endpoint } = require("@matter/main");
    const { BridgedDeviceBasicInformationServer, OccupancySensingServer, SmokeCoAlarmServer } = require("@matter/main/behaviors");
    const dev = require("@matter/main/devices");

    const B = BridgedDeviceBasicInformationServer;
    // Tipos disponíveis no nó dinâmico.
    const TIPOS = {
        tomada:    { classe: () => comComandos(dev.OnOffPlugInUnitDevice, false).with(B), saida: true },
        // Genérico: on/off que aceita várias strings por comando no mapa, enviadas em sequência com intervalo
        generico:  { classe: () => comComandos(dev.OnOffPlugInUnitDevice, false).with(B), saida: true },
        luz:       { classe: () => comComandos(dev.OnOffLightDevice, false).with(B), saida: true },
        dimmer:    { classe: () => comComandos(dev.DimmableLightDevice, true).with(B), saida: true },
        porta:     { classe: () => dev.ContactSensorDevice.with(B), saida: false },
        movimento: { classe: () => dev.OccupancySensorDevice.with(B, OccupancySensingServer.with("PassiveInfrared")), saida: false },
        umidade:   { classe: () => dev.HumiditySensorDevice.with(B), saida: false },
        luminosidade: { classe: () => dev.LightSensorDevice.with(B), saida: false },
        temperatura: { classe: () => dev.TemperatureSensorDevice.with(B), saida: false },
        // Sensor genérico ativo/inativo (fumaça, gás, água...): o tipo Matter é escolhido no nó (config.sensorMatter)
        sensor:    { classe: null, saida: false },
    };
    // Como o sensor genérico aparece no Matter/Alexa
    const SENSOR_MATTER = {
        contato:   () => dev.ContactSensorDevice.with(B),
        vazamento: () => dev.WaterLeakDetectorDevice.with(B),
        fumaca:    () => dev.SmokeCoAlarmDevice.with(B, SmokeCoAlarmServer.with("SmokeAlarm")),
        co:        () => dev.SmokeCoAlarmDevice.with(B, SmokeCoAlarmServer.with("CoAlarm")),
    };
    // Tipos com "Desligar após": movimento reinicia a contagem a cada detecção; porta/sensor contam a partir do fechamento/normal
    const COM_ATRASO = { porta: true, movimento: true, sensor: true };

    const pctDeNivel = n => Math.max(1, Math.min(100, Math.round((n / 254) * 100)));
    const nivelDePct = p => Math.max(1, Math.min(254, Math.round((p / 100) * 254)));
    // Matter guarda a iluminância em escala logarítmica.
    const luxParaMatter = lux => (lux <= 0 ? 0 : Math.max(1, Math.min(65534, Math.round(10000 * Math.log10(lux) + 1))));

    function ConvergeDispositivo(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const bridge = RED.nodes.getNode(config.bridge);
        node.nome = config.name || "Dispositivo";
        node.tipo = TIPOS[config.tipo] ? config.tipo : "tomada";
        node.mapa = leJson(node, config.mapa, "Mapa");
        node.intervaloMs = leIntervalo(config);
        node.passa = config.passa === true || config.passa === "true"; // entrada também gera saída
        node.sensorMatter = SENSOR_MATTER[config.sensorMatter] ? config.sensorMatter : "contato";
        // "Desligar após" em segundos (0 = desligado, comportamento original)
        node.atraso = COM_ATRASO[node.tipo] ? Math.max(0, Number(config.atraso) || 0) : 0;
        // Contagem por ativação (como o movimento): cada ON reinicia e o OFF sai sozinho. Movimento sempre; genérico opcional.
        node.porEvento = node.tipo === "movimento" || (node.tipo === "sensor" && config.contagem === "ativacao");
        // Sensor de temperatura: escala da entrada e alerta de limite
        const numCfg = v => (v === undefined || v === null || String(v).trim() === "" || isNaN(Number(String(v).replace(",", ".")))) ? null : Number(String(v).replace(",", "."));
        node.escala = [1, 10, 100].includes(Number(config.escala)) ? Number(config.escala) : 1;
        node.alertaAcima = numCfg(config.alertaAcima);
        node.alertaAbaixo = numCfg(config.alertaAbaixo);
        node.histerese = Math.max(0, numCfg(config.histerese) === null ? 0.5 : numCfg(config.histerese));
        node.alertaTempo = Math.max(0, numCfg(config.alertaTempo) || 0); // minutos fora do limite antes de alertar
        validaMapa(node, node.tipo === "generico"); // lista de strings só no tipo Genérico
        node.janela = 300;
        node.endpoint = null;

        const ctx = node.context();
        // Estado lógico: power (ON/OFF), level (0-100), valor (sensores)
        node.estado = Object.assign({ power: "OFF", level: 100, valor: null }, recupera(node, ctx, "estado") || {});

        const texto = () => {
            const e = node.estado;
            switch (node.tipo) {
                case "dimmer": return `${e.power} ${e.level}%`;
                case "porta": return e.valor ? "aberta" : "fechada";
                case "movimento": return e.valor ? "movimento" : "sem movimento";
                case "umidade": return e.valor === null ? "sem leitura" : `${e.valor}%`;
                case "luminosidade": return e.valor === null ? "sem leitura" : `${e.valor} lux`;
                case "sensor": return e.valor ? "ativo" : "normal";
                case "temperatura": return e.valor === null || e.valor === undefined ? "sem leitura" : `${e.valor.toFixed(1)} °C` + (e.alerta ? " · ALERTA" : "");
                default: return e.power;
            }
        };
        const textoComAtraso = () => {
            const t = texto();
            if (!node.estado.desligaEm) return t;
            const seg = Math.max(0, Math.round((node.estado.desligaEm - Date.now()) / 1000));
            return `${t} · desliga em ${seg} s`;
        };
        node.atualizaStatus = () => status(node, bridge, textoComAtraso());
        if (!bridge) { node.atualizaStatus(); return; }
        bridge.users.add(node);

        // ---- Saída (tomada, luz, dimmer) ----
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
            let payload, chaves;
            if (p.level !== undefined && p.power !== "OFF") {
                node.estado.level = p.level;
                node.estado.power = "ON";
                payload = p.level;
                chaves = [String(p.level), "%"];
            } else {
                node.estado.power = p.power;
                payload = p.power;
                chaves = [p.power];
            }
            publica(payload, chaves, "Comando");
        }
        /** Monta e envia a mensagem de saída (comando da Alexa ou entrada repassada). */
        function publica(payload, chaves, origem) {
            guarda(node, ctx, "estado", node.estado);
            const msg = { topic: node.nome, payload };
            if (node.atraso > 0) msg.motivo = origem === "Tempo" ? "tempo" : "entrada";
            if (TIPOS[node.tipo].saida) {
                msg.state = { power: node.estado.power };
                if (node.tipo === "dimmer") msg.state.level = node.estado.level;
            } else msg.state = { value: node.estado.valor };
            const v = node.estado.level;
            aplicaMapa(node, msg, chaves, { v, inv: 100 - v, v255: Math.round(v * 2.55) });
            bridge.registra(`${origem}: ${node.nome} -> ${payload}`);
            node.atualizaStatus();
            envia(node, msg);
        }
        /** Com "entrada passa para a saída": o que chegou na entrada sai como um comando do próprio tipo. */
        function repassa(veioNivel) {
            const e = node.estado;
            switch (node.tipo) {
                case "dimmer":
                    if (veioNivel && e.power === "ON") return publica(e.level, [String(e.level), "%"], "Entrada");
                    return publica(e.power, [e.power], "Entrada");
                case "porta": { const c = e.valor ? "OPEN" : "CLOSE"; return publica(c, chavesSaida(c), "Entrada"); }
                case "movimento":
                case "sensor": { const c = e.valor ? "ON" : "OFF"; return publica(c, [c], "Entrada"); }
                case "umidade":
                case "temperatura":
                case "luminosidade": return publica(e.valor, [String(e.valor)], "Entrada");
                default: return publica(e.power, [e.power], "Entrada");
            }
        }

        // ---- Estado Matter a partir do estado lógico ----
        function estadoMatter() {
            const e = node.estado;
            switch (node.tipo) {
                case "tomada":
                case "generico":
                case "luz": return { onOff: { onOff: e.power === "ON" } };
                case "dimmer": return { onOff: { onOff: e.power === "ON" }, levelControl: { currentLevel: nivelDePct(e.level) } };
                case "porta": return { booleanState: { stateValue: !e.valor } }; // Matter: true = fechada
                case "movimento": return { occupancySensing: { occupancy: { occupied: !!e.valor } } };
                case "umidade": return { relativeHumidityMeasurement: { measuredValue: e.valor === null ? null : Math.round(e.valor * 100) } };
                case "luminosidade": return { illuminanceMeasurement: { measuredValue: e.valor === null ? null : luxParaMatter(e.valor) } };
                case "temperatura": return { temperatureMeasurement: { measuredValue: e.valor === null || e.valor === undefined ? null : Math.round(e.valor * 100) } };
                case "sensor": {
                    const a = !!e.valor;
                    switch (node.sensorMatter) {
                        case "vazamento": return { booleanState: { stateValue: a } };            // true = vazamento
                        case "fumaca": return { smokeCoAlarm: { smokeState: a ? 2 : 0, expressedState: a ? 1 : 0 } };
                        case "co": return { smokeCoAlarm: { coState: a ? 2 : 0, expressedState: a ? 2 : 0 } };
                        default: return { booleanState: { stateValue: !a } };                     // contato: true = fechado (normal)
                    }
                }
            }
        }
        async function sincroniza() {
            if (!node.endpoint) return;
            try { await local(node, () => node.endpoint.set(estadoMatter())); }
            catch (e) { node.warn("Falha ao atualizar o estado Matter: " + detalhe(e)); }
        }

        (async () => {
            const inicial = Object.assign({
                id: idSeguro(node.id),
                bridgedDeviceBasicInformation: infoBridged(node.nome, node.id),
            }, estadoMatter());
            if (node.tipo === "dimmer") Object.assign(inicial.levelControl, { minLevel: 1, maxLevel: 254 });
            if (node.tipo === "movimento") Object.assign(inicial.occupancySensing, { occupancySensorType: 0, occupancySensorTypeBitmap: { pir: true } });
            if (node.tipo === "sensor" && inicial.smokeCoAlarm) {
                Object.assign(inicial.smokeCoAlarm, { batteryAlert: 0, testInProgress: false, hardwareFaultAlert: false, endOfServiceAlert: 0 });
            }
            const classe = node.tipo === "sensor" ? SENSOR_MATTER[node.sensorMatter] : TIPOS[node.tipo].classe;
            const assinatura = "disp-" + node.tipo + (node.tipo === "sensor" ? "-" + node.sensorMatter : "");
            const { ep } = await bridge.adota(inicial.id, assinatura, () => new Endpoint(classe(), inicial), node.nome);
            if (node.fechado) { bridge.libera(ep.id, false); return; }
            node.endpoint = ep;
            await sincroniza();
            retomaAtraso();

            if (TIPOS[node.tipo].saida) {
                // Comandos da Alexa (inclusive repetidos, com o estado já igual)
                donos.set(ep.id, (tipo, valor) => {
                    if (tipo === "power") agenda("power", valor);
                    else if (valor === null || valor === undefined || valor <= 0) agenda("power", "OFF");
                    else agenda("level", pctDeNivel(valor));
                });
                ouve(node, ep.events.onOff.onOff$Changed, v => { if (!ehLocal(node)) agenda("power", v ? "ON" : "OFF"); });
                if (node.tipo === "dimmer") {
                    ouve(node, ep.events.levelControl.currentLevel$Changed, v => { if (!ehLocal(node) && v !== null) agenda("level", pctDeNivel(v)); });
                }
            }
            node.atualizaStatus();
        })().catch(e => {
            if (bridge.erro) { node.error("A bridge não iniciou: " + bridge.erro); node.status({ fill: "red", shape: "dot", text: "bridge com erro" }); return; }
            node.error("Não foi possível criar o dispositivo Matter: " + detalhe(e));
            node.status({ fill: "red", shape: "dot", text: "erro ao criar" });
        });

        // ---- "Desligar após" (porta, movimento, sensor genérico) ----
        // Movimento: cada detecção reinicia a contagem; a Alexa vê "movimento" até o fim dela, e só então sai OFF.
        // Porta/sensor: a Alexa vê o estado real na hora; a SAÍDA de fechamento/normal é que espera o tempo
        // (cancelada se abrir/ativar de novo antes). Com tempo, só sai mensagem quando o estado muda.
        let timerAtraso = null;
        const chaveSaida = ativo => node.tipo === "porta" ? (ativo ? "OPEN" : "CLOSE") : (ativo ? "ON" : "OFF");
        // Chaves do mapa para a saída: na porta aceita também ON/OFF (code sai com qualquer um dos dois jeitos)
        const chavesSaida = c => c === "OPEN" ? ["OPEN", "ON"] : c === "CLOSE" ? ["CLOSE", "OFF"] : [c];
        function iniciaAtraso() {
            clearTimeout(timerAtraso);
            node.estado.desligaEm = Date.now() + node.atraso * 1000;
            guarda(node, ctx, "estado", node.estado);
            timerAtraso = setTimeout(fimAtraso, node.atraso * 1000);
            node.atualizaStatus();
        }
        function cancelaAtraso() {
            clearTimeout(timerAtraso);
            timerAtraso = null;
            if (node.estado.desligaEm) { delete node.estado.desligaEm; guarda(node, ctx, "estado", node.estado); }
        }
        function fimAtraso() {
            timerAtraso = null;
            if (node.fechado) return;
            delete node.estado.desligaEm;
            node.estado.saidaAtiva = false;
            if (node.porEvento) node.estado.valor = false;
            guarda(node, ctx, "estado", node.estado);
            node.atualizaStatus();
            sincroniza().then(() => {
                if (node.passa) { const c = chaveSaida(false); publica(c, chavesSaida(c), "Tempo"); }
            });
        }
        // Após deploy/reinício: retoma a contagem que estava em andamento (ou conclui, se o tempo já passou)
        function retomaAtraso() {
            if (!(node.atraso > 0) || !node.estado.desligaEm) return;
            const resta = node.estado.desligaEm - Date.now();
            if (resta <= 0) return fimAtraso();
            clearTimeout(timerAtraso);
            timerAtraso = setTimeout(fimAtraso, resta);
        }
        function entradaComAtraso(ativo, fim) {
            const e = node.estado;
            const mudouSaida = e.saidaAtiva !== ativo;
            if (ativo) {
                cancelaAtraso();
                e.valor = true;
                e.saidaAtiva = true;
                if (node.porEvento) iniciaAtraso();                 // redisparo: conta a partir desta detecção
            } else if (node.porEvento) {
                // "sem movimento" do sensor: a contagem já em andamento decide; sem contagem, começa agora
                if (e.saidaAtiva && !timerAtraso) iniciaAtraso();
                else if (!e.saidaAtiva) e.valor = false;
            } else {
                e.valor = false;                                      // Alexa vê o estado real (fechada/normal)
                if (e.saidaAtiva && !timerAtraso) iniciaAtraso();     // a saída de fechamento espera o tempo
                else if (e.saidaAtiva === undefined) e.saidaAtiva = false;
            }
            guarda(node, ctx, "estado", e);
            node.atualizaStatus();
            sincroniza().then(() => {
                if (node.passa && ativo && mudouSaida) { const c = chaveSaida(true); publica(c, chavesSaida(c), "Entrada"); }
                fim();
            });
        }

        // ---- Alerta de temperatura: sai "ON" ao passar do limite e "OFF" ao voltar (com histerese) ----
        let timerAlerta = null;
        function enviaAlerta(ativo, t, motivo) {
            const e = node.estado;
            e.alerta = ativo;
            guarda(node, ctx, "estado", e);
            const limite = motivo === "abaixo" ? node.alertaAbaixo : motivo === "acima" ? node.alertaAcima
                : (node.alertaAcima !== null ? node.alertaAcima : node.alertaAbaixo);
            const msg = { topic: node.nome, payload: ativo ? "ON" : "OFF", alerta: ativo, temperatura: t, limite, motivo,
                          state: { value: e.valor, alerta: ativo } };
            aplicaMapa(node, msg, [ativo ? "ON" : "OFF"], {});
            bridge.registra(`Alerta: ${node.nome} -> ${ativo ? "ON" : "OFF"} (${t} °C)`);
            node.atualizaStatus();
            envia(node, msg);
        }
        function verificaAlerta(t) {
            if (node.alertaAcima === null && node.alertaAbaixo === null) return;
            const e = node.estado;
            const acima = node.alertaAcima !== null && t > node.alertaAcima;
            const abaixo = node.alertaAbaixo !== null && t < node.alertaAbaixo;
            if (acima || abaixo) {
                if (e.alerta) return;
                const motivo = acima ? "acima" : "abaixo";
                if (node.alertaTempo <= 0) return enviaAlerta(true, t, motivo);
                if (timerAlerta) return;                       // já contando: espera confirmar
                timerAlerta = setTimeout(() => {
                    timerAlerta = null;
                    if (node.fechado) return;
                    const v = node.estado.valor;               // confirma com a leitura mais recente
                    const aindaAcima = node.alertaAcima !== null && v > node.alertaAcima;
                    const aindaAbaixo = node.alertaAbaixo !== null && v < node.alertaAbaixo;
                    if ((aindaAcima || aindaAbaixo) && !node.estado.alerta) enviaAlerta(true, v, aindaAcima ? "acima" : "abaixo");
                }, node.alertaTempo * 60000);
                return;
            }
            clearTimeout(timerAlerta); timerAlerta = null;   // voltou para dentro do limite antes de confirmar
            if (!e.alerta) return;
            const voltou = (node.alertaAcima === null || t <= node.alertaAcima - node.histerese) &&
                           (node.alertaAbaixo === null || t >= node.alertaAbaixo + node.histerese);
            if (voltou) enviaAlerta(false, t, "normal");
        }

        // ---- Entrada: feedback (tomada/luz/dimmer) ou leitura (sensores). Só gera saída com "entrada passa para a saída". ----
        node.on("input", function (msg, send, done) {
            const p = reverso(node, msg.payload);
            const e = node.estado;
            const num = v => (typeof v === "number" || (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v)))) ? Number(v) : null;
            const fim = () => done && done();
            if (p === undefined || p === null) return fim();
            switch (node.tipo) {
                case "tomada":
                case "generico":
                case "luz":
                    e.power = ligado(p && typeof p === "object" ? p.power : p) ? "ON" : "OFF";
                    break;
                case "dimmer":
                    if (typeof p === "object") {
                        if (p.power !== undefined) e.power = ligado(p.power) ? "ON" : "OFF";
                        if (num(p.level) !== null) e.level = Math.max(1, Math.min(100, Math.round(num(p.level))));
                    } else if (num(p) !== null && typeof p !== "boolean") {
                        const n = Math.round(num(p));
                        if (n <= 0) e.power = "OFF"; else { e.level = Math.min(100, n); e.power = "ON"; }
                    } else e.power = ligado(p) ? "ON" : "OFF";
                    break;
                case "porta":
                case "movimento":
                case "sensor":
                    if (node.atraso > 0) return entradaComAtraso(ligado(p), fim);
                    e.valor = ligado(p);
                    break;
                case "umidade":
                    if (num(p) === null) return fim();
                    e.valor = Math.max(0, Math.min(100, num(p)));
                    break;
                case "luminosidade":
                    if (num(p) === null) return fim();
                    e.valor = Math.max(0, num(p));
                    break;
                case "temperatura": {
                    const t = num(typeof p === "string" ? p.replace(",", ".") : p);
                    if (t === null || typeof p === "boolean") return fim();
                    e.valor = Math.round((t / node.escala) * 100) / 100;
                    verificaAlerta(e.valor);
                    break;
                }
            }
            guarda(node, ctx, "estado", e);
            node.atualizaStatus();
            const veioNivel = node.tipo === "dimmer" && ((typeof p === "object" && num(p.level) !== null) || (typeof p !== "object" && typeof p !== "boolean" && num(p) !== null && num(p) > 0));
            sincroniza().then(() => { if (node.passa) repassa(veioNivel); fim(); });
        });

        node.on("close", function (removed, done) {
            node.fechado = true;
            clearTimeout(timer);
            clearTimeout(timerAtraso);
            clearTimeout(timerAlerta);
            if (node.endpoint) donos.delete(node.endpoint.id);
            bridge.users.delete(node);
            desliga(node);
            if (node.endpoint) bridge.libera(node.endpoint.id, removed).then(() => done(), () => done());
            else done();
        });
    }
    RED.nodes.registerType("converge-dispositivo", ConvergeDispositivo);
};
