# Remote Access Backend — Documentação Completa

## Índice

1. [Visão Geral](#visão-geral)
2. [Arquitetura](#arquitetura)
3. [Fluxo de Conexão](#fluxo-de-conexão)
4. [Protocolo WebSocket](#protocolo-websocket)
5. [API REST](#api-rest)
6. [Segurança](#segurança)
7. [Guia de Execução](#guia-de-execução)
8. [Configuração](#configuração)
9. [Monitoramento](#monitoramento)
10. [Roadmap](#roadmap)

---

## Visão Geral

Sistema de backend para acesso remoto multiplataforma similar ao AnyDesk/TeamViewer. Permite que um **host** exponha sua máquina e um **cliente** se conecte a ele de forma segura, com baixa latência, via conexão P2P (WebRTC) ou relay (fallback TCP/UDP).

### Componentes

```
┌─────────────────────────────────────────────────────────────┐
│                        BACKEND                              │
│                                                             │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐ │
│  │  Signaling  │  │    Auth     │  │   Session Manager   │ │
│  │   Server    │  │   Service   │  │   (state machine)   │ │
│  │  WebSocket  │  │  JWT + bcrypt│  │                     │ │
│  └──────┬──────┘  └─────────────┘  └─────────────────────┘ │
│         │                                                   │
│  ┌──────┴──────────────────────────┐                        │
│  │         Relay Server            │                        │
│  │    TCP (port 3002)              │                        │
│  │    UDP (port 3003)              │                        │
│  └─────────────────────────────────┘                        │
│                                                             │
│  ┌─────────────────────────────────┐                        │
│  │      Infrastructure             │                        │
│  │  Logger (pino) + Metrics        │                        │
│  │  Store (Redis / in-memory)      │                        │
│  └─────────────────────────────────┘                        │
└─────────────────────────────────────────────────────────────┘
```

---

## Arquitetura

### Decisões de Design

| Decisão | Escolha | Justificativa |
|---|---|---|
| Padrão | Monólito modular | Simplicidade de MVP; módulos desacoplados permitem migração futura |
| Linguagem | Node.js | Excelente para I/O assíncrono e WebSockets; ecossistema maduro |
| Sinalização | WebSocket (ws) | Protocolo bidirecional de baixa latência; suporte universal |
| Mídia P2P | WebRTC (ICE/SDP via signaling) | Padrão da indústria; NAT traversal integrado |
| Relay fallback | TCP + UDP nativo | Máximo controle de buffer e latência |
| Estado | Redis (fallback in-memory) | Escalabilidade horizontal; TTL automático |
| Auth | JWT + bcrypt | Stateless; tokens revogáveis via denylist |

### Camadas

```
┌─────────────┐     ┌─────────────┐
│    HOST      │     │   CLIENT    │
└──────┬───────┘     └──────┬──────┘
       │ WebSocket           │ WebSocket
       ▼                     ▼
┌─────────────────────────────────────┐
│         SIGNALING SERVER            │
│  - Registro de hosts                │
│  - Roteamento de mensagens          │
│  - Troca ICE/SDP                    │
└──────────────┬──────────────────────┘
               │
    ┌──────────┼──────────┐
    │          │          │
    ▼          ▼          ▼
 ┌──────┐  ┌──────┐  ┌──────────┐
 │ Auth │  │ Sess │  │  Relay   │
 │ Svc  │  │ Mgr  │  │  Server  │
 └──────┘  └──────┘  └──────────┘
               │
           ┌───▼────┐
           │ Redis  │
           │ Store  │
           └────────┘
```

---

## Fluxo de Conexão

### Sequência Completa

```
HOST                    SIGNALING SERVER              CLIENT
 │                           │                           │
 │──── WS connect ──────────►│                           │
 │◄─── HELLO ────────────────│                           │
 │                           │                           │
 │──── REGISTER_HOST ────────►│                           │
 │     { deviceId, token }   │                           │
 │◄─── HOST_READY ───────────│                           │
 │     { deviceId, iceServers}│                          │
 │                           │                           │
 │                           │◄─── WS connect ───────────│
 │                           │──── HELLO ────────────────►│
 │                           │                           │
 │                           │◄─── REQUEST_CONNECTION ───│
 │                           │   { targetDeviceId, token }│
 │                           │                           │
 │◄─── INCOMING_CONNECTION ──│                           │
 │   { sessionId, clientId } │──── WAITING_FOR_HOST ─────►│
 │                           │                           │
 │ [User accepts in UI]      │                           │
 │──── ACCEPT_CONNECTION ───►│                           │
 │   { sessionId }           │──── CONNECTION_ACCEPTED ──►│
 │                           │   { sessionId, iceServers }│
 │                           │                           │
 │◄─── SDP_OFFER ────────────│◄─── SDP_OFFER ────────────│
 │──── SDP_ANSWER ──────────►│──── SDP_ANSWER ───────────►│
 │                           │                           │
 │◄─── ICE_CANDIDATE ────────│◄─── ICE_CANDIDATE ────────│
 │──── ICE_CANDIDATE ───────►│──── ICE_CANDIDATE ────────►│
 │                           │                           │
 │◄═══════════════ P2P WebRTC STREAM ══════════════════►│
 │         (screen capture + input events)               │
 │                           │                           │
 │         [OR se P2P falhar: relay TCP/UDP]             │
 │◄──────────── RELAY SERVER ──────────────────────────►│
 │                           │                           │
 │──── DISCONNECT ──────────►│──── DISCONNECT ───────────►│
 │   { sessionId }           │   { sessionId }           │
```

### Estados da Sessão

```
           INIT
            │
            ▼
      AUTHENTICATING
            │
            ▼
        CONNECTING ──────────────┐
            │                    │
            ▼                    │
          ACTIVE ◄──────── PAUSED
            │
            ▼
        TERMINATED
```

---

## Protocolo WebSocket

### Endpoint
```
ws://host:3000/signal
wss://host/signal  (via NGINX TLS)
```

### Mensagens Cliente → Servidor

#### AUTHENTICATE
```json
{ "type": "AUTHENTICATE", "token": "<JWT>" }
```

#### REGISTER_HOST
```json
{
  "type": "REGISTER_HOST",
  "deviceId": "123-456-789",
  "token": "<JWT>"
}
```

#### REQUEST_CONNECTION
```json
{
  "type": "REQUEST_CONNECTION",
  "targetDeviceId": "123-456-789",
  "token": "<JWT>"
}
```

#### ACCEPT_CONNECTION
```json
{ "type": "ACCEPT_CONNECTION", "sessionId": "<uuid>" }
```

#### REJECT_CONNECTION
```json
{
  "type": "REJECT_CONNECTION",
  "sessionId": "<uuid>",
  "reason": "USER_DECLINED"
}
```

#### ICE_CANDIDATE
```json
{
  "type": "ICE_CANDIDATE",
  "sessionId": "<uuid>",
  "candidate": { /* RTCIceCandidate */ }
}
```

#### SDP_OFFER / SDP_ANSWER
```json
{
  "type": "SDP_OFFER",
  "sessionId": "<uuid>",
  "sdp": { "type": "offer", "sdp": "v=0\r\n..." }
}
```

#### SESSION_STATS
```json
{
  "type": "SESSION_STATS",
  "sessionId": "<uuid>",
  "stats": { "bytesSent": 1024, "bytesReceived": 2048, "latencyMs": 25 }
}
```

#### HEARTBEAT
```json
{ "type": "HEARTBEAT" }
```

### Mensagens Servidor → Cliente

| Tipo | Descrição |
|---|---|
| `HELLO` | Enviado ao conectar, contém `connectionId` |
| `HOST_READY` | Confirma registro do host, inclui `iceServers` |
| `INCOMING_CONNECTION` | Notifica host de nova conexão |
| `WAITING_FOR_HOST` | Confirma ao cliente que aguarda aceitação |
| `CONNECTION_ACCEPTED` | Host aceitou — inicia negociação WebRTC |
| `CONNECTION_REJECTED` | Host recusou |
| `ICE_CANDIDATE` | Repassa candidato ICE do peer |
| `SDP_OFFER` / `SDP_ANSWER` | Repassa SDP do peer |
| `HEARTBEAT_ACK` | Resposta ao heartbeat |
| `DISCONNECT` | Sessão encerrada |
| `ERROR` | Erro com `code` e `message` |

### Códigos de Erro

| Código | Descrição |
|---|---|
| `PARSE_ERROR` | JSON inválido |
| `MISSING_TYPE` | Campo `type` ausente |
| `AUTH_FAILED` | Token inválido ou expirado |
| `NO_TOKEN` | Token não fornecido |
| `HOST_UNAVAILABLE` | Host não está online |
| `SESSION_NOT_FOUND` | Sessão não encontrada |
| `HANDLER_ERROR` | Erro interno no handler |

---

## API REST

Base URL: `http://host:3000`

### Autenticação

#### POST /auth/register
Registra um novo dispositivo.

**Body:**
```json
{
  "alias": "Meu PC",
  "password": "opcional123",
  "permissions": { "allowControl": true, "allowView": true }
}
```

**Response 201:**
```json
{
  "deviceId": "123-456-789",
  "temporaryPassword": "aB3xKm9Z",
  "message": "Save your password — it will not be shown again."
}
```

#### POST /auth/authenticate
Autentica e retorna JWT.

**Body:**
```json
{ "deviceId": "123-456-789", "password": "aB3xKm9Z" }
```

**Response 200:**
```json
{
  "token": "eyJhbGci...",
  "deviceId": "123-456-789",
  "permissions": { "allowControl": true, "allowView": true }
}
```

#### POST /auth/logout
Revoga o token atual.

**Header:** `Authorization: Bearer <token>`

#### GET /auth/device/:id
Retorna info do dispositivo (requer token).

#### GET /auth/ice-servers
Retorna configuração STUN/TURN (requer token).

```json
{
  "iceServers": [
    { "urls": "stun:stun.l.google.com:19302" },
    { "urls": "turn:...", "username": "...", "credential": "..." }
  ]
}
```

### Operacional

#### GET /health
```json
{
  "status": "ok",
  "version": "1.0.0",
  "uptime": "142.3",
  "components": {
    "signaling": { "connections": 12, "hosts": 8 },
    "sessions": { "active": 3 }
  }
}
```

#### GET /status
Métricas detalhadas de sessões ativas.

#### GET /metrics
Métricas em formato Prometheus text.

---

## Relay Server

### TCP (porta 3002)

Protocolo de handshake baseado em linha JSON + dados binários:

```
# Handshake (enviado pelo peer ao conectar):
{"sessionId":"<uuid>","peerId":"<opcional>"}\n

# Resposta do servidor:
{"ok":true,"peerId":"<id>","sessionId":"<uuid>"}\n

# Dados subsequentes são encaminhados raw ao outro peer.
```

### UDP (porta 3003)

```
# JOIN packet: byte 0x01 + JSON
0x01{"sessionId":"<uuid>","peerId":"<opcional>"}

# ACK: byte 0x02 + JSON
0x02{"ok":true,"peerId":"<id>"}

# DATA packets: enviados normalmente, roteados pelo IP:porta
```

---

## Segurança

### Camadas

1. **TLS 1.3** — NGINX termina TLS antes de rotear ao backend
2. **JWT (RS256/HS256)** — tokens expiráveis com denylist
3. **bcrypt** — senhas com cost factor 12
4. **Rate limiting** — 10 tentativas de auth por 15min por IP
5. **Brute force protection** — contador incremental com reset após sucesso
6. **Heartbeat** — conexões zumbi são terminadas automaticamente
7. **Token denylist** — revogação imediata ao logout
8. **TURN com HMAC** — credenciais time-limited para servidores TURN

### E2EE (End-to-End Encryption)

O servidor de sinalização NÃO vê o conteúdo da mídia. O fluxo é:

1. WebRTC negocia DTLS diretamente entre peers
2. Mídia trafega via SRTP (criptografada com chaves dos peers)
3. Servidor relay repassa bytes opacos — nunca decripta

Para o relay TCP/UDP (fallback), recomenda-se implementar camada AES-GCM adicional no cliente para E2EE verdadeiro mesmo em relay.

---

## Guia de Execução

### Pré-requisitos

- Node.js 18+ 
- Redis 7+ (opcional — sistema usa in-memory como fallback)
- Docker + Docker Compose (recomendado)

### Execução com Docker (recomendado)

```bash
# 1. Clone e configure
cp .env.example .env
# Edite .env com suas chaves e configurações

# 2. Suba o stack completo
docker-compose up -d

# 3. Verifique
curl http://localhost:3000/health
```

### Execução local (desenvolvimento)

```bash
# 1. Instale dependências
npm install

# 2. Configure
cp .env.example .env
# Edite NODE_ENV=development, LOG_PRETTY=true

# 3. Inicie (com Redis local ou deixe usar in-memory)
npm run dev

# 4. Teste o fluxo completo
# Terminal 1 — HOST:
node scripts/remote-access-client.js host

# Terminal 2 — CLIENT (use o ID do host exibido acima):
node scripts/remote-access-client.js client 123-456-789
```

### Executar testes

```bash
# Todos os testes
npm test

# Com cobertura
npm run test:coverage

# Teste de carga (requer servidor rodando)
node scripts/load-test.js 50 100 30
```

### Portas

| Serviço | Porta | Protocolo |
|---|---|---|
| HTTP API | 3000 | TCP |
| WebSocket Signaling | 3000 | WS (path `/signal`) |
| TCP Relay | 3002 | TCP |
| UDP Relay | 3003 | UDP |
| Redis | 6379 | TCP |
| NGINX (HTTP→HTTPS redirect) | 80 | TCP |
| NGINX (HTTPS + WSS) | 443 | TCP |

---

## Configuração

Todas as variáveis de ambiente estão no arquivo `.env.example`.

### Variáveis críticas para produção

| Variável | Obrigatório | Descrição |
|---|---|---|
| `JWT_SECRET` | ✅ | Segredo JWT — mínimo 256 bits |
| `REDIS_HOST` | ✅ | Host do Redis |
| `REDIS_PASSWORD` | ✅ | Senha do Redis |
| `NODE_ENV` | ✅ | Deve ser `production` |
| `TURN_SERVER` | Recomendado | Servidor TURN para NAT restritivo |
| `TURN_CREDENTIAL` | Recomendado | Segredo HMAC do TURN |

---

## Monitoramento

### Health check
```bash
curl http://localhost:3000/health
```

### Métricas Prometheus
```bash
curl http://localhost:3000/metrics
```

Métricas expostas:
- `ws_connections_active` — conexões WebSocket ativas
- `ws_connections_total` — total de conexões desde o início
- `sessions_active` — sessões ativas
- `sessions_created_total` — total de sessões criadas
- `relay_connections_active` — conexões relay ativas
- `relay_bytes_forwarded_total` — bytes roteados pelo relay
- `session_latency_ms_avg` — latência média das sessões
- `auth_success_total` — autenticações bem-sucedidas
- `auth_failure_total` — falhas de autenticação
- `memory_heap_used_bytes` — uso de memória heap

### Logs

Os logs são emitidos em JSON estruturado (produção) ou formato legível (desenvolvimento):

```bash
# Seguir logs em produção
docker-compose logs -f backend

# Filtrar por tipo
docker-compose logs backend | grep '"type":"SESSION"'
```

---

## Roadmap

### MVP (atual)
- ✅ Sinalização WebSocket com registro/descoberta
- ✅ Autenticação JWT + bcrypt
- ✅ Gerenciamento de sessões com state machine
- ✅ Relay TCP + UDP para fallback
- ✅ NAT traversal via STUN/ICE (exchange de candidatos)
- ✅ Rate limiting e brute force protection
- ✅ Heartbeat e reconexão automática
- ✅ Logs estruturados e métricas básicas
- ✅ Docker Compose com Redis e NGINX

### v1.1 — Produção
- [ ] TURN server próprio (coturn)
- [ ] TLS automático via Let's Encrypt (certbot)
- [ ] Dashboard de administração (React)
- [ ] Alertas (Prometheus + Grafana)
- [ ] Rotação automática de senhas de device

### v1.2 — Features
- [ ] Transferência de arquivos (chunked upload via data channel)
- [ ] Suporte a múltiplos monitores
- [ ] Áudio bidirecional (WebRTC audio track)
- [ ] Gravação de sessão (armazenamento S3)
- [ ] Permissões granulares (view-only, controle limitado)

### v2.0 — Escala Global
- [ ] Microserviços (separar auth, session, signaling, relay)
- [ ] Geo-routing de sessões (regiões AWS/GCP)
- [ ] Kubernetes + HPA
- [ ] Sharding de sessões por região
- [ ] SDK nativo (Go para relay de alta performance)
