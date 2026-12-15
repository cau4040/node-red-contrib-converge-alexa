"use strict";
// Utilidades compartilhadas pelos nós de dispositivo.

function infoBridged(nome, id) {
    const n = String(nome || "Dispositivo").slice(0, 32);
    return {
        nodeLabel: n,
        productName: n,
        productLabel: n,
        vendorName: "Converge Digital",
        serialNumber: ("CVG" + String(id).replace(/[^a-zA-Z0-9]/g, "")).slice(0, 32),
        reachable: true,
    };
}

function idSeguro(id) {
    return "d" + String(id).replace(/[^a-zA-Z0-9]/g, "");
}

/** Lê um campo JSON do editor; devolve {} se vazio ou inválido (e avisa). */
function leJson(node, texto, campo) {
    if (!texto || !String(texto).trim()) return {};
    try {
        const v = JSON.parse(texto);
        return v && typeof v === "object" ? v : {};
    } catch (e) {
        node.warn(`Campo "${campo}" não é um JSON válido; ignorado (${e.message})`);
        return {};
    }
}

/** Mostra no nó o estado da bridge + um texto do próprio dispositivo. */
function status(node, bridge, texto) {
    if (!bridge) return node.status({ fill: "red", shape: "ring", text: "sem bridge" });
    if (bridge.erro) return node.status({ fill: "red", shape: "dot", text: "bridge com erro" });
    if (!bridge.online) return node.status({ fill: "grey", shape: "ring", text: "bridge iniciando" });
    if (!bridge.commissioned()) return node.status({ fill: "yellow", shape: "ring", text: "aguardando pareamento" });
    node.status({ fill: "green", shape: "dot", text: texto || "pronto" });
}

/**
 * Executa fn marcando que a mudança é local (feedback), para os ouvintes não tratarem como comando da Alexa.
 */
const contador = new WeakMap();
async function local(obj, fn) {
    contador.set(obj, (contador.get(obj) || 0) + 1);
    try { return await fn(); }
    finally { contador.set(obj, contador.get(obj) - 1); }
}
function ehLocal(obj) { return (contador.get(obj) || 0) > 0; }

const propria = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);

/**
 * Aplica o mapa do nó à mensagem de saída. Tenta as chaves na ordem; a primeira existente vence.
 * Em valores de texto, {v} {inv} {v255} etc. são trocados pelas variáveis informadas.
 * Padrão de saída, igual em todos os nós: msg.payload = comando do nó (sempre); msg.code = valor mapeado
 * (só quando há mapa para o comando).
 */
function aplicaMapa(node, msg, chaves, vars) {
    const troca = v => (typeof v === "string" && vars)
        ? v.replace(/\{(\w+)\}/g, (m, n) => (vars[n] !== undefined ? vars[n] : m)) : v;
    for (const k of chaves) {
        if (!propria(node.mapa, k)) continue;
        const v = node.mapa[k];
        msg.code = Array.isArray(v) ? v.map(troca) : troca(v); // lista: só no tipo Genérico (ver envia)
        return true;
    }
    return false;
}

/**
 * Listas no mapa só são aceitas onde o nó permite (tipo Genérico). Nos demais, a chave é ignorada com aviso.
 */
function validaMapa(node, permiteLista) {
    for (const k of Object.keys(node.mapa || {})) {
        if (Array.isArray(node.mapa[k]) && !permiteLista) {
            node.warn(`Mapa: a chave "${k}" tem uma lista de strings, aceita apenas no dispositivo do tipo Genérico; chave ignorada`);
            delete node.mapa[k];
        }
    }
}

/**
 * Envia a mensagem de saída. Se o mapa trouxe uma lista (ex.: ["F1S2ON", "F1S3ON"]), envia uma mensagem
 * por string (em msg.code; o payload é o mesmo comando em todas), em ordem, com o intervalo do nó entre elas. Um número dentro da lista é uma pausa em ms
 * que substitui o intervalo padrão naquele ponto (ex.: ["A", 1000, "B"]).
 * As saídas de um mesmo nó passam por uma fila, então sequências nunca se misturam.
 */
