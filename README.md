# node-red-contrib-converge-alexa 0.4.3

Comandos de voz Alexa no Node-RED via Matter, sem skill.

## Requisitos

- Node.js 20.19+ (linha 20) ou 22.13+
- Node-RED 3 ou superior
- Echo com suporte a Matter, na mesma rede do servidor
- IPv6 habilitado no servidor (o Matter usa IPv6 link-local mesmo em rede IPv4)

## Instalação

```
cd ~/.node-red          # ou o userDir do seu Node-RED
npm install /caminho/node-red-contrib-converge-alexa-0.4.3.tgz
```

Reinicie o Node-RED. Os nós aparecem na categoria "converge alexa".
Importe `examples/exemplo-sala.json` (Menu > Importar > Exemplos) para começar.

## Pareamento

1. Faça o Deploy com um nó bridge e pelo menos um dispositivo.
2. Abra o nó bridge: aparecem o QR code e o código manual.
3. No app Alexa: Dispositivos > + > Adicionar dispositivo > Outro > Matter.
4. Se falhar, use **Testar rede** no nó bridge e veja "Últimos eventos".

## Nós

| Nó | Frase | Saída |
|---|---|---|
| ar-condicionado | "ligar ar sala" | `payload: "ON"` |
| | "ar sala em 23 graus" | `payload: 23`, `mode: "frio"` |
| | "ar sala em 27 graus" | `payload: 27`, `mode: "quente"` |
| cortina | "abrir cortina sala" | `payload: "OPEN"` |
| | "cortina sala em 60%" | `payload: 60` (direto) ou OPEN/CLOSE + STOP (temporizado) |
| tv | "ligar TV sala" | `topic: "power"`, `payload: "ON"` |
| | "volume sala em 40%" | `topic: "volume"`, `payload: 40` |
| | "ligar Netflix sala" | `topic: "app"`, `payload: "netflix"` |

Todos os nós têm uma entrada opcional de feedback, que atualiza o estado na Alexa sem gerar saída.
Detalhes na aba de ajuda de cada nó.

## Nó dispositivo (dinâmico)

Um único nó, com o tipo escolhido no editor:

| Tipo | Uso | Mensagens |
|---|---|---|
| Tomada / ON-OFF, Luz ON-OFF | "ligar luz sala" | saída `"ON"` / `"OFF"` |
| Genérico ON-OFF | on/off com várias strings por comando | saída `"ON"` / `"OFF"`, uma mensagem por string |
| Luz dimerizável | "luz sala em 50%" | saída `50`, `"ON"`, `"OFF"` |
| Sensor de porta/janela | estado para a Alexa e rotinas | entrada `"OPEN"` / `"CLOSE"` |
| Sensor de movimento | estado para a Alexa e rotinas | entrada `"ON"` / `"OFF"` |
| Sensor de umidade | leitura | entrada em % |
| Sensor de luz | leitura | entrada em lux |
| Sensor genérico | fumaça, gás, água etc.: estado para a Alexa e rotinas | entrada `"ON"` (ativo) / `"OFF"` (normal) |
| Sensor de temperatura | leitura em °C, com alerta de limite opcional | entrada em °C (ou ÷10/÷100); saída do alerta `"ON"`/`"OFF"` |

### Sensor genérico

Para qualquer sensor de dois estados. Em **Na Alexa** você escolhe como ele aparece:

| Na Alexa | Quando usar |
|---|---|
| Na Alexa | Alexa | SmartThings |
|---|---|---|
| Sensor de contato (padrão) | sim (abrir/fechar, rotinas) | sim |
| Vazamento de água | não aparece | sim, com alerta |
| Alarme de fumaça | não aparece | sim, com alerta |
| Alarme de CO | não aparece | sim, com alerta |

Testado em 2026-11: a Alexa só reconhece o sensor genérico como **contato**. Os tipos próprios funcionam no
SmartThings (tipo correto e alertas no celular). Escolha conforme onde ficam as rotinas/alertas.
Trocar "Na Alexa" recria o dispositivo Matter (pode ser preciso redescobrir).

### Sensor de temperatura

Mostra a temperatura na Alexa/SmartThings e, opcionalmente, avisa quando passa de um limite.

| Campo | O que é |
|---|---|
| Entrada | já em °C, ou dividir por 10 / 100 (Tuya `temp_current_external` = 70 → 7,0 °C) |
| Alerta acima / abaixo | limites em °C; vazio = sem alerta. Preenchido, o nó ganha saída |
| Confirmar (min) | só alerta se continuar fora do limite esse tempo (porta aberta por pouco tempo não dispara); 0 = na hora |
| Histerese (°C) | o alerta só normaliza em limite − histerese (padrão 0,5), para não alternar no limite |

Saída do alerta: `msg.payload` = `"ON"` (fora do limite) / `"OFF"` (voltou), `msg.motivo` = `"acima"`, `"abaixo"` ou
`"normal"`, mais `msg.alerta`, `msg.temperatura`, `msg.limite` e `msg.code` (mapa com chaves `ON`/`OFF`). Uma mensagem por mudança.

