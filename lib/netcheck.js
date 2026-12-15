"use strict";
// Diagnóstico de rede para pareamento Matter. Não depende do matter.js.
const os = require("os");
const dgram = require("dgram");
const fs = require("fs");

function listInterfaces() {
    const out = [];
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
        const addrs = ifs[name] || [];
        if (addrs.every(a => a.internal)) continue;
        out.push({
            name,
            ipv4: addrs.filter(a => a.family === "IPv4").map(a => a.address),
            ipv6LinkLocal: addrs.filter(a => a.family === "IPv6" && a.address.toLowerCase().startsWith("fe80")).map(a => a.address),
            ipv6Other: addrs.filter(a => a.family === "IPv6" && !a.address.toLowerCase().startsWith("fe80")).map(a => a.address),
            virtual: /^(docker|br-|veth|virbr|tun|tap|wg|zt|tailscale|vEthernet|VirtualBox|VMware|Loopback|Bluetooth)|WSL|Hyper-V|Virtual/i.test(name),
        });
    }
    return out;
}

function tryBind(type, port) {
    return new Promise(resolve => {
        let sock;
        const done = r => { try { sock && sock.close(); } catch (e) { /* ignora */ } resolve(r); };
        try {
            sock = dgram.createSocket({ type, reuseAddr: true });
        } catch (e) {
            return resolve({ ok: false, code: e.code || String(e) });
        }
        sock.once("error", e => done({ ok: false, code: e.code || String(e) }));
        sock.once("listening", () => done({ ok: true }));
        try { sock.bind(port); } catch (e) { done({ ok: false, code: e.code || String(e) }); }
    });
}

function inDocker() {
    try { return fs.existsSync("/.dockerenv") || /docker|containerd|kubepods/.test(fs.readFileSync("/proc/1/cgroup", "utf8")); }
    catch (e) { return false; }
}

/**
 * @param {object} opts { port, bridgeOnline }
 * @returns lista de verificações { id, titulo, ok: true|false|null (aviso), detalhe, dica }
 */
async function run(opts) {
    const port = opts.port || 5540;
    const checks = [];
    const ifs = listInterfaces();
    const reais = ifs.filter(i => !i.virtual);

    checks.push({
        id: "interfaces",
        titulo: "Interfaces de rede",
        ok: reais.length === 1 ? true : reais.length === 0 ? false : null,
        detalhe: ifs.map(i => `${i.name}${i.virtual ? " (virtual)" : ""}: ${i.ipv4.join(", ") || "sem IPv4"}`).join(" | ") || "nenhuma interface ativa",
        dica: reais.length > 1
            ? "Há mais de uma interface ativa (ex.: cabo + Wi-Fi). O anúncio Matter pode sair pela interface errada: deixe só uma ligada ou fixe a interface no nó bridge."
            : reais.length === 0 ? "Nenhuma interface de rede real encontrada." : "",
    });

    const comLL = reais.filter(i => i.ipv6LinkLocal.length > 0);
    checks.push({
        id: "ipv6",
        titulo: "IPv6 link-local",
        ok: reais.length > 0 && comLL.length === reais.length ? true : comLL.length > 0 ? null : false,
        detalhe: reais.map(i => `${i.name}: ${i.ipv6LinkLocal[0] || "SEM endereço fe80::"}`).join(" | "),
        dica: comLL.length === reais.length ? "" :
            "O Matter exige IPv6 link-local mesmo em rede só IPv4. Habilite o IPv6 no sistema (sysctl net.ipv6.conf.all.disable_ipv6=0) e confira se o roteador/AP não filtra IPv6.",
    });

    const sock6 = await tryBind("udp6", 0);
    checks.push({
        id: "sock6",
        titulo: "Socket IPv6 no sistema",
        ok: sock6.ok,
        detalhe: sock6.ok ? "o sistema abre sockets IPv6" : `falhou (${sock6.code})`,
        dica: sock6.ok ? "" : "O sistema operacional está sem suporte a IPv6 (kernel ou container). A bridge Matter não inicia sem isso.",
    });

    if (opts.bridgeOnline) {
        checks.push({ id: "porta", titulo: `Porta UDP ${port}`, ok: true, detalhe: "em uso pela própria bridge (online)", dica: "" });
    } else {
        const p = await tryBind("udp4", port);
        checks.push({
            id: "porta",
            titulo: `Porta UDP ${port}`,
            ok: p.ok,
            detalhe: p.ok ? "livre" : `indisponível (${p.code})`,
            dica: p.ok ? "" : "Outro programa usa essa porta (outra bridge Matter?). Troque a porta no nó bridge.",
        });
    }

    const m = await tryBind("udp4", 5353);
    checks.push({
        id: "mdns",
        titulo: "Porta mDNS (UDP 5353)",
        ok: m.ok,
        detalhe: m.ok ? "pode ser compartilhada" : `indisponível (${m.code})`,
        dica: m.ok ? "" : "Algum serviço ocupa a 5353 sem compartilhar. Verifique avahi-daemon ou outro software mDNS.",
    });

    const docker = inDocker();
    checks.push({
        id: "docker",
        titulo: "Container",
        ok: docker ? null : true,
        detalhe: docker ? "Node-RED parece rodar em container" : "Node-RED roda direto no sistema",
        dica: docker ? "Em Docker, use network_mode: host. Em rede bridge o mDNS e o IPv6 não chegam aos Echos." : "",
    });

    checks.push({
        id: "manual",
        titulo: "Conferir na rede do cliente (manual)",
        ok: null,
        detalhe: "itens que o servidor não consegue testar sozinho",
        dica: "Echo e servidor no mesmo SSID/VLAN; isolamento de clientes (AP isolation) desligado; sem rede de convidados; em mesh, multicast liberado entre os nós; servidor de preferência no cabo.",
    });

    return { quando: new Date().toISOString(), host: os.hostname(), porta: port, checks };
}

module.exports = { run, listInterfaces };
