"use strict";
// Captura os COMANDOS recebidos da Alexa (ligar, desligar, nível), e não só a mudança de estado.
// Assim "ligar" com o dispositivo já ligado também gera saída, o que é essencial quando não há feedback
// (ex.: alguém desligou pelo controle remoto e a Alexa ainda acha que está ligado).

const donos = new Map();      // id do endpoint -> função (tipo, valor)
const cacheOnOff = new Map();
const cacheNivel = new Map();

function avisa(comportamento, tipo, valor) {
    const dono = donos.get(comportamento.endpoint.id);
    if (dono) setImmediate(() => { try { dono(tipo, valor); } catch (e) { /* o nó trata seus erros */ } });
}

function onOffComComandos(Base) {
    if (!cacheOnOff.has(Base)) {
        cacheOnOff.set(Base, class extends Base {
            async on() { await super.on(); avisa(this, "power", "ON"); }
            async off() { await super.off(); avisa(this, "power", "OFF"); }
            async toggle() { await super.toggle(); avisa(this, "power", this.state.onOff ? "ON" : "OFF"); }
        });
    }
    return cacheOnOff.get(Base);
}

function nivelComComandos(Base) {
    if (!cacheNivel.has(Base)) {
        cacheNivel.set(Base, class extends Base {
            async moveToLevel(req) { await super.moveToLevel(req); avisa(this, "level", req.level); }
            async moveToLevelWithOnOff(req) { await super.moveToLevelWithOnOff(req); avisa(this, "level", req.level); }
        });
    }
    return cacheNivel.get(Base);
}

/** Devolve o tipo de dispositivo com os comportamentos que avisam o nó a cada comando. */
function comComandos(Device, comNivel) {
    const extras = [onOffComComandos(Device.behaviors.onOff)];
    if (comNivel) extras.push(nivelComComandos(Device.behaviors.levelControl));
    return Device.with(...extras);
}

/**
 * Junta avisos repetidos da mesma chave numa janela curta (o comando e a mudança de estado chegam quase
 * juntos, e a Alexa às vezes repete o pedido). Chama fn(chave, valor) uma vez, com o último valor.
 */
function juntador(ms, fn) {
    const pend = new Map();
    const j = (chave, valor) => {
        const p = pend.get(chave);
        if (p) clearTimeout(p);
        pend.set(chave, setTimeout(() => { pend.delete(chave); fn(chave, valor); }, ms));
    };
    j.cancela = () => { for (const t of pend.values()) clearTimeout(t); pend.clear(); };
    return j;
}

module.exports = { donos, comComandos, juntador };