Exemplo (geladeira): Tuya Status · `temp_current_external` → *Sensor de temperatura* "geladeira" (dividir por 10, alerta acima 8,
confirmar 10 min) → *Sensor genérico* "alerta geladeira" (no SmartThings, alerta no celular).

### Desligar após (porta, movimento, sensor genérico)

Temporização no próprio nó, sem função externa (ex.: banheiro). **0** = comportamento original.

- **Movimento:** cada `ON` reinicia a contagem. A Alexa mostra "movimento" e o `OFF` sai só depois do tempo sem nova
  detecção; o `OFF` do sensor real não corta a contagem.
- **Porta e sensor genérico:** a Alexa recebe o estado real na hora; a saída `CLOSE`/`OFF` espera o tempo e é
  cancelada se abrir/ativar de novo antes.
- **Sensor genérico que só envia ON:** em *Contar a partir* escolha "de cada ativação"; funciona como o movimento.

Na porta, o mapa aceita as chaves `OPEN`/`CLOSE` ou `ON`/`OFF`; o `msg.code` sai com qualquer uma delas.

Com tempo configurado, só sai mensagem quando o estado muda e ela traz `msg.motivo` = `"entrada"` ou `"tempo"`.
A saída exige **Entrada passa para a saída** marcada. A contagem continua após deploy ou reinício do Node-RED.

Exemplo (banheiro): sensor real → dispositivo *Movimento*, Desligar após 180, passa para a saída, mapa
`{"ON":"L05ON","OFF":"L05OFF"}` → `msg.code` vai direto para a luz: acende na detecção e apaga 3 min após o último movimento.

## Mapa de strings

Todos os nós têm o campo **Mapa** (JSON): a chave é o comando e o valor é a string do seu equipamento.

- Padrão de saída, igual em todos os nós: `msg.payload` = comando do nó (`"ON"`, `23`, `"OPEN"`...), sempre;
  `msg.code` = valor do mapa para esse comando, só quando há mapa.
- Na entrada, uma string do mapa é reconhecida como o estado correspondente: o mesmo mapa serve para comando e feedback.
- Modelos: `{v}` (0–100), `{inv}` (100−v), `{v255}` (0–255).
- Várias strings por comando: só no dispositivo do tipo **Genérico ON-OFF**. Use uma lista,
  `{"ON": ["F1S2ON", "F1S3ON"]}`: sai uma mensagem por string (em `msg.code`), com o "Intervalo" do nó entre elas
  (padrão 300 ms). Um número na lista é uma pausa em ms naquele ponto: `["F1S2ON", 1000, "F1S3ON"]`.

| Nó | Chaves | Exemplo |
|---|---|---|
| ar-condicionado | `ON`, `OFF`, temperatura | `{"OFF":"...","22":"..."}` |
| cortina | `OPEN`, `CLOSE`, `STOP`, `STOP_OPEN`, `STOP_CLOSE`, porcentagem exata, `%` | `{"OPEN":"TU01ON","STOP_OPEN":"TU01OFF","CLOSE":"TU02ON","STOP_CLOSE":"TU02OFF"}` |
| tv | `ON`, `OFF`, `MUTE`, `UNMUTE`, `VOL30`, `VOL` | `{"ON":"TV01ON","VOL":"TV01VOL{v}"}` |
| dispositivo | `ON`, `OFF`, nível exato, `%`; sensores: `OPEN`/`CLOSE`, `ON`/`OFF` (genérico: `ON`/`OFF`) | `{"ON":"D01ON","%":"D01DIM{v}"}` |

## Entrada passa para a saída

Cada nó tem a opção "Entrada passa para a saída", desmarcada por padrão. Desmarcada, a entrada só atualiza o
estado na Alexa. Marcada, o que chega na entrada também sai pela saída, no formato de um comando de voz
(`msg.payload` e `msg.code`). Usos: um gatilho do fluxo acionando o ar; um sensor real ligado ao nó de sensor,
que passa a ter saída. Não ligue na entrada o retorno do mesmo equipamento que a saída aciona (laço).

## Atualização da 0.1.0

Instale o novo .tgz por cima e reinicie o Node-RED. O pareamento e os fluxos são mantidos.
A partir da 0.2.7 a saída é padronizada: `msg.payload` é sempre o comando e o valor do mapa sai em `msg.code`.

## Limitações conhecidas

- Bridge não certificada (identificadores de teste do Matter).
- Comandos repetidos (ligar com o dispositivo já ligado, mesmo nível, abrir com a cortina já aberta) geram saída de novo.
  Exceção: pedir a mesma temperatura que já está definida no ar não gera saída (o Matter não avisa escrita de valor igual).
- Sem controle de ventilação do ar.
- Sem localizador de Echos na rede e sem log de pareamento por etapa; há a lista de eventos da bridge.
- Sensores de umidade e de luz dependem do que o app Alexa exibe para esses tipos; teste com o seu Echo.
- Sensor genérico como vazamento, fumaça ou CO: a Alexa não mostra esses tipos (só o SmartThings); para a Alexa use "Sensor de contato".
- Apagar o pareamento não remove a bridge do app Alexa: remova lá também.

## Dados

O pareamento fica em `<userDir>/converge-alexa/`. Faça backup dessa pasta junto com os fluxos.