function envia(node, msg) {
    const passos = [];
    if (Array.isArray(msg.code)) {
        const total = msg.code.filter(i => typeof i !== "number").length;
        let indice = 0, pausa = null;
        for (const item of msg.code) {
            if (typeof item === "number") { pausa = Math.max(0, item); continue; }
            if (indice > 0) passos.push({ espera: pausa === null ? node.intervaloMs : pausa });
            pausa = null;
            const m = Object.assign({}, msg, { code: item, sequence: { index: indice, count: total } });
            if (msg.state && typeof msg.state === "object") m.state = Object.assign({}, msg.state);
            passos.push({ msg: m });
            indice++;
        }
    } else passos.push({ msg });
    node._fila = (node._fila || Promise.resolve()).then(async () => {
        for (const p of passos) {
            if (node.fechado) return;
            if (p.espera !== undefined) await new Promise(r => setTimeout(r, p.espera));
            else node.send(p.msg);
        }
    }).catch(() => {});
}

/** Lê o intervalo entre strings de uma lista do mapa (padrão 300 ms). */
function leIntervalo(config) {
    const v = config.intervaloMs;
    return v === undefined || v === "" || isNaN(Number(v)) ? 300 : Math.max(0, Number(v));
}

/** Feedback: se o valor recebido é uma das strings do mapa, devolve a chave correspondente (ex.: "TU01ON" -> "OPEN"). */
function reverso(node, p) {
    if (typeof p !== "string" && typeof p !== "number") return p;
    const m = node.mapa || {};
    for (const k of Object.keys(m)) {
        if (m[k] === p) return k;
        if (Array.isArray(m[k]) && typeof p === "string" && m[k].includes(p)) return k;
    }
    return p;
}

const ligado = v => /^(on|true|1|ligado|open|aberto|aberta)$/i.test(String(v).trim());

// O Node-RED apaga o contexto do nó a cada deploy. Esta memória (do processo) mantém o estado lógico dos
// dispositivos entre deploys; o contexto continua sendo gravado para quem usa armazenamento em arquivo.
const memoria = new Map();
function guarda(node, ctx, nome, valor) {
    memoria.set(node.id + ":" + nome, valor);
    try { ctx.set(nome, valor); } catch (e) { /* contexto indisponível */ }
}
function recupera(node, ctx, nome) {
    let v;
    try { v = ctx.get(nome); } catch (e) { /* contexto indisponível */ }
    return v !== undefined ? v : memoria.get(node.id + ":" + nome);
}

// Ouvintes de eventos do Matter: registrados por nó, para serem removidos quando o nó fecha
// (o dispositivo Matter continua vivo entre deploys e é assumido pela nova instância do nó).
function ouve(node, observavel, fn) {
    observavel.on(fn);
    (node._ouvintes = node._ouvintes || []).push([observavel, fn]);
}
function desliga(node) {
    for (const [obs, fn] of node._ouvintes || []) { try { obs.off(fn); } catch (e) { /* ignora */ } }
    node._ouvintes = [];
}

/** Junta a mensagem do erro com as causas internas (o matter.js aninha os detalhes). */
function detalhe(e, nivel) {
    if (!e) return "";
    nivel = nivel || 0;
    let t = e.message || String(e);
    if (nivel > 4) return t;
    const filhos = [];
    if (Array.isArray(e.errors)) filhos.push(...e.errors);
    if (e.cause) filhos.push(e.cause);
    const extra = filhos.map(f => detalhe(f, nivel + 1)).filter(Boolean).join("; ");
    return extra ? `${t} (${extra})` : t;
}

module.exports = { guarda, recupera, ouve, desliga, aplicaMapa, validaMapa, envia, leIntervalo, reverso, ligado, detalhe, infoBridged, idSeguro, leJson, status, local, ehLocal };
